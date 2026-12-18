"""Prüfung von Office-Open-XML-Paketen (XLSX, DOCX) vor jedem Parser.

Gemeinsam für Excel zu CSV und Word zu PDF:

1. OLE2-Container ablehnen: das alte Binärformat (``.xls``/``.doc``) ergibt
   ``unsupported-type``, ein passwortgeschütztes OOXML-Dokument (OLE2 mit
   ``EncryptionInfo``-Stream) ``encrypted``.
2. ZIP-Verzeichnis gegen Eintragszahl, deklarierte entpackte Größe,
   Verschlüsselung, Kompressionsverfahren und doppelte Namen prüfen.
3. Jeden Eintrag gestreamt entpacken und DTDs (``<!DOCTYPE``/``<!ENTITY``)
   ablehnen. OOXML enthält nie DTDs; damit sind Entity-Expansion und externe
   Entitäten unabhängig vom XML-Parser ausgeschlossen. ``zipfile`` liest nie
   mehr als die deklarierte Größe, die Summenprüfung ist daher bindend.

Alle Fehler tragen nur Vertragscodes, nie Pfade oder Bibliothekstexte.
"""

from __future__ import annotations

import zipfile
import zlib
from collections.abc import Iterable
from typing import BinaryIO, Final

from converter.errors import ProcessingError

OLE_MAGIC: Final = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
ZIP_MAGIC: Final = b"PK\x03\x04"
# Name des Streams mit den Schlüsseldaten eines verschlüsselten OOXML-Dokuments (UTF-16LE).
ENCRYPTION_INFO: Final = "EncryptionInfo".encode("utf-16-le")
MAX_ENTRIES: Final = 10_000
CONTENT_TYPES: Final = "[Content_Types].xml"
_DTD_MARKERS: Final = tuple(
    marker.encode(encoding)
    for marker in ("<!DOCTYPE", "<!ENTITY")
    for encoding in ("utf-8", "utf-16-le", "utf-16-be")
)
_OVERLAP: Final = max(len(marker) for marker in _DTD_MARKERS) - 1
_CHUNK: Final = 1 << 20


def reject_ole(handle: BinaryIO) -> None:
    handle.seek(0)
    if not handle.read(len(OLE_MAGIC)).startswith(OLE_MAGIC):
        return
    handle.seek(0)
    if ENCRYPTION_INFO in handle.read():
        raise ProcessingError("encrypted", "Password protected document")
    raise ProcessingError("unsupported-type", "Legacy binary document")


def check_archive(
    archive: zipfile.ZipFile, max_uncompressed: int, required: Iterable[str] = ()
) -> None:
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
        if total > max_uncompressed:
            raise ProcessingError("file-too-large", "Archive expands beyond the limit")
    for name in (CONTENT_TYPES, *required):
        if name not in names:
            raise ProcessingError("parse-failed", "Not the expected Office Open XML package")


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


def open_package(
    handle: BinaryIO,
    size: int,
    *,
    max_input: int,
    max_uncompressed: int,
    required: Iterable[str] = (),
) -> None:
    """Prüft Größe, Container, Verzeichnis und DTDs; spult danach zurück."""
    if size > max_input:
        raise ProcessingError("file-too-large", "Document is too large")
    reject_ole(handle)
    handle.seek(0)
    if not handle.read(len(ZIP_MAGIC)).startswith(ZIP_MAGIC):
        raise ProcessingError("parse-failed", "Not a ZIP package")
    handle.seek(0)
    try:
        with zipfile.ZipFile(handle) as archive:
            check_archive(archive, max_uncompressed, required)
            scan_entries(archive)
    except ProcessingError:
        raise
    except (zipfile.BadZipFile, zipfile.LargeZipFile, zlib.error, EOFError, OSError) as exc:
        raise ProcessingError("parse-failed", "Damaged ZIP package") from exc
    except (NotImplementedError, RuntimeError, ValueError) as exc:
        raise ProcessingError("parse-failed", "Unreadable ZIP package") from exc
    handle.seek(0)
