"""Excel zu CSV: echte Mappen (openpyxl) durch die Pipeline, Ausgabe unabhängig geprüft."""

from __future__ import annotations

import csv
import datetime as dt
import io
import itertools
import zipfile
from dataclasses import replace
from pathlib import Path

import pytest
from openpyxl import Workbook

from converter.errors import ProcessingError
from converter.limits import Limits
from converter.options import ExcelCsvOptions
from converter.processing.spreadsheet.pipeline import cell_text, sheet_file_names
from tests.helpers import target_file

_COUNTER = itertools.count()


def make_workbook(path: Path, sheets: dict[str, list[list[object]]]) -> Path:
    workbook = Workbook()
    first = True
    for title, rows in sheets.items():
        sheet = workbook.active if first else workbook.create_sheet()
        assert sheet is not None
        first = False
        sheet.title = title
        for row in rows:
            sheet.append(row)
    workbook.save(path)
    return path


def run(
    tmp_path: Path,
    source: Path,
    options: ExcelCsvOptions | None = None,
    limits: Limits | None = None,
) -> tuple[bytes, dict[str, object], list[tuple[int, int]]]:
    from converter.processing.spreadsheet.pipeline import convert

    destination = target_file(tmp_path / f"result-{next(_COUNTER)}.bin")
    events: list[tuple[int, int]] = []
    details = convert(
        source,
        destination,
        options or ExcelCsvOptions(),
        limits or Limits(),
        lambda c, t: events.append((c, t)),
    )
    return destination.read_bytes(), details, events


def rows_of(data: bytes, delimiter: str = ";") -> list[list[str]]:
    text = data.decode("utf-8-sig")
    return list(csv.reader(io.StringIO(text, newline=""), delimiter=delimiter))


def test_first_sheet_is_one_csv_with_bom_semicolon_and_crlf(tmp_path: Path) -> None:
    source = make_workbook(
        tmp_path / "in.xlsx",
        {"Umsatz": [["Name", "Betrag"], ["Müller; GmbH", 12.5], ["Zeile\nzwei", 3]], "B": [[1]]},
    )
    data, details, events = run(tmp_path, source)
    assert data.startswith(b"\xef\xbb\xbf")
    assert b"\r\n" in data
    assert rows_of(data) == [["Name", "Betrag"], ["Müller; GmbH", "12.5"], ["Zeile\nzwei", "3"]]
    assert details == {"sheetCount": 1, "sourceSheetCount": 2, "rowCount": 3, "archive": False}
    assert events == [(0, 1), (1, 1)]


def test_comma_and_plain_utf8(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"A": [["ä", "x,y"]]})
    data, _, _ = run(tmp_path, source, ExcelCsvOptions(delimiter=",", encoding="utf-8"))
    assert not data.startswith(b"\xef\xbb\xbf")
    assert data == 'ä,"x,y"\r\n'.encode()


def test_all_sheets_give_a_zip_with_one_csv_each(tmp_path: Path) -> None:
    source = make_workbook(
        tmp_path / "in.xlsx",
        {"Erstes": [["a"]], "Zweites Blatt": [["b"], ["c"]], "Drittes": [["d"]]},
    )
    data, details, events = run(tmp_path, source, ExcelCsvOptions(sheets="all"))
    with zipfile.ZipFile(io.BytesIO(data)) as bundle:
        assert bundle.testzip() is None
        assert bundle.namelist() == ["Erstes.csv", "Zweites Blatt.csv", "Drittes.csv"]
        assert rows_of(bundle.read("Zweites Blatt.csv")) == [["b"], ["c"]]
        assert bundle.read("Drittes.csv").startswith(b"\xef\xbb\xbf")
    assert details == {"sheetCount": 3, "sourceSheetCount": 3, "rowCount": 4, "archive": True}
    assert events == [(0, 3), (1, 3), (2, 3), (3, 3)]


def test_all_with_one_sheet_is_still_an_archive(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"Nur": [[1, 2]]})
    data, details, _ = run(tmp_path, source, ExcelCsvOptions(sheets="all"))
    assert zipfile.is_zipfile(io.BytesIO(data))
    assert details["archive"] is True


def test_values_types_and_iso_dates(tmp_path: Path) -> None:
    source = make_workbook(
        tmp_path / "in.xlsx",
        {
            "T": [
                [
                    True,
                    False,
                    3,
                    2.0,
                    0.1,
                    dt.datetime(2026, 12, 8, 14, 30, 5),
                    dt.date(2026, 1, 2),
                    dt.time(7, 5),
                ]
            ]
        },
    )
    data, _, _ = run(tmp_path, source)
    assert rows_of(data) == [
        ["TRUE", "FALSE", "3", "2", "0.1", "2026-12-08T14:30:05", "2026-01-02", "07:05:00"]
    ]


def test_formulas_are_never_evaluated(tmp_path: Path) -> None:
    # openpyxl speichert keine Ergebniswerte: Formeln ohne Cache ergeben leere Zellen.
    source = make_workbook(tmp_path / "in.xlsx", {"F": [[1, "=A1*2", '=HYPERLINK("x")', "ende"]]})
    data, _, _ = run(tmp_path, source)
    assert rows_of(data) == [["1", "", "", "ende"]]


def test_cached_formula_values_are_used(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"F": [[1, 2, "=A1+B1"]]})
    patched = tmp_path / "cached.xlsx"
    with zipfile.ZipFile(source) as original, zipfile.ZipFile(patched, "w") as out:
        for item in original.infolist():
            body = original.read(item)
            if item.filename == "xl/worksheets/sheet1.xml":
                body = body.replace(b"<f>A1+B1</f><v></v>", b"<f>A1+B1</f><v>3</v>")
                body = body.replace(b"<f>A1+B1</f><v />", b"<f>A1+B1</f><v>3</v>")
                assert b"<v>3</v>" in body
            out.writestr(item, body)
    data, _, _ = run(tmp_path, patched)
    assert rows_of(data) == [["1", "2", "3"]]


def test_grid_is_rectangular_and_trimmed(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"G": [[None, "b"], [], ["x", None, "z"], [], []]})
    data, details, _ = run(tmp_path, source)
    assert rows_of(data) == [["", "b", ""], ["", "", ""], ["x", "", "z"]]
    assert details["rowCount"] == 3


def test_empty_sheet_gives_one_empty_line(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"Leer": []})
    data, details, _ = run(tmp_path, source, ExcelCsvOptions(encoding="utf-8"))
    assert data == b"\r\n"
    assert details["rowCount"] == 0


def test_cell_limit_counts_all_selected_sheets(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"A": [[1, 2]] * 3, "B": [[1, 2]] * 3})
    limits = replace(Limits(), spreadsheet_max_cells=10)
    run(tmp_path, source, ExcelCsvOptions(sheets="first"), limits)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source, ExcelCsvOptions(sheets="all"), limits)
    assert error.value.code == "result-too-large"


def test_declared_dimension_is_ignored(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"D": [["a", "b"]]})
    patched = tmp_path / "dim.xlsx"
    with zipfile.ZipFile(source) as original, zipfile.ZipFile(patched, "w") as out:
        for item in original.infolist():
            body = original.read(item)
            if item.filename == "xl/worksheets/sheet1.xml":
                body = body.replace(
                    b'<dimension ref="A1:B1"/>', b'<dimension ref="A1:XFD1048576"/>'
                )
                assert b"XFD1048576" in body
            out.writestr(item, body)
    data, _, _ = run(tmp_path, patched, limits=replace(Limits(), spreadsheet_max_cells=4))
    assert rows_of(data) == [["a", "b"]]


def test_far_away_cell_hits_the_cell_limit(tmp_path: Path) -> None:
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet["A1"] = "a"
    sheet["XFD1048576"] = "z"
    source = tmp_path / "far.xlsx"
    workbook.save(source)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source)
    assert error.value.code == "result-too-large"


def test_output_limit_counts_uncompressed_csv(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"A": [["x" * 1000]] * 50})
    limits = replace(Limits(), spreadsheet_max_output_bytes=10_000)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source, ExcelCsvOptions(sheets="all"), limits)
    assert error.value.code == "result-too-large"


def test_sheet_limit(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {f"S{i}": [[i]] for i in range(3)})
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source, limits=replace(Limits(), spreadsheet_max_sheets=2))
    assert error.value.code == "file-too-large"


def test_input_size_limit(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"A": [[1]]})
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source, limits=replace(Limits(), spreadsheet_max_input_bytes=100))
    assert error.value.code == "file-too-large"


def _zip(path: Path, entries: dict[str, bytes]) -> Path:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as bundle:
        for name, body in entries.items():
            bundle.writestr(name, body)
    return path


def test_declared_expansion_beyond_the_limit_is_rejected(tmp_path: Path) -> None:
    # 50 MB Nullen komprimieren auf wenige KB: klassische ZIP-Bombe.
    source = _zip(
        tmp_path / "bomb.xlsx", {"[Content_Types].xml": b"<x/>", "big": b"\0" * 50_000_000}
    )
    assert source.stat().st_size < 200_000
    with pytest.raises(ProcessingError) as error:
        run(
            tmp_path,
            source,
            limits=replace(Limits(), spreadsheet_max_uncompressed_bytes=10_000_000),
        )
    assert error.value.code == "file-too-large"


def test_lying_size_header_cannot_expand_further(tmp_path: Path) -> None:
    source = _zip(tmp_path / "lie.xlsx", {"[Content_Types].xml": b"<x/>", "big": b"\0" * 100_000})
    data = bytearray(source.read_bytes())
    # Deklarierte Größe im Zentralverzeichnis auf 10 Byte setzen.
    central = data.rfind(b"PK\x01\x02")
    data[central + 24 : central + 28] = (10).to_bytes(4, "little")
    source.write_bytes(bytes(data))
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source)
    assert error.value.code == "parse-failed"


@pytest.mark.parametrize(
    "body",
    [
        b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>',
        '<?xml version="1.0" encoding="UTF-16"?><!DOCTYPE x><x/>'.encode("utf-16-le"),
        b'<!ENTITY xxe SYSTEM "file:///etc/passwd">',
    ],
)
def test_dtds_and_entities_are_rejected(tmp_path: Path, body: bytes) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"A": [[1]]})
    patched = tmp_path / "dtd.xlsx"
    with zipfile.ZipFile(source) as original, zipfile.ZipFile(patched, "w") as out:
        for item in original.infolist():
            data = original.read(item)
            if item.filename == "xl/sharedStrings.xml" or item.filename.endswith("sheet1.xml"):
                data = body
            out.writestr(item, data)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, patched)
    assert error.value.code == "parse-failed"


def test_dtd_split_across_chunks_is_found(tmp_path: Path) -> None:
    from converter.processing.spreadsheet import pipeline

    padding = b" " * (pipeline._CHUNK - 4)
    source = _zip(
        tmp_path / "split.xlsx",
        {"[Content_Types].xml": b"<x/>", "xl/a.xml": padding + b"<!DOCTYPE x><x/>"},
    )
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source)
    assert error.value.code == "parse-failed"


def test_legacy_xls_is_unsupported(tmp_path: Path) -> None:
    source = tmp_path / "alt.xls"
    source.write_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 1000)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source)
    assert error.value.code == "unsupported-type"


def test_password_protected_workbook_is_encrypted(tmp_path: Path) -> None:
    source = tmp_path / "geheim.xlsx"
    body = b"\0" * 100 + "EncryptionInfo".encode("utf-16-le") + b"\0" * 100
    source.write_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + body)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source)
    assert error.value.code == "encrypted"


@pytest.mark.parametrize(
    "content",
    [b"not a zip at all", b"PK\x03\x04broken", b""],
)
def test_garbage_is_parse_failed(tmp_path: Path, content: bytes) -> None:
    source = tmp_path / "x.xlsx"
    source.write_bytes(content)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source)
    assert error.value.code == "parse-failed"


def test_zip_without_workbook_is_parse_failed(tmp_path: Path) -> None:
    source = _zip(tmp_path / "x.xlsx", {"[Content_Types].xml": b"<Types/>", "a.txt": b"hi"})
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source)
    assert error.value.code == "parse-failed"


def test_macro_workbook_is_read_as_data(tmp_path: Path) -> None:
    source = make_workbook(tmp_path / "in.xlsx", {"M": [["ok"]]})
    macro = tmp_path / "macro.xlsm"
    with zipfile.ZipFile(source) as original, zipfile.ZipFile(macro, "w") as out:
        for item in original.infolist():
            out.writestr(item, original.read(item))
        out.writestr("xl/vbaProject.bin", b"\0VBA-not-executed\0")
    data, _, _ = run(tmp_path, macro)
    assert rows_of(data) == [["ok"]]


def test_cell_text_edge_cases() -> None:
    assert cell_text(None) == ""
    assert cell_text(1e20) == "1e+20"
    assert cell_text(-0.5) == "-0.5"
    assert cell_text(dt.timedelta(hours=26, minutes=30)) == "26:30:00"
    assert cell_text(dt.timedelta(seconds=-90)) == "-0:01:30"
    assert cell_text(dt.datetime(2026, 1, 1, 0, 0, 0, 500_000)) == "2026-01-01T00:00:00.500"
    assert cell_text("#DIV/0!") == "#DIV/0!"


def test_sheet_file_names_are_safe_and_unique() -> None:
    assert sheet_file_names(["a:b", "CON", "..", "A:B", "Ümlaut (1)", "x" * 200]) == [
        "a_b.csv",
        "_CON.csv",
        "tabelle-3.csv",
        "A_B-2.csv",
        "Ümlaut (1).csv",
        "x" * 80 + ".csv",
    ]
