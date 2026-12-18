"""Word zu PDF: echte DOCX durch LibreOffice, Grenzen, Angriffsdokumente, Sandbox.

Rundreisen brauchen LibreOffice (``soffice.bin``) und Landlock; fehlen sie
(z. B. unter Windows), werden diese Tests mit Grund übersprungen. Das
Testimage (``converter/Dockerfile``, Ziel ``test``) enthält beides.
"""

from __future__ import annotations

import itertools
import os
import subprocess
import sys
import zipfile
from dataclasses import replace
from pathlib import Path

import pypdfium2 as pdfium  # type: ignore[import-untyped]
import pytest

from converter import landlock
from converter.errors import ProcessingError, ProtocolError
from converter.limits import Limits
from converter.options import DocxPdfOptions, parse_options
from converter.processing.docx import pipeline
from converter.protocol import parse_request
from tests.helpers import DEFAULT_LIMITS, LINUX, encode, new_id, request, run_cli, target_file

_COUNTER = itertools.count()
needs_office = pytest.mark.skipif(
    not pipeline.available(), reason="LibreOffice oder Landlock nicht verfügbar"
)
needs_landlock = pytest.mark.skipif(landlock.abi_version() < 1, reason="Landlock nicht verfügbar")
SECRET = "GEHEIMNIS-4711"  # noqa: S105 - Markierung, kein Passwort


def write(path: Path, data: bytes) -> Path:
    path.write_bytes(data)
    return path


def run(
    tmp_path: Path, source: Path, limits: Limits | None = None
) -> tuple[bytes, dict[str, object]]:
    destination = target_file(tmp_path / f"result-{next(_COUNTER)}.pdf")
    details = pipeline.convert(source, destination, limits or Limits())
    return destination.read_bytes(), details


def pdf_text(data: bytes) -> str:
    document = pdfium.PdfDocument(data)
    try:
        return "\n".join(page.get_textpage().get_text_range() for page in document)
    finally:
        document.close()


def rewrite(source: bytes, edits: dict[str, bytes | None], extra: dict[str, bytes]) -> bytes:
    """Ersetzt Einträge eines Pakets (None = unverändert lassen) und ergänzt weitere."""
    import io

    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(source)) as old, zipfile.ZipFile(out, "w") as new:
        for info in old.infolist():
            data = edits.get(info.filename) or old.read(info)
            new.writestr(info, data)
        for name, data in extra.items():
            new.writestr(name, data)
    return out.getvalue()


# --- Optionen und Protokoll ----------------------------------------------------


def test_options_have_no_settings() -> None:
    assert parse_options({"tool": "docx-pdf"}) == DocxPdfOptions()
    with pytest.raises(ProtocolError):
        parse_options({"tool": "docx-pdf", "pageSize": "a4"})


def test_request_has_exactly_one_result_without_level(tmp_path: Path) -> None:
    good = request(tmp_path / "in", {"tool": "docx-pdf"}, [(new_id(), None, tmp_path / "out")])
    assert isinstance(parse_request(encode(good)).options, DocxPdfOptions)
    leveled = request(tmp_path / "in", {"tool": "docx-pdf"}, [(new_id(), "high", tmp_path / "o")])
    with pytest.raises(ProtocolError):
        parse_request(encode(leveled))


def test_limits_are_optional_in_the_protocol(tmp_path: Path) -> None:
    body = request(tmp_path / "in", {"tool": "docx-pdf"}, [(new_id(), None, tmp_path / "out")])
    body["limits"] = {**DEFAULT_LIMITS, "docxMaxPages": 3, "docxMaxOutputBytes": 4096}
    parsed = parse_request(encode(body)).limits
    assert (parsed.docx_max_pages, parsed.docx_max_output_bytes) == (3, 4096)
    assert parsed.docx_max_input_bytes == Limits().docx_max_input_bytes


# --- Rundreisen -------------------------------------------------------------------


@needs_office
def test_document_becomes_pdf_with_text_and_page_count(tmp_path: Path) -> None:
    source = write(tmp_path / "in.docx", pipeline.sample_document(["Grüße aus Köln", "Seite zwei"]))
    data, details = run(tmp_path, source)
    assert data.startswith(b"%PDF-")
    assert details == {"pageCount": 2}
    text = pdf_text(data)
    assert "Grüße aus Köln" in text and "Seite zwei" in text


@needs_office
def test_work_directory_and_pipe_are_removed(tmp_path: Path) -> None:
    source = write(tmp_path / "in.docx", pipeline.sample_document(["x"]))
    run(tmp_path, source)
    leftovers = [
        name
        for name in (entry.name for entry in Path(pipeline.TMP_DIR).iterdir())
        if name.startswith(f"{pipeline.WORK_PREFIX}{os.getpid()}-")
        or name.startswith(pipeline._pipe_prefix())
    ]
    assert leftovers == []


@needs_office
def test_stale_work_directory_of_a_dead_process_is_removed(tmp_path: Path) -> None:
    dead = subprocess.run(
        [sys.executable, "-c", "import os; print(os.getpid())"],
        capture_output=True,
        check=True,
        text=True,
    )
    stale = Path(pipeline.TMP_DIR) / f"{pipeline.WORK_PREFIX}{dead.stdout.strip()}-abc123"
    stale.mkdir()
    (stale / "rest").write_bytes(b"x")
    pipeline.remove_stale_workdirs()
    assert not stale.exists()


@needs_office
def test_page_limit_is_result_too_large(tmp_path: Path) -> None:
    source = write(tmp_path / "in.docx", pipeline.sample_document(["a", "b", "c"]))
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source, replace(Limits(), docx_max_pages=2))
    assert raised.value.code == "result-too-large"


@needs_office
def test_output_limit_is_result_too_large(tmp_path: Path) -> None:
    source = write(tmp_path / "in.docx", pipeline.sample_document(["a"]))
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source, replace(Limits(), docx_max_output_bytes=100))
    assert raised.value.code == "result-too-large"


# --- Container ------------------------------------------------------------------


def test_input_size_limit(tmp_path: Path) -> None:
    source = write(tmp_path / "in.docx", pipeline.sample_document(["a"]))
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source, replace(Limits(), docx_max_input_bytes=100))
    assert raised.value.code == "file-too-large"


def test_declared_expansion_beyond_the_limit_is_rejected(tmp_path: Path) -> None:
    data = rewrite(pipeline.sample_document(["a"]), {}, {"word/media/big.bin": b"\0" * 5000})
    source = write(tmp_path / "in.docx", data)
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source, replace(Limits(), docx_max_uncompressed_bytes=4000))
    assert raised.value.code == "file-too-large"


def test_legacy_doc_is_unsupported(tmp_path: Path) -> None:
    source = write(tmp_path / "in.docx", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 600)
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source)
    assert raised.value.code == "unsupported-type"


def test_password_protected_document_is_encrypted(tmp_path: Path) -> None:
    body = b"\0" * 100 + "EncryptionInfo".encode("utf-16-le") + b"\0" * 100
    source = write(tmp_path / "in.docx", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + body)
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source)
    assert raised.value.code == "encrypted"


@pytest.mark.parametrize("content", [b"", b"hello", b"PK\x03\x04broken"])
def test_garbage_is_parse_failed(tmp_path: Path, content: bytes) -> None:
    source = write(tmp_path / "in.docx", content)
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source)
    assert raised.value.code == "parse-failed"


def test_workbook_instead_of_document_is_parse_failed(tmp_path: Path) -> None:
    import io

    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as package:
        package.writestr("[Content_Types].xml", "<Types/>")
        package.writestr("xl/workbook.xml", "<workbook/>")
    source = write(tmp_path / "in.docx", out.getvalue())
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source)
    assert raised.value.code == "parse-failed"


def test_dtd_is_rejected(tmp_path: Path) -> None:
    sample = pipeline.sample_document(["a"])
    with zipfile.ZipFile(__import__("io").BytesIO(sample)) as package:
        document = package.read(pipeline.DOCUMENT_PART)
    hostile = document.replace(b"<w:document", b'<!DOCTYPE x [<!ENTITY a "b">]><w:document', 1)
    source = write(tmp_path / "in.docx", rewrite(sample, {pipeline.DOCUMENT_PART: hostile}, {}))
    with pytest.raises(ProcessingError) as raised:
        run(tmp_path, source)
    assert raised.value.code == "parse-failed"


# --- Angriffsdokumente: Verweise auf lokale Dateien ------------------------------

_FIELD = (
    '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>'
    '<w:r><w:instrText xml:space="preserve"> {instr} </w:instrText></w:r>'
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>PLATZHALTER</w:t></w:r>'
    '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
)
_REL = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rIdX" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
    'relationships/{kind}" Target="{target}" TargetMode="External"/></Relationships>'
)
_NS_R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'


def hostile(body: str, rel: tuple[str, str] | None = None) -> bytes:
    sample = pipeline.sample_document(["Vorher"])
    with zipfile.ZipFile(__import__("io").BytesIO(sample)) as package:
        document = package.read(pipeline.DOCUMENT_PART).decode()
    document = document.replace("<w:document ", f"<w:document {_NS_R} ", 1)
    document = document.replace("<w:body>", "<w:body>" + body, 1)
    extra = {}
    if rel is not None:
        extra["word/_rels/document.xml.rels"] = _REL.format(kind=rel[0], target=rel[1]).encode()
    return rewrite(sample, {pipeline.DOCUMENT_PART: document.encode()}, extra)


@needs_office
@pytest.mark.parametrize(
    "make",
    [
        lambda s: hostile(_FIELD.format(instr=f'INCLUDETEXT "{s}"')),
        lambda s: hostile(_FIELD.format(instr=f'INCLUDEPICTURE "{s}"')),
        lambda s: hostile('<w:subDoc r:id="rIdX"/>', ("subDocument", Path(s).as_uri())),
        lambda s: hostile(
            '<w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" '
            'style="width:50pt;height:50pt"><v:imagedata r:id="rIdX"/></v:shape>'
            "</w:pict></w:r></w:p>",
            ("image", Path(s).as_uri()),
        ),
    ],
    ids=["includetext", "includepicture", "subdocument", "linked-image"],
)
def test_local_files_never_reach_the_pdf(tmp_path: Path, make) -> None:  # type: ignore[no-untyped-def]
    secret_dir = tmp_path / "fremder-auftrag"
    secret_dir.mkdir()
    secret = write(secret_dir / "geheim.txt", SECRET.encode())
    source = write(tmp_path / "in.docx", make(str(secret)))
    data, _ = run(tmp_path, source)
    assert SECRET not in pdf_text(data)
    assert SECRET.encode() not in data


# --- Sandbox ----------------------------------------------------------------------


@needs_landlock
def test_landlock_hides_everything_outside_the_allowed_paths(tmp_path: Path) -> None:
    secret = write(tmp_path / "geheim.txt", SECRET.encode())
    work = tmp_path / "work"
    work.mkdir()
    code = (
        "import sys\n"
        "from converter import landlock\n"
        "landlock.restrict(['/usr', '/etc', '/lib', '/lib64', '/proc/self'], [sys.argv[2]])\n"
        "open(sys.argv[2] + '/ok', 'w').write('x')\n"
        "try:\n"
        "    open(sys.argv[1]).read()\n"
        "except PermissionError:\n"
        "    print('denied')\n"
        "try:\n"
        "    open('/proc/1/environ').read()\n"
        "except PermissionError:\n"
        "    print('denied')\n"
    )
    env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parent.parent)}
    prctl = "import ctypes; ctypes.CDLL(None).prctl(38, 1, 0, 0, 0)\n"  # PR_SET_NO_NEW_PRIVS
    completed = subprocess.run(
        [sys.executable, "-c", prctl + code, str(secret), str(work)],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    assert completed.stdout.split() == ["denied", "denied"]
    assert (work / "ok").read_text() == "x"


@pytest.mark.skipif(not LINUX, reason="seccomp nur unter Linux")
def test_local_sockets_allow_only_unix_sockets() -> None:
    code = (
        "import socket, sys\n"
        "from converter.sandbox import deny_network\n"
        "deny_network(local_sockets=True)\n"
        "unix = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
        "try:\n"
        "    unix.connect('/nonexistent-socket')\n"
        "except PermissionError:\n"
        "    print('connect-denied')\n"
        "except OSError:\n"
        "    print('connect-reached')\n"
        "for family in (socket.AF_INET, socket.AF_INET6, socket.AF_NETLINK):\n"
        "    try:\n"
        "        socket.socket(family, socket.SOCK_DGRAM)\n"
        "        print('allowed')\n"
        "    except PermissionError:\n"
        "        print('denied')\n"
        "try:\n"
        "    socket.socketpair()\n"
        "except PermissionError:\n"
        "    print('pair-denied')\n"
    )
    env = {**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parent.parent)}
    completed = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, env=env, check=False
    )
    assert completed.returncode == 0, completed.stderr
    assert completed.stdout.split() == [
        "connect-denied",
        "denied",
        "denied",
        "denied",
        "pair-denied",
    ]


# --- Ende zu Ende über die CLI (mit Sandbox) -------------------------------------


@needs_office
def test_cli_converts_inside_the_sandbox(tmp_path: Path) -> None:
    source = write(tmp_path / "in", pipeline.sample_document(["Hallo Sandbox"]))
    target = target_file(tmp_path / "out")
    result_id = new_id()
    body = request(
        source,
        {"tool": "docx-pdf"},
        [(result_id, None, target)],
        memory=2 << 30,
        timeout=120,
        outputLimit=60 << 20,
    )
    completed = run_cli(["run"], encode(body), timeout=180)
    assert completed.returncode == 0, completed.stderr
    events = completed.events
    assert events[0] == {"kind": "progress", "phase": "encode"}
    assert events[-1] == {"kind": "result", "id": result_id, "details": {"pageCount": 1}}
    assert "Hallo Sandbox" in pdf_text(target.read_bytes())
