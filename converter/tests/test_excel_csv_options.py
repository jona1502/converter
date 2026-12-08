"""Excel zu CSV: Optionen, Grenzen und der Weg über die CLI (Protokollebene)."""

from __future__ import annotations

import csv
import io
from pathlib import Path

import pytest
from openpyxl import Workbook

from converter.errors import ProtocolError
from converter.limits import parse_limits
from converter.options import ExcelCsvOptions, parse_options
from tests.helpers import DEFAULT_LIMITS, encode, new_id, request, run_cli, target_file


def test_defaults_and_full_options() -> None:
    assert parse_options({"tool": "excel-csv"}) == ExcelCsvOptions(
        sheets="first", delimiter=";", encoding="utf-8-sig"
    )
    full = parse_options(
        {"tool": "excel-csv", "sheets": "all", "delimiter": ",", "encoding": "utf-8"}
    )
    assert full == ExcelCsvOptions(sheets="all", delimiter=",", encoding="utf-8")
    assert isinstance(full, ExcelCsvOptions) and full.archive


@pytest.mark.parametrize(
    "bad",
    [
        {"sheets": "second"},
        {"sheets": 1},
        {"sheets": None},
        {"delimiter": "\t"},
        {"delimiter": "|"},
        {"encoding": "latin-1"},
        {"encoding": "UTF-8"},
        {"formulas": True},
    ],
)
def test_invalid_options_are_rejected(bad: dict[str, object]) -> None:
    with pytest.raises(ProtocolError) as exc:
        parse_options({"tool": "excel-csv", **bad})
    assert exc.value.code == "invalid-options"


def test_spreadsheet_limits_have_defaults_and_overrides() -> None:
    limits = parse_limits(DEFAULT_LIMITS)
    assert (
        limits.spreadsheet_max_input_bytes,
        limits.spreadsheet_max_uncompressed_bytes,
        limits.spreadsheet_max_cells,
        limits.spreadsheet_max_sheets,
        limits.spreadsheet_max_output_bytes,
    ) == (20_971_520, 209_715_200, 1_000_000, 100, 104_857_600)
    assert parse_limits({**DEFAULT_LIMITS, "spreadsheetMaxCells": 7}).spreadsheet_max_cells == 7
    with pytest.raises(ProtocolError):
        parse_limits({**DEFAULT_LIMITS, "spreadsheetMaxSheets": 0})


def test_request_needs_exactly_one_result_without_level(tmp_path: Path) -> None:
    from converter.protocol import parse_request

    options = {"tool": "excel-csv"}
    good = request(tmp_path / "in", options, [(new_id(), None, tmp_path / "out")])
    assert isinstance(parse_request(encode(good)).options, ExcelCsvOptions)
    leveled = request(tmp_path / "in", options, [(new_id(), "high", tmp_path / "out")])
    with pytest.raises(ProtocolError):
        parse_request(encode(leveled))


def test_cli_converts_a_workbook_without_extension(tmp_path: Path) -> None:
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.append(["Stadt", "Einwohner"])
    sheet.append(["Köln", 1_084_831])
    source = tmp_path / "input"
    workbook.save(source)
    target = target_file(tmp_path / "result")
    result_id = new_id()
    body = request(source, {"tool": "excel-csv", "delimiter": ","}, [(result_id, None, target)])
    completed = run_cli(["run"], encode(body))
    assert completed.returncode == 0, completed.stderr
    events = completed.events
    assert events[-1] == {
        "kind": "result",
        "id": result_id,
        "details": {"sheetCount": 1, "sourceSheetCount": 1, "rowCount": 2, "archive": False},
    }
    assert {"kind": "progress", "phase": "encode"} in events
    text = target.read_bytes().decode("utf-8-sig")
    assert list(csv.reader(io.StringIO(text, newline=""))) == [
        ["Stadt", "Einwohner"],
        ["Köln", "1084831"],
    ]


def test_cli_reports_legacy_xls_as_result_error(tmp_path: Path) -> None:
    source = tmp_path / "input"
    source.write_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 512)
    target = target_file(tmp_path / "result")
    result_id = new_id()
    body = request(source, {"tool": "excel-csv"}, [(result_id, None, target)])
    completed = run_cli(["run"], encode(body))
    assert completed.returncode == 0, completed.stderr
    assert completed.events[-1] == {"kind": "error", "id": result_id, "code": "unsupported-type"}
    assert target.read_bytes() == b""
