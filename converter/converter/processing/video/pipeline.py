"""Video zu MP4/MP3/WAV mit ffmpeg; nur im isolierten Prozess.

ffmpeg und ffprobe laufen als Kindprozesse und erben RLIMITs, ``no_new_privs``
und den seccomp-Filter der Sandbox (keine Sockets). Alle Argumente sind fest;
variabel sind nur die von Go erzeugten absoluten Pfade (immer mit ``file:``),
die validierten Optionen und die Grenzen als Zahlen. Der Demuxer wird aus den
Magic Bytes gewählt und erzwungen, damit Playlists (HLS, concat), die weitere
Dateien öffnen könnten, nie interpretiert werden.

Design: docs/superpowers/specs/2026-12-08-video-convert-design.md
"""

from __future__ import annotations

import ctypes
import json
import shutil
import signal
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from converter.errors import ProcessingError
from converter.limits import Limits
from converter.options import VideoOptions

INPUTS: Final = ("mp4", "mov", "m4v", "webm", "mkv")
OUTPUTS: Final = ("mp4", "mp3", "wav")
# Feste Orte im Image; PATH nur als Rückfall für Entwicklungsumgebungen.
SEARCH_DIRS: Final = ("/usr/bin", "/usr/local/bin")
# Kinder bekommen eine leere Umgebung (keine Proxy-/Pfadvariablen).
CHILD_ENV: Final = {"LC_ALL": "C"}
# Box-Typen an Offset 4 einer ISO-BMFF-/QuickTime-Datei.
MOV_BOXES: Final = frozenset({b"ftyp", b"moov", b"mdat", b"wide", b"free", b"skip"})
EBML_MAGIC: Final = b"\x1a\x45\xdf\xa3"
MAX_PROBE_OUTPUT: Final = 1 << 20
PR_SET_PDEATHSIG: Final = 1
# Thread-Stack der ffmpeg-Kinder (glibc nimmt RLIMIT_STACK als Vorgabe).
CHILD_STACK_BYTES: Final = 8 << 20
PROBE_TIMEOUT: Final = 60
# Fest: RLIMIT_CPU gilt je Prozess, mehr Threads verkürzen also die Wanduhrzeit.
THREADS: Final = "2"
MP3_MAX_CHANNELS: Final = 2
AAC_MAX_CHANNELS: Final = 2
# Reserve unter der Ausgabegrenze für den letzten Block und den MP4-Index.
MAX_OUTPUT_RESERVE: Final = 8 << 20
# Wie die Audiopipeline: 0,8 -> LAME V2.
MP3_MAX_VBR: Final = 9


@dataclass(frozen=True, slots=True)
class VideoStream:
    codec: str
    pix_fmt: str
    width: int
    height: int


@dataclass(frozen=True, slots=True)
class AudioStream:
    codec: str
    channels: int


@dataclass(frozen=True, slots=True)
class SourceInfo:
    duration: float  # Sekunden; 0 = unbekannt (dann greift nur -t)
    video: VideoStream | None
    audio: AudioStream | None


def find_binary(name: str) -> str | None:
    for directory in SEARCH_DIRS:
        candidate = Path(directory) / name
        if candidate.is_file():
            return str(candidate)
    return shutil.which(name)


def demuxer(head: bytes) -> str:
    """ffmpeg-Demuxer aus den ersten Bytes; sonst ``unsupported-type``."""
    if len(head) >= 8 and head[4:8] in MOV_BOXES:
        return "mov"
    if head.startswith(EBML_MAGIC):
        return "matroska"
    raise ProcessingError("unsupported-type")


def _number(value: object) -> float:
    if isinstance(value, int | float) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return 0.0
        return number if number == number and number not in {float("inf"), float("-inf")} else 0.0
    return 0.0


def _integer(value: object) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def parse_probe(report: object) -> SourceInfo:
    """Wertet ``ffprobe -show_format -show_streams -of json`` aus (ohne Vertrauen)."""
    if not isinstance(report, dict):
        raise ProcessingError("decode-failed")
    streams = report.get("streams")
    if not isinstance(streams, list):
        raise ProcessingError("decode-failed")
    video: VideoStream | None = None
    audio: AudioStream | None = None
    durations: list[float] = []
    for stream in streams:
        if not isinstance(stream, dict):
            continue
        kind = stream.get("codec_type")
        codec = stream.get("codec_name")
        if not isinstance(codec, str):
            continue
        disposition = stream.get("disposition")
        cover = isinstance(disposition, dict) and disposition.get("attached_pic") == 1
        if kind == "video" and video is None and not cover:
            pix_fmt = stream.get("pix_fmt")
            video = VideoStream(
                codec=codec,
                pix_fmt=pix_fmt if isinstance(pix_fmt, str) else "",
                width=_integer(stream.get("width")),
                height=_integer(stream.get("height")),
            )
            durations.append(_number(stream.get("duration")))
        elif kind == "audio" and audio is None:
            audio = AudioStream(codec=codec, channels=_integer(stream.get("channels")))
            durations.append(_number(stream.get("duration")))
    container = report.get("format")
    duration = _number(container.get("duration")) if isinstance(container, dict) else 0.0
    if duration <= 0:
        duration = max(durations, default=0.0)
    return SourceInfo(duration=max(duration, 0.0), video=video, audio=audio)


def check_source(info: SourceInfo, options: VideoOptions, limits: Limits) -> None:
    if info.duration > limits.video_max_duration_seconds:
        raise ProcessingError("duration-too-long")
    if options.audio_only:
        if info.audio is None:
            raise ProcessingError("no-audio-stream")
        if info.audio.channels < 1:
            raise ProcessingError("decode-failed")
        return
    if info.video is None:
        raise ProcessingError("unsupported-video")
    if info.video.width < 1 or info.video.height < 1:
        raise ProcessingError("unsupported-video")
    if max(info.video.width, info.video.height) > limits.video_max_edge:
        raise ProcessingError("dimensions-too-large")


def copy_video(info: SourceInfo) -> bool:
    """H.264 in 4:2:0 spielt überall; alles andere wird neu kodiert."""
    return info.video is not None and (info.video.codec, info.video.pix_fmt) == ("h264", "yuv420p")


def copy_audio(info: SourceInfo) -> bool:
    return info.audio is None or info.audio.codec == "aac"


def mp3_level(quality: float) -> int:
    """quality 0..1 -> LAME-VBR -q:a 9..0 (0 = beste Qualität)."""
    return min(MP3_MAX_VBR, max(0, round((1.0 - quality) * MP3_MAX_VBR)))


def size_limit(limits: Limits) -> int:
    """``-fs`` knapp unter der harten Grenze; erreicht = abgeschnitten."""
    limit = limits.video_max_output_bytes
    return max(1, limit - min(limit // 16, MAX_OUTPUT_RESERVE))


def output_args(options: VideoOptions, info: SourceInfo) -> list[str]:
    """Kodierargumente je Zielformat (ohne Ein-/Ausgabepfad)."""
    if options.format == "mp3":
        args = [
            "-map",
            "0:a:0",
            "-vn",
            "-c:a",
            "libmp3lame",
            "-q:a",
            str(mp3_level(options.quality)),
        ]
        if info.audio is not None and info.audio.channels > MP3_MAX_CHANNELS:
            args += ["-ac", str(MP3_MAX_CHANNELS)]
        return [*args, "-f", "mp3"]
    if options.format == "wav":
        return ["-map", "0:a:0", "-vn", "-c:a", "pcm_s16le", "-f", "wav"]
    args = ["-map", "0:v:0", "-map", "0:a:0?"]
    if copy_video(info):
        args += ["-c:v", "copy"]
    else:
        args += [
            # libx264 mit yuv420p verlangt gerade Kantenlängen.
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "23",
            "-pix_fmt",
            "yuv420p",
            "-threads",
            THREADS,
        ]
    if copy_audio(info):
        args += ["-c:a", "copy"]
    else:
        args += ["-c:a", "aac", "-b:a", "160k"]
        if info.audio is not None and info.audio.channels > AAC_MAX_CHANNELS:
            args += ["-ac", str(AAC_MAX_CHANNELS)]
    return [*args, "-movflags", "+faststart", "-f", "mp4"]


def ffmpeg_args(
    ffmpeg: str,
    source: Path,
    target: Path,
    demux: str,
    options: VideoOptions,
    info: SourceInfo,
    limits: Limits,
) -> list[str]:
    return [
        ffmpeg,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostats",
        "-progress",
        "pipe:1",
        "-threads",
        THREADS,
        "-protocol_whitelist",
        "file",
        "-f",
        demux,
        "-i",
        f"file:{source}",
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-t",
        str(limits.video_max_duration_seconds),
        "-fs",
        str(size_limit(limits)),
        *output_args(options, info),
        "-y",
        f"file:{target}",
    ]


def ffprobe_args(ffprobe: str, source: Path, demux: str) -> list[str]:
    return [
        ffprobe,
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-f",
        demux,
        "-show_format",
        "-show_streams",
        "-of",
        "json",
        f"file:{source}",
    ]


def _probe(ffprobe: str, source: Path, demux: str) -> SourceInfo:
    try:
        completed = subprocess.run(  # noqa: S603 - feste Argumente, kein Shell
            ffprobe_args(ffprobe, source, demux),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            env=CHILD_ENV,
            preexec_fn=PREEXEC,
            timeout=PROBE_TIMEOUT,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ProcessingError("decode-failed") from exc
    if completed.returncode != 0 or len(completed.stdout) > MAX_PROBE_OUTPUT:
        raise ProcessingError("decode-failed")
    try:
        report = json.loads(completed.stdout)
    except (ValueError, RecursionError) as exc:
        raise ProcessingError("decode-failed") from exc
    return parse_probe(report)


def parse_progress_line(line: bytes) -> int | None:
    """``out_time_us=…`` aus ``-progress`` in Millisekunden; sonst None."""
    key, _, value = line.strip().partition(b"=")
    if key not in {b"out_time_us", b"out_time_ms"}:  # out_time_ms enthält ebenfalls µs
        return None
    try:
        micros = int(value)
    except ValueError:
        return None
    return max(0, micros // 1000)


def _die_with_parent() -> None:
    """Im Kind vor exec: SIGKILL, sobald der Konverter endet (kein verwaistes ffmpeg).

    Außerdem RLIMIT_STACK auf höchstens 8 MiB: glibc reserviert für jeden
    Thread einen Stack dieser Größe. ffmpeg 7 startet je Stream eigene Threads;
    bei großem Stack-Limit des Hosts (z. B. 256 MiB) erschöpfen sie RLIMIT_AS,
    und ``pthread_create`` scheitert mit EAGAIN.
    """
    import resource  # nur unter Linux vorhanden

    soft, hard = resource.getrlimit(resource.RLIMIT_STACK)
    if soft == resource.RLIM_INFINITY or soft > CHILD_STACK_BYTES:
        resource.setrlimit(resource.RLIMIT_STACK, (CHILD_STACK_BYTES, hard))
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int, *([ctypes.c_ulong] * 4)]
    libc.prctl(PR_SET_PDEATHSIG, int(signal.SIGKILL), 0, 0, 0)


# preexec_fn ist hier sicher: der Konverter ist einthreadig.
PREEXEC: Final = _die_with_parent if sys.platform == "linux" else None


def _propagate_cpu_limit(returncode: int) -> None:
    """ffmpeg am CPU-Limit: gleiches Signal an uns, Go meldet dann ``timeout``."""
    xcpu = getattr(signal, "SIGXCPU", None)
    if xcpu is not None and returncode == -xcpu:
        signal.signal(xcpu, signal.SIG_DFL)
        signal.raise_signal(xcpu)


def _encode(
    args: list[str],
    total_ms: int,
    progress: Callable[[int, int], None] | None,
) -> int:
    """Startet ffmpeg, meldet Fortschritt und liefert den Exit-Code."""
    last = 0
    with subprocess.Popen(  # noqa: S603 - feste Argumente, kein Shell
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=CHILD_ENV,
        preexec_fn=PREEXEC,
    ) as process:
        assert process.stdout is not None  # noqa: S101 - stdout=PIPE
        for line in process.stdout:
            current = parse_progress_line(line)
            if current is None or progress is None:
                continue
            last = min(max(current, last), total_ms)
            progress(last, total_ms)
        # Das Zeitlimit setzen Go (Prozessgruppe) und alarm() der Sandbox.
        return process.wait()


def convert(
    source: Path,
    target: Path,
    options: VideoOptions,
    limits: Limits,
    progress: Callable[[int, int], None] | None = None,
) -> dict[str, Any]:
    """Konvertiert; ``progress(ms_fertig, ms_gesamt)`` laut ffmpeg ``-progress``."""
    if source.stat().st_size > limits.video_max_input_bytes:
        raise ProcessingError("file-too-large")
    ffmpeg, ffprobe = find_binary("ffmpeg"), find_binary("ffprobe")
    if ffmpeg is None or ffprobe is None:
        raise ProcessingError("encode-failed")
    with source.open("rb") as handle:
        demux = demuxer(handle.read(16))
    info = _probe(ffprobe, source, demux)
    check_source(info, options, limits)
    duration = min(info.duration, float(limits.video_max_duration_seconds))
    total_ms = max(1, round((duration or limits.video_max_duration_seconds) * 1000))
    args = ffmpeg_args(ffmpeg, source, target, demux, options, info, limits)
    try:
        returncode = _encode(args, total_ms, progress)
    except OSError as exc:
        raise ProcessingError("encode-failed") from exc
    _propagate_cpu_limit(returncode)
    xfsz = getattr(signal, "SIGXFSZ", None)
    if xfsz is not None and returncode == -xfsz:
        raise ProcessingError("result-too-large")
    if returncode != 0:
        raise ProcessingError("encode-failed")
    size = target.stat().st_size
    if size >= size_limit(limits):
        raise ProcessingError("result-too-large")
    if size == 0:
        raise ProcessingError("encode-failed")
    return {
        "format": options.format,
        "durationSeconds": round(duration, 3),
        "remuxed": options.format == "mp4" and copy_video(info) and copy_audio(info),
    }


# --- Capability-Probe ------------------------------------------------------

PROBE_STEP_TIMEOUT: Final = 20
LAVFI_VIDEO: Final = "testsrc2=size=64x48:rate=10:duration=0.5"
LAVFI_AUDIO: Final = "sine=frequency=440:duration=0.5"


def _run_bytes(args: list[str], data: bytes | None = None) -> bytes | None:
    try:
        completed = subprocess.run(  # noqa: S603 - feste Argumente, kein Shell
            args,
            input=data,
            stdin=None if data is not None else subprocess.DEVNULL,
            capture_output=True,
            env=CHILD_ENV,
            preexec_fn=PREEXEC,
            timeout=PROBE_STEP_TIMEOUT,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0 or len(completed.stdout) > MAX_PROBE_OUTPUT:
        return None
    return completed.stdout


def _codecs(ffprobe: str, data: bytes, demux: str) -> list[str]:
    output = _run_bytes(
        [ffprobe, "-v", "error", "-f", demux, "-show_streams", "-of", "json", "pipe:0"], data
    )
    if output is None:
        return []
    try:
        report = json.loads(output)
    except ValueError:
        return []
    streams = report.get("streams") if isinstance(report, dict) else None
    if not isinstance(streams, list):
        return []
    return [str(s.get("codec_name")) for s in streams if isinstance(s, dict)]


def probe_available() -> bool:
    """Echte Rundreise: Testvideo -> MP4 (H.264/AAC) und -> MP3, dann ffprobe."""
    ffmpeg, ffprobe = find_binary("ffmpeg"), find_binary("ffprobe")
    if ffmpeg is None or ffprobe is None:
        return False
    base = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1"]
    mp4 = _run_bytes(
        [
            *base,
            *("-f", "lavfi", "-i", LAVFI_VIDEO, "-f", "lavfi", "-i", LAVFI_AUDIO),
            *("-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "veryfast"),
            *("-pix_fmt", "yuv420p", "-threads", "1", "-c:a", "aac", "-b:a", "64k"),
            *("-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"),
        ]
    )
    if not mp4 or _codecs(ffprobe, mp4, "mov") != ["h264", "aac"]:
        return False
    mp3 = _run_bytes(
        [
            *base,
            *("-f", "lavfi", "-i", LAVFI_AUDIO),
            *("-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3", "pipe:1"),
        ]
    )
    return bool(mp3) and _codecs(ffprobe, mp3 or b"", "mp3") == ["mp3"]
