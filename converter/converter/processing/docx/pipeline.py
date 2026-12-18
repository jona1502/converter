"""Word zu PDF mit LibreOffice (headless); nur im isolierten Prozess.

Ablauf:

1. Paket prüfen (``ooxml``): OLE2 (``.doc``, passwortgeschützt) ablehnen,
   ZIP-Verzeichnis, entpackte Größe, DTDs, ``word/document.xml`` vorhanden.
2. Privates Arbeitsverzeichnis unter ``/tmp`` anlegen, Eingabe hineinkopieren
   und ein frisches LibreOffice-Profil mit gehärteten Einstellungen schreiben
   (keine Makros, keine aktiven Inhalte, keine Verknüpfungen).
3. ``soffice.bin`` mit festen Argumenten starten. Das Kind erbt RLIMITs,
   ``no_new_privs`` und den Seccomp-Filter (mit ``local_sockets``) und wird
   vor ``exec`` per Landlock auf Systemdateien (lesend) und das
   Arbeitsverzeichnis gesperrt. Dateien anderer Aufträge und ``/proc`` des
   Workers sind damit unerreichbar, gleich welche Dokumentfunktion LibreOffice
   eine Datei öffnen lässt.
4. PDF prüfen (Größe, Seitenzahl mit pikepdf) und in die von Go angelegte
   Ergebnisdatei kopieren.

Das Arbeitsverzeichnis entfernt ``finally``; Reste abgestürzter Läufe (SIGKILL
beim Zeitlimit) räumt der nächste Lauf weg. Design:
docs/superpowers/specs/2026-12-18-docx-pdf-design.md
"""

from __future__ import annotations

import contextlib
import ctypes
import io
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any, Final

import pikepdf

from converter import landlock
from converter.errors import ProcessingError
from converter.limits import Limits
from converter.processing import ooxml
from converter.processing.files import open_result

SOFFICE: Final = Path("/usr/lib/libreoffice/program/soffice.bin")
DOCUMENT_PART: Final = "word/document.xml"
TMP_DIR: Final = "/tmp"  # noqa: S108 - fester Ort der LibreOffice-Instanz-Pipe
WORK_PREFIX: Final = "docx-pdf-"
_WORK_NAME = re.compile(r"docx-pdf-(\d+)-[A-Za-z0-9_]+")
INPUT_NAME: Final = "dokument.docx"
OUTPUT_NAME: Final = "dokument.pdf"
# Beim ersten Start mit neuem Profil beendet sich LibreOffice mit 81 und will
# neu gestartet werden (sonst übernimmt das der Wrapper oosplash).
RESTART_CODE: Final = 81
MAX_STARTS: Final = 3
PR_SET_PDEATHSIG: Final = 1
PR_SET_NO_NEW_PRIVS: Final = 38
# Thread-Stack der Kinder (glibc nimmt RLIMIT_STACK als Vorgabe), wie bei Video.
CHILD_STACK_BYTES: Final = 8 << 20
_COPY_CHUNK: Final = 1 << 20

# Nur lesen und ausführen. /proc/self ergibt im Kind dessen eigene PID.
READ_PATHS: Final = (
    "/usr",
    "/etc",
    "/lib",
    "/lib64",
    "/var/cache/fontconfig",
    "/dev/null",
    "/dev/urandom",
    "/proc/self",
)

# Frisches Profil je Auftrag: Makros und aktive Inhalte (OLE, DDE) aus,
# Verknüpfungen nur aus vertrauenswürdigen Orten (keine), beim Laden weder
# Verknüpfungen (0 = nie) noch Felder aktualisieren. Landlock bleibt die
# eigentliche Grenze; dies ist eine zusätzliche Schicht.
REGISTRY: Final = """<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" \
xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">\
<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">\
<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">\
<prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">\
<prop oor:name="DisableActiveContent" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update">\
<prop oor:name="Link" oor:op="fuse"><value>0</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update">\
<prop oor:name="Field" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc">\
<prop oor:name="UseLocking" oor:op="fuse"><value>false</value></prop></item>
</oor:items>
"""


_W: Final = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_CONTENT_TYPES_XML: Final = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" '
    'ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Override PartName="/word/document.xml" ContentType="application/'
    'vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
)
_PACKAGE_RELS: Final = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/'
    '2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
)


def sample_document(pages: list[str]) -> bytes:
    """Kleinste gültige DOCX: je Eintrag ein Absatz, getrennt durch Seitenumbrüche.

    Für Probe und Tests; der Text wird XML-maskiert.
    """
    from xml.sax.saxutils import escape

    body = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'.join(
        f"<w:p><w:r><w:t>{escape(text)}</w:t></w:r></w:p>" for text in pages
    )
    document = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{_W}"><w:body>{body}</w:body></w:document>'
    )
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as package:
        package.writestr("[Content_Types].xml", _CONTENT_TYPES_XML)
        package.writestr("_rels/.rels", _PACKAGE_RELS)
        package.writestr(DOCUMENT_PART, document)
    return out.getvalue()


def available() -> bool:
    """LibreOffice installiert und Landlock nutzbar (sonst geschlossen aus)."""
    return SOFFICE.is_file() and landlock.abi_version() >= 1


def soffice_args(work: Path) -> list[str]:
    return [
        str(SOFFICE),
        f"-env:UserInstallation={(work / 'profile').as_uri()}",
        "--headless",
        "--invisible",
        "--nologo",
        "--nodefault",
        "--norestore",
        "--nolockcheck",
        "--infilter=MS Word 2007 XML",
        "--convert-to",
        "pdf:writer_pdf_Export",
        "--outdir",
        str(work / "out"),
        str(work / INPUT_NAME),
    ]


def child_env(work: Path) -> dict[str, str]:
    return {"HOME": str(work), "TMPDIR": str(work), "LC_ALL": "C.UTF-8"}


def _restrict_child(work: str) -> None:
    """Im Kind vor exec: Stack begrenzen, mit dem Konverter sterben, Landlock."""
    import resource  # nur unter Linux vorhanden

    soft, hard = resource.getrlimit(resource.RLIMIT_STACK)
    if soft == resource.RLIM_INFINITY or soft > CHILD_STACK_BYTES:
        resource.setrlimit(resource.RLIMIT_STACK, (CHILD_STACK_BYTES, hard))
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int, *([ctypes.c_ulong] * 4)]
    libc.prctl(PR_SET_PDEATHSIG, int(signal.SIGKILL), 0, 0, 0)
    # Landlock verlangt no_new_privs; die Sandbox setzt es bereits, hier
    # zusätzlich, damit die Sperre nie von der Aufrufreihenfolge abhängt.
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0):
        raise OSError(ctypes.get_errno(), "no_new_privs unavailable")
    landlock.restrict(READ_PATHS, [work], [TMP_DIR])


def _pipe_prefix() -> str:
    return f"OSL_PIPE_{os.getuid()}_SingleOfficeIPC_"


def remove_pipes() -> None:
    """Entfernt Instanz-Pipes (Unix-Sockets) von LibreOffice in /tmp.

    ``soffice.bin`` darf sie wegen Landlock nicht selbst löschen. Ein fremder,
    noch gebundener Socket desselben Nutzers bleibt für dessen Prozess nutzbar:
    gelöscht wird nur der Name, und ``connect`` ist ohnehin gesperrt.
    """
    prefix = _pipe_prefix()
    with contextlib.suppress(OSError), os.scandir(TMP_DIR) as entries:
        for entry in entries:
            if entry.name.startswith(prefix):
                with contextlib.suppress(OSError):
                    if stat.S_ISSOCK(entry.stat(follow_symlinks=False).st_mode):
                        Path(entry.path).unlink()


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def remove_stale_workdirs() -> None:
    """Entfernt Arbeitsverzeichnisse beendeter Konverterprozesse."""
    with contextlib.suppress(OSError), os.scandir(TMP_DIR) as entries:
        for entry in entries:
            match = _WORK_NAME.fullmatch(entry.name)
            if match is None or int(match.group(1)) == os.getpid():
                continue
            if entry.is_dir(follow_symlinks=False) and not _alive(int(match.group(1))):
                shutil.rmtree(entry.path, ignore_errors=True)


def _copy(source: Any, target: Any, limit: int) -> None:
    copied = 0
    while chunk := source.read(_COPY_CHUNK):
        copied += len(chunk)
        if copied > limit:
            raise ProcessingError("result-too-large", "PDF is too large")
        target.write(chunk)


def _prepare(work: Path, handle: Any) -> None:
    with (work / INPUT_NAME).open("xb") as copy:
        shutil.copyfileobj(handle, copy, _COPY_CHUNK)
    user = work / "profile" / "user"
    user.mkdir(parents=True, mode=0o700)
    (user / "registrymodifications.xcu").write_text(REGISTRY, encoding="utf-8")
    (work / "out").mkdir(mode=0o700)


def _run(work: Path) -> None:
    preexec = (lambda: _restrict_child(str(work))) if sys.platform == "linux" else None
    for _ in range(MAX_STARTS):
        try:
            # Feste Argumente ohne Shell; das Zeitlimit setzen Go
            # (Prozessgruppe) und alarm() der Sandbox (Parent-Death-Signal).
            returncode = subprocess.run(  # noqa: S603
                soffice_args(work),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                env=child_env(work),
                preexec_fn=preexec,  # sicher: der Konverter ist einthreadig
                check=False,
            ).returncode
        except (OSError, subprocess.SubprocessError) as exc:
            raise ProcessingError("encode-failed", "LibreOffice did not start") from exc
        finally:
            remove_pipes()
        if returncode != RESTART_CODE:
            break
    else:
        raise ProcessingError("encode-failed", "LibreOffice kept restarting")
    xfsz = getattr(signal, "SIGXFSZ", None)
    if xfsz is not None and returncode == -xfsz:
        raise ProcessingError("result-too-large", "PDF exceeds the file size limit")
    xcpu = getattr(signal, "SIGXCPU", None)
    if xcpu is not None and returncode == -xcpu:
        # Gleiches Signal an uns, damit Go ``timeout`` meldet (wie Video).
        signal.signal(xcpu, signal.SIG_DFL)
        signal.raise_signal(xcpu)
    if returncode != 0:
        raise ProcessingError("encode-failed", "LibreOffice failed")


def _page_count(pdf: Path, limits: Limits) -> int:
    try:
        with pikepdf.open(pdf) as document:
            pages = len(document.pages)
    except pikepdf.PdfError as exc:
        raise ProcessingError("encode-failed", "LibreOffice wrote no valid PDF") from exc
    if pages < 1:
        raise ProcessingError("encode-failed", "Empty PDF")
    if pages > limits.docx_max_pages:
        raise ProcessingError("result-too-large", "Too many pages")
    return pages


def convert(source: Path, target: Path, limits: Limits) -> dict[str, Any]:
    with source.open("rb") as handle:
        size = os.fstat(handle.fileno()).st_size
        ooxml.open_package(
            handle,
            size,
            max_input=limits.docx_max_input_bytes,
            max_uncompressed=limits.docx_max_uncompressed_bytes,
            required=(DOCUMENT_PART,),
        )
        # Erst nach der Paketprüfung: ungültige Eingaben behalten ihren Code.
        if not SOFFICE.is_file():
            raise ProcessingError("encode-failed", "LibreOffice is not installed")
        remove_stale_workdirs()
        work = Path(tempfile.mkdtemp(prefix=f"{WORK_PREFIX}{os.getpid()}-", dir=TMP_DIR))
        try:
            _prepare(work, handle)
            handle.close()
            return _convert_in(work, target, limits)
        finally:
            shutil.rmtree(work, ignore_errors=True)


def _convert_in(work: Path, target: Path, limits: Limits) -> dict[str, Any]:
    _run(work)
    pdf = work / "out" / OUTPUT_NAME
    try:
        info = pdf.lstat()
    except FileNotFoundError as exc:
        raise ProcessingError("encode-failed", "LibreOffice wrote no PDF") from exc
    if not stat.S_ISREG(info.st_mode) or info.st_size == 0:
        raise ProcessingError("encode-failed", "LibreOffice wrote no PDF")
    if info.st_size > limits.docx_max_output_bytes:
        raise ProcessingError("result-too-large", "PDF is too large")
    pages = _page_count(pdf, limits)
    with pdf.open("rb") as produced, os.fdopen(open_result(target), "wb") as out:
        _copy(produced, out, limits.docx_max_output_bytes)
    return {"pageCount": pages}
