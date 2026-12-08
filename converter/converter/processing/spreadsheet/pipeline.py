"""Excel zu CSV: gespeicherte Zellwerte einer XLSX/XLSM-Mappe als CSV.

Läuft nur im isolierten Konverterprozess nach ``sandbox.isolate``. Ablauf:

1. Größe und Container prüfen: OLE2 (``.xls`` oder passwortgeschützte Mappe)
   wird abgelehnt, das ZIP-Verzeichnis wird gegen Eintragszahl, deklarierte
   entpackte Größe, Verschlüsselung und Kompressionsverfahren geprüft.
2. Jeden Eintrag gestreamt entpacken und auf DTDs prüfen. XLSX enthält nie
   ``<!DOCTYPE``/``<!ENTITY``; damit sind Entity-Expansion und externe
   Entitäten unabhängig vom XML-Parser ausgeschlossen. ``zipfile`` liest nie
   mehr als die deklarierte Größe, die Summenprüfung ist daher bindend.
3. openpyxl streamend (``read_only``), nur gespeicherte Werte (``data_only``),
   ohne VBA und externe Verknüpfungen. Formeln und Makros werden nie
   ausgewertet. Die deklarierte Blattgröße wird ignoriert; erst werden alle
   gewählten Blätter vermessen und begrenzt, dann geschrieben.

Alle Fehler tragen nur Vertragscodes, nie Pfade oder Bibliothekstexte.
"""

from __future__ import annotations

import contextlib
import csv
import datetime as dt
import io
import re
import unicodedata
import zipfile
import zlib
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Final

from openpyxl import load_workbook

from converter.errors import ProcessingError
from converter.limits import Limits
from converter.options import ExcelCsvOptions
from converter.processing.files import open_result

Progress = Callable[[int, int], None]

OLE_MAGIC: Final = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
ZIP_MAGIC: Final = b"PK\x03\x04"
# Name des Streams mit den Schlüsseldaten einer verschlüsselten OOXML-Mappe (UTF-16LE).
ENCRYPTION_INFO: Final = "EncryptionInfo".encode("utf-16-le")
MAX_ENTRIES: Final = 10_000
MAX_ROWS: Final = 1_048_576
MAX_COLUMNS: Final = 16_384
# Gelesene Zellen inklusive leerer, formatierter Zellen dürfen das Ausgaberaster
# höchstens um diesen Faktor übersteigen (Schutz vor aufgeblähten Zeilen).
RAW_CELL_FACTOR: Final = 4
CONTENT_TYPES: Final = "[Content_Types].xml"
_DTD_MARKERS: Final = tuple(
    marker.encode(encoding)
    for marker in ("<!DOCTYPE", "<!ENTITY")
    for encoding in ("utf-8", "utf-16-le", "utf-16-be")
)
_OVERLAP: Final = max(len(marker) for marker in _DTD_MARKERS) - 1
_CHUNK: Final = 1 << 20
# Fester Zeitstempel: gleiche Eingabe liefert byteidentische Archive.
ZIP_TIME: Final = (1980, 1, 1, 0, 0, 0)
BOM: Final = "\ufeff"
_UNSAFE_NAME = re.compile(r"[^\w\- .()]", re.UNICODE)
_RESERVED = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{n}" for n in range(1, 10)}
    | {f"LPT{n}" for n in range(1, 10)}
)
MAX_NAME: Final = 80


class _BoundedWriter(io.BufferedWriter):
    """Ergebnisdatei mit Obergrenze; sie ist von Go vorab leer angelegt."""

    def __init__(self, path: Path, limit: int) -> None:
        super().__init__(io.FileIO(open_result(path), "w"))
        self.limit = limit

    def write(self, data: Any) -> int:
        if self.tell() + len(data) > self.limit:
            raise ProcessingError("result-too-large")
        return super().write(data)


class _TextSink:
    """Kodiert CSV-Text und zählt die entpackten Bytes gegen das Ausgabebudget."""

    def __init__(self, write: Callable[[bytes], object], budget: list[int]) -> None:
        self._write = write
        self._budget = budget

    def write(self, text: str) -> int:
        data = text.encode("utf-8", errors="replace")
        if len(data) > self._budget[0]:
            raise ProcessingError("result-too-large", "CSV output is too large")
        self._budget[0] -= len(data)
        self._write(data)
        return len(text)


# --- Container ------------------------------------------------------------------


def _reject_ole(handle: BinaryIO) -> None:
    handle.seek(0)
    if not handle.read(len(OLE_MAGIC)).startswith(OLE_MAGIC):
        return
    # Verschlüsselte OOXML-Mappen sind OLE2-Container mit einem EncryptionInfo-Stream.
    handle.seek(0)
    if ENCRYPTION_INFO in handle.read():
        raise ProcessingError("encrypted", "Password protected workbook")
    raise ProcessingError("unsupported-type", "Legacy binary workbook")


def check_archive(archive: zipfile.ZipFile, limits: Limits) -> None:
    """Verzeichnisprüfung vor jedem Entpacken."""
    entries = archive.infolist()
    if len(entries) > MAX_ENTRIES:
        raise ProcessingError("file-too-large", "Too many archive entries")
    names: set[str] = set()
    total = 0
    for info in entries:
        if info.flag_bits & 0x1:
            raise ProcessingError("encrypted", "Encrypted archive entry")
        if info.compress_type not in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}:
            raise ProcessingError("parse-failed", "Unsupported compression")
        if info.filename in names:
            raise ProcessingError("parse-failed", "Duplicate archive entry")
        names.add(info.filename)
        total += info.file_size
        if total > limits.spreadsheet_max_uncompressed_bytes:
            raise ProcessingError("file-too-large", "Archive expands beyond the limit")
    if CONTENT_TYPES not in names:
        raise ProcessingError("parse-failed", "Not an Office Open XML package")


def scan_entries(archive: zipfile.ZipFile) -> None:
    """Entpackt jeden Eintrag gestreamt und lehnt DTDs ab."""
    for info in archive.infolist():
        if info.is_dir():
            continue
        tail = b""
        with archive.open(info) as entry:
            while chunk := entry.read(_CHUNK):
                window = tail + chunk
                if any(marker in window for marker in _DTD_MARKERS):
                    raise ProcessingError("parse-failed", "Document type declarations")
                tail = window[-_OVERLAP:]


def _open_package(handle: BinaryIO, size: int, limits: Limits) -> None:
    if size > limits.spreadsheet_max_input_bytes:
        raise ProcessingError("file-too-large", "Workbook is too large")
    _reject_ole(handle)
    handle.seek(0)
    if not handle.read(len(ZIP_MAGIC)).startswith(ZIP_MAGIC):
        raise ProcessingError("parse-failed", "Not a ZIP package")
    handle.seek(0)
    try:
        with zipfile.ZipFile(handle) as archive:
            check_archive(archive, limits)
            scan_entries(archive)
    except ProcessingError:
        raise
    except (zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, EOFError, OSError) as exc:
        raise ProcessingError("parse-failed", "Damaged ZIP package") from exc
    except (NotImplementedError, RuntimeError, ValueError) as exc:
        raise ProcessingError("parse-failed", "Unreadable ZIP package") from exc
    handle.seek(0)


# --- Werte ----------------------------------------------------------------------


def _duration(value: dt.timedelta) -> str:
    seconds = round(value.total_seconds())
    sign = "-" if seconds < 0 else ""
    hours, rest = divmod(abs(seconds), 3600)
    minutes, secs = divmod(rest, 60)
    return f"{sign}{hours}:{minutes:02d}:{secs:02d}"


def cell_text(value: object) -> str:
    """Zellwert als CSV-Text: Zahlen ohne Gebietsschema, Datum ISO 8601."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value.is_integer() and abs(value) < 1e16:
            return str(int(value))
        return repr(value)
    if isinstance(value, dt.datetime):
        if value.time() == dt.time(0) and value.tzinfo is None:
            return value.date().isoformat()
        return value.isoformat(timespec="seconds" if value.microsecond == 0 else "milliseconds")
    if isinstance(value, dt.date):
        return value.isoformat()
    if isinstance(value, dt.time):
        return value.isoformat(timespec="seconds" if value.microsecond == 0 else "milliseconds")
    if isinstance(value, dt.timedelta):
        return _duration(value)
    return str(value)


# --- Dateinamen -----------------------------------------------------------------


def sheet_file_names(titles: Sequence[str]) -> list[str]:
    """Eindeutige, plattformsichere CSV-Namen je Blatt (ohne Groß-/Kleinschreibung)."""
    used: set[str] = set()
    names: list[str] = []
    for index, title in enumerate(titles, start=1):
        stem = _UNSAFE_NAME.sub("_", unicodedata.normalize("NFC", title))
        stem = stem.strip(" .")[:MAX_NAME].strip(" .")
        if not stem:
            stem = f"tabelle-{index}"
        if stem.split(".")[0].upper() in _RESERVED:
            stem = f"_{stem}"
        candidate, counter = stem, 1
        while f"{candidate}.csv".casefold() in used:
            counter += 1
            candidate = f"{stem}-{counter}"
        used.add(f"{candidate}.csv".casefold())
        names.append(f"{candidate}.csv")
    return names


# --- Blätter --------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class _Extent:
    height: int
    width: int


def _last_value(row: Sequence[object]) -> int:
    for index in range(len(row) - 1, -1, -1):
        if row[index] is not None:
            return index + 1
    return 0


def measure(rows: Iterable[Sequence[object]], cells: int) -> _Extent:
    """Belegter Bereich eines Blattes; ``cells`` ist das verbleibende Zellbudget."""
    height = width = raw = 0
    raw_budget = cells * RAW_CELL_FACTOR
    for index, row in enumerate(rows, start=1):
        if index > MAX_ROWS:
            raise ProcessingError("result-too-large", "Too many rows")
        raw += len(row)
        if raw > raw_budget:
            raise ProcessingError("result-too-large", "Too many cells")
        last = _last_value(row)
        if last:
            height = index
            width = max(width, last)
            if width > MAX_COLUMNS:
                raise ProcessingError("result-too-large", "Too many columns")
            if height * width > cells:
                raise ProcessingError("result-too-large", "Too many cells")
    return _Extent(height, width)


def write_sheet(
    rows: Iterable[Sequence[object]],
    extent: _Extent,
    sink: _TextSink,
    options: ExcelCsvOptions,
) -> None:
    if options.encoding == "utf-8-sig":
        sink.write(BOM)
    writer = csv.writer(sink, delimiter=options.delimiter, lineterminator="\r\n")
    if extent.height == 0:
        # Ein Ergebnis ist nie leer: ein leeres Blatt ergibt eine leere Zeile.
        sink.write("\r\n")
        return
    padding = [""] * extent.width
    for index, row in enumerate(rows, start=1):
        if index > extent.height:
            break
        values = [cell_text(value) for value in row[: extent.width]]
        writer.writerow(values + padding[len(values) :])


def _rows(sheet: Any) -> Iterable[Sequence[object]]:
    rows: Iterable[Sequence[object]] = sheet.iter_rows(values_only=True)
    return rows


def transform(
    handle: BinaryIO,
    size: int,
    out: BinaryIO,
    options: ExcelCsvOptions,
    limits: Limits,
    progress: Progress,
) -> dict[str, Any]:
    """Prüft die Mappe in ``handle`` und schreibt CSV oder ZIP nach ``out``."""
    _open_package(handle, size, limits)
    try:
        workbook = load_workbook(
            handle, read_only=True, data_only=True, keep_vba=False, keep_links=False
        )
    except (MemoryError, ProcessingError):
        raise
    except Exception as exc:
        raise ProcessingError("parse-failed", "openpyxl could not read the workbook") from exc
    try:
        sheets = list(workbook.worksheets)
        if len(sheets) > limits.spreadsheet_max_sheets:
            raise ProcessingError("file-too-large", "Too many worksheets")
        if not sheets:
            raise ProcessingError("parse-failed", "Workbook has no worksheet")
        selected = sheets if options.archive else sheets[:1]
        remaining = limits.spreadsheet_max_cells
        extents: list[_Extent] = []
        for sheet in selected:
            # Die deklarierte Größe (<dimension>) stammt aus der Datei und zählt nicht.
            sheet.reset_dimensions()
            extent = measure(_rows(sheet), remaining)
            remaining -= extent.height * extent.width
            extents.append(extent)
        total = len(selected)
        progress(0, total)
        budget = [limits.spreadsheet_max_output_bytes]
        if options.archive:
            names = sheet_file_names([str(sheet.title) for sheet in selected])
            with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as bundle:
                for done, (sheet, extent, name) in enumerate(
                    zip(selected, extents, names, strict=True), start=1
                ):
                    info = zipfile.ZipInfo(name, ZIP_TIME)
                    info.external_attr = 0o600 << 16
                    info.compress_type = zipfile.ZIP_DEFLATED
                    with bundle.open(info, "w") as entry:
                        write_sheet(_rows(sheet), extent, _TextSink(entry.write, budget), options)
                    progress(done, total)
        else:
            write_sheet(_rows(selected[0]), extents[0], _TextSink(out.write, budget), options)
            progress(1, total)
    except (MemoryError, ProcessingError):
        raise
    except Exception as exc:
        raise ProcessingError("parse-failed", "Worksheet could not be read") from exc
    finally:
        with contextlib.suppress(Exception):
            workbook.close()
    return {
        "sheetCount": len(selected),
        "sourceSheetCount": len(sheets),
        "rowCount": sum(extent.height for extent in extents),
        "archive": options.archive,
    }


def convert(
    source: Path,
    destination: Path,
    options: ExcelCsvOptions,
    limits: Limits,
    progress: Progress,
) -> dict[str, Any]:
    with (
        source.open("rb") as handle,
        _BoundedWriter(destination, limits.spreadsheet_max_output_bytes) as out,
    ):
        return transform(handle, source.stat().st_size, out, options, limits, progress)
