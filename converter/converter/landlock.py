"""Landlock-Dateisystemsperre für Kindprozesse mit großer Angriffsfläche.

LibreOffice kennt viele Wege, beim Laden weitere Dateien zu öffnen (verknüpfte
Bilder, Felder wie INCLUDETEXT, Unterdokumente, OLE-Verknüpfungen). Statt
jeden Weg im Dokument zu suchen, sperrt Landlock den Prozess auf wenige
Pfade: Systemdateien nur lesend, ein privates Arbeitsverzeichnis lesend und
schreibend. Das Speicherverzeichnis mit fremden Aufträgen und ``/proc`` des
Go-Workers (Umgebung mit Secrets) sind damit unerreichbar.

``restrict`` läuft im Kindprozess zwischen ``fork`` und ``exec``
(``preexec_fn``) und betrifft nur diesen Prozess und seine Nachkommen. Der
Konverter selbst bleibt unberührt. Ohne Landlock (alter Kernel, Seccomp-Profil
des Containers verbietet die Aufrufe) schlägt ``restrict`` geschlossen fehl.

Kernel-Schnittstelle: include/uapi/linux/landlock.h. Die Aufrufnummern sind
auf x86_64 und aarch64 gleich.
"""

from __future__ import annotations

import ctypes
import os
import platform
import stat
from collections.abc import Iterable
from typing import Final

SYS_CREATE_RULESET: Final = 444
SYS_ADD_RULE: Final = 445
SYS_RESTRICT_SELF: Final = 446
CREATE_RULESET_VERSION: Final = 1
RULE_PATH_BENEATH: Final = 1

EXECUTE: Final = 1 << 0
WRITE_FILE: Final = 1 << 1
READ_FILE: Final = 1 << 2
READ_DIR: Final = 1 << 3
REMOVE_DIR: Final = 1 << 4
REMOVE_FILE: Final = 1 << 5
MAKE_CHAR: Final = 1 << 6
MAKE_DIR: Final = 1 << 7
MAKE_REG: Final = 1 << 8
MAKE_SOCK: Final = 1 << 9
MAKE_FIFO: Final = 1 << 10
MAKE_BLOCK: Final = 1 << 11
MAKE_SYM: Final = 1 << 12
REFER: Final = 1 << 13  # ABI 2
TRUNCATE: Final = 1 << 14  # ABI 3

ABI1_ACCESS: Final = (1 << 13) - 1
# Rechte, die auch für eine einzelne Datei (nicht nur ein Verzeichnis) gelten.
FILE_ACCESS: Final = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE
READ_ONLY: Final = EXECUTE | READ_FILE | READ_DIR

# Prozessbezogene Scopes (ABI 6): keine abstrakten Unix-Sockets und keine
# Signale an Prozesse außerhalb der Sandbox.
SCOPE_ABSTRACT_UNIX_SOCKET: Final = 1 << 0
SCOPE_SIGNAL: Final = 1 << 1


class _RulesetAttr(ctypes.Structure):
    _fields_ = (
        ("handled_access_fs", ctypes.c_uint64),
        ("handled_access_net", ctypes.c_uint64),
        ("scoped", ctypes.c_uint64),
    )


class _PathBeneathAttr(ctypes.Structure):
    _pack_ = 1
    _fields_ = (("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32))


class LandlockError(OSError):
    pass


def _libc() -> ctypes.CDLL:
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    return libc


def abi_version() -> int:
    """Landlock-ABI des Kernels; 0 wenn nicht verfügbar."""
    if platform.system() != "Linux":
        return 0
    libc = _libc()
    version = libc.syscall(SYS_CREATE_RULESET, None, ctypes.c_size_t(0), CREATE_RULESET_VERSION)
    return max(int(version), 0)


def handled_access(abi: int) -> int:
    access = ABI1_ACCESS
    if abi >= 2:
        access |= REFER
    if abi >= 3:
        access |= TRUNCATE
    return access


def restrict(
    read_paths: Iterable[str], write_paths: Iterable[str], socket_paths: Iterable[str] = ()
) -> None:
    """Sperrt den aufrufenden Prozess auf die genannten Pfade.

    ``read_paths``: lesen und ausführen (Verzeichnisse rekursiv, auch einzelne
    Dateien). ``write_paths``: alle Rechte unterhalb dieser Verzeichnisse.
    ``socket_paths``: nur Unix-Sockets anlegen (``bind``), weder lesen noch
    löschen.
    Nicht vorhandene Lesepfade werden übersprungen; fehlende Schreibpfade sind
    ein Fehler. Setzt ``no_new_privs`` voraus (die Sandbox setzt es).
    """
    abi = abi_version()
    if abi < 1:
        raise LandlockError(0, "landlock unavailable")
    access = handled_access(abi)
    attr = _RulesetAttr(handled_access_fs=access, handled_access_net=0, scoped=0)
    size = 8  # nur handled_access_fs (ABI 1)
    if abi >= 6:
        attr.scoped = SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL
        size = ctypes.sizeof(_RulesetAttr)
    libc = _libc()
    ruleset = int(libc.syscall(SYS_CREATE_RULESET, ctypes.byref(attr), ctypes.c_size_t(size), 0))
    if ruleset < 0:
        raise LandlockError(ctypes.get_errno(), "landlock_create_ruleset")
    try:
        for path in read_paths:
            _add(libc, ruleset, path, READ_ONLY & access, required=False)
        for path in write_paths:
            _add(libc, ruleset, path, access, required=True)
        for path in socket_paths:
            _add(libc, ruleset, path, MAKE_SOCK, required=True)
        if libc.syscall(SYS_RESTRICT_SELF, ruleset, 0):
            raise LandlockError(ctypes.get_errno(), "landlock_restrict_self")
    finally:
        os.close(ruleset)


def _add(libc: ctypes.CDLL, ruleset: int, path: str, access: int, *, required: bool) -> None:
    try:
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    except FileNotFoundError:
        if required:
            raise
        return
    try:
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            access &= FILE_ACCESS
        rule = _PathBeneathAttr(allowed_access=access, parent_fd=fd)
        if libc.syscall(SYS_ADD_RULE, ruleset, RULE_PATH_BENEATH, ctypes.byref(rule), 0):
            raise LandlockError(ctypes.get_errno(), "landlock_add_rule")
    finally:
        os.close(fd)
