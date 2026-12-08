"""Video-Pipeline: Optionen, Argumentlisten und echte Rundreisen mit ffmpeg.

Die reinen Funktionen (Optionen, ffprobe-Auswertung, Argumente) laufen
überall. Rundreisen brauchen ffmpeg/ffprobe; fehlen sie (z. B. unter
Windows ohne ffmpeg), werden diese Tests mit Grund übersprungen.
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from converter.errors import ProcessingError, ProtocolError
from converter.limits import Limits, parse_limits
from converter.options import VideoOptions, parse_options
from converter.processing.video import pipeline
from converter.processing.video.pipeline import (
    AudioStream,
    SourceInfo,
    VideoStream,
    check_source,
    convert,
    demuxer,
    ffmpeg_args,
    mp3_level,
    output_args,
    parse_probe,
    parse_progress_line,
)
from tests.helpers import DEFAULT_LIMITS, encode, new_id, request, run_cli, target_file

FFMPEG = pipeline.find_binary("ffmpeg")
FFPROBE = pipeline.find_binary("ffprobe")
needs_ffmpeg = pytest.mark.skipif(
    FFMPEG is None or FFPROBE is None, reason="ffmpeg/ffprobe nicht installiert"
)

H264_AAC = SourceInfo(
    duration=2.0,
    video=VideoStream("h264", "yuv420p", 1920, 1080),
    audio=AudioStream("aac", 2),
)
HEVC_PCM = SourceInfo(
    duration=2.0,
    video=VideoStream("hevc", "yuv420p10le", 3840, 2160),
    audio=AudioStream("pcm_s16le", 6),
)
SILENT = SourceInfo(duration=2.0, video=VideoStream("h264", "yuv420p", 640, 360), audio=None)


def options(**updates: Any) -> VideoOptions:
    parsed = parse_options({"tool": "video-convert", "format": "mp4", **updates})
    assert isinstance(parsed, VideoOptions)
    return parsed


# --- Optionen und Grenzen ----------------------------------------------------


def test_options_defaults_and_formats() -> None:
    assert options() == VideoOptions(format="mp4", quality=0.8)
    assert options(format="mp3", quality=0.2).quality == 0.2
    assert options(format="wav").audio_only
    assert not options().audio_only


@pytest.mark.parametrize(
    "raw",
    [
        {"tool": "video-convert"},
        {"tool": "video-convert", "format": "avi"},
        {"tool": "video-convert", "format": "mp4", "quality": 2},
        {"tool": "video-convert", "format": "mp4", "quality": True},
        {"tool": "video-convert", "format": "mp4", "resize": "720p"},
        {"tool": "video-convert", "format": "mp4", "args": "-f lavfi"},
    ],
)
def test_invalid_options(raw: dict[str, Any]) -> None:
    with pytest.raises(ProtocolError):
        parse_options(raw)


def test_video_limits_are_optional_in_protocol() -> None:
    assert parse_limits(dict(DEFAULT_LIMITS)).video_max_edge == 4096
    custom = parse_limits({**DEFAULT_LIMITS, "videoMaxEdge": 1280})
    assert custom.video_max_edge == 1280


def test_mp3_quality_mapping() -> None:
    assert [mp3_level(q) for q in (1.0, 0.8, 0.5, 0.0)] == [0, 2, 4, 9]


# --- ffprobe-Auswertung ---------------------------------------------------------


def test_parse_probe_picks_first_real_streams() -> None:
    report = {
        "streams": [
            {"codec_type": "video", "codec_name": "mjpeg", "disposition": {"attached_pic": 1}},
            {
                "codec_type": "video",
                "codec_name": "h264",
                "pix_fmt": "yuv420p",
                "width": 1280,
                "height": 720,
            },
            {"codec_type": "audio", "codec_name": "aac", "channels": 2},
            {"codec_type": "audio", "codec_name": "mp3", "channels": 1},
        ],
        "format": {"duration": "12.5"},
    }
    assert parse_probe(report) == SourceInfo(
        12.5, VideoStream("h264", "yuv420p", 1280, 720), AudioStream("aac", 2)
    )


def test_parse_probe_falls_back_to_stream_duration_and_ignores_garbage() -> None:
    report = {
        "streams": [
            "junk",
            {"codec_type": "audio", "codec_name": "opus", "channels": 2, "duration": "3.0"},
            {"codec_type": "video", "codec_name": 5},
        ],
        "format": {"duration": "nan"},
    }
    info = parse_probe(report)
    assert info == SourceInfo(3.0, None, AudioStream("opus", 2))


@pytest.mark.parametrize("report", [None, [], {"streams": "x"}, {}])
def test_parse_probe_rejects_broken_reports(report: object) -> None:
    with pytest.raises(ProcessingError) as error:
        parse_probe(report)
    assert error.value.code == "decode-failed"


def test_demuxer_from_magic_bytes() -> None:
    assert demuxer(b"\x00\x00\x00\x20ftypisom") == "mov"
    assert demuxer(b"\x00\x00\x00\x14ftypqt  ") == "mov"
    assert demuxer(b"\x1a\x45\xdf\xa3\x01\x00\x00\x00") == "matroska"
    for head in (b"#EXTM3U\n#EXT-X", b"ffconcat version 1.0", b"RIFF....AVI ", b""):
        with pytest.raises(ProcessingError) as error:
            demuxer(head)
        assert error.value.code == "unsupported-type"


# --- Quellprüfung ----------------------------------------------------------------


@pytest.mark.parametrize(
    ("info", "fmt", "code"),
    [
        (SILENT, "mp3", "no-audio-stream"),
        (SILENT, "wav", "no-audio-stream"),
        (SourceInfo(1.0, None, AudioStream("aac", 2)), "mp4", "unsupported-video"),
        (HEVC_PCM, "mp4", None),
        (replace(H264_AAC, duration=1801.0), "mp3", "duration-too-long"),
        (
            replace(H264_AAC, video=VideoStream("h264", "yuv420p", 4097, 2160)),
            "mp4",
            "dimensions-too-large",
        ),
        # Für reinen Ton wird das Bild nicht dekodiert: große Videos sind dann erlaubt.
        (replace(H264_AAC, video=VideoStream("h264", "yuv420p", 7680, 4320)), "mp3", None),
        (replace(H264_AAC, video=VideoStream("h264", "yuv420p", 0, 0)), "mp4", "unsupported-video"),
    ],
)
def test_check_source(info: SourceInfo, fmt: str, code: str | None, limits: Limits) -> None:
    if code is None:
        check_source(info, options(format=fmt), limits)
        return
    with pytest.raises(ProcessingError) as error:
        check_source(info, options(format=fmt), limits)
    assert error.value.code == code


# --- Argumente -----------------------------------------------------------------------


def test_mp4_remux_when_streams_already_fit() -> None:
    args = output_args(options(), H264_AAC)
    assert args == [
        *("-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", "-c:a", "copy"),
        *("-movflags", "+faststart", "-f", "mp4"),
    ]
    assert output_args(options(), SILENT)[5:8] == ["copy", "-c:a", "copy"]


def test_mp4_reencode_otherwise() -> None:
    args = output_args(options(), HEVC_PCM)
    assert args[args.index("-c:v") + 1] == "libx264"
    assert args[args.index("-pix_fmt") + 1] == "yuv420p"
    assert args[args.index("-c:a") + 1] == "aac"
    assert args[args.index("-ac") + 1] == "2"
    assert args[-4:] == ["-movflags", "+faststart", "-f", "mp4"]
    # Nur die Tonspur neu kodieren, wenn das Bild schon passt.
    mixed = output_args(options(), replace(H264_AAC, audio=AudioStream("mp3", 2)))
    assert mixed[mixed.index("-c:v") + 1] == "copy"
    assert mixed[mixed.index("-c:a") + 1] == "aac"


def test_audio_targets() -> None:
    mp3 = output_args(options(format="mp3", quality=0.8), HEVC_PCM)
    assert mp3 == [
        *("-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-q:a", "2"),
        *("-ac", "2", "-f", "mp3"),
    ]
    wav = output_args(options(format="wav"), H264_AAC)
    assert wav == ["-map", "0:a:0", "-vn", "-c:a", "pcm_s16le", "-f", "wav"]


def test_ffmpeg_args_are_locked_down(limits: Limits) -> None:
    source, target = Path("/data/in/-evil name"), Path("/data/out/x")
    args = ffmpeg_args("/usr/bin/ffmpeg", source, target, "mov", options(), H264_AAC, limits)
    assert args[:2] == ["/usr/bin/ffmpeg", "-nostdin"]
    i = args.index("-i")
    assert args[i - 4 : i] == ["-protocol_whitelist", "file", "-f", "mov"]
    # Pfade nur mit file:-Präfix, damit kein Protokoll/keine Option interpretiert wird.
    assert args[i + 1] == f"file:{source}"
    assert args[-1] == f"file:{target}"
    assert args[args.index("-t") + 1] == "1800"
    assert int(args[args.index("-fs") + 1]) < limits.video_max_output_bytes
    assert args[args.index("-map_metadata") + 1] == "-1"


def test_progress_lines() -> None:
    assert parse_progress_line(b"out_time_us=1500000\n") == 1500
    assert parse_progress_line(b"out_time_ms=2000000\n") == 2000
    assert parse_progress_line(b"out_time_us=N/A\n") is None
    assert parse_progress_line(b"progress=continue\n") is None


def test_missing_ffmpeg_is_encode_failed(
    tmp_path: Path, limits: Limits, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "input"
    source.write_bytes(b"\x00\x00\x00\x20ftypisom" + b"\x00" * 64)
    monkeypatch.setattr(pipeline, "find_binary", lambda name: None)
    with pytest.raises(ProcessingError) as error:
        convert(source, target_file(tmp_path / "out"), options(), limits)
    assert error.value.code == "encode-failed"


def test_input_size_limit(tmp_path: Path, limits: Limits) -> None:
    source = tmp_path / "input"
    source.write_bytes(b"\x00" * 2048)
    with pytest.raises(ProcessingError) as error:
        convert(
            source,
            target_file(tmp_path / "out"),
            options(),
            replace(limits, video_max_input_bytes=1024),
        )
    assert error.value.code == "file-too-large"


# --- Echte Rundreisen (nur mit ffmpeg) -------------------------------------------


def make_video(path: Path, *codec_args: str, audio: bool = True, size: str = "64x48") -> Path:
    assert FFMPEG is not None
    inputs = ["-f", "lavfi", "-i", f"testsrc2=size={size}:rate=10:duration=1"]
    maps = ["-map", "0:v"]
    if audio:
        inputs += ["-f", "lavfi", "-i", "sine=frequency=440:duration=1"]
        maps += ["-map", "1:a"]
    subprocess.run(
        [FFMPEG, "-nostdin", "-loglevel", "error", *inputs, *maps, *codec_args, "-y", str(path)],
        check=True,
        timeout=60,
    )
    return path


def streams(path: Path) -> list[dict[str, Any]]:
    assert FFPROBE is not None
    completed = subprocess.run(
        [FFPROBE, "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
        check=True,
        capture_output=True,
        timeout=60,
    )
    result: list[dict[str, Any]] = json.loads(completed.stdout)["streams"]
    return result


def run(
    tmp_path: Path, source: Path, limits: Limits, **updates: Any
) -> tuple[dict[str, Any], Path]:
    target = target_file(tmp_path / "result")
    seen: list[tuple[int, int]] = []
    details = convert(source, target, options(**updates), limits, lambda c, t: seen.append((c, t)))
    assert all(current <= total for current, total in seen)
    return details, target


H264 = ("-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac")
# Verlustfreie Codecs mit ungeraden Kanten: erzwingen Neukodierung und Begradigung.
OTHER = {"mov": ("-c:v", "png", "-c:a", "pcm_s16le"), "mkv": ("-c:v", "ffv1", "-c:a", "flac")}


@needs_ffmpeg
def test_mov_h264_is_remuxed_to_mp4(tmp_path: Path, limits: Limits) -> None:
    source = make_video(tmp_path / "in.mov", *H264)
    details, target = run(tmp_path, source, limits)
    assert details["format"] == "mp4" and details["remuxed"] is True
    assert 0.9 <= details["durationSeconds"] <= 1.1
    assert [s["codec_name"] for s in streams(target)] == ["h264", "aac"]
    # faststart: moov vor mdat.
    data = target.read_bytes()
    assert data.index(b"moov") < data.index(b"mdat")


@needs_ffmpeg
@pytest.mark.parametrize("suffix", ["mov", "mkv"])
def test_other_codecs_are_reencoded(tmp_path: Path, limits: Limits, suffix: str) -> None:
    source = make_video(tmp_path / f"in.{suffix}", *OTHER[suffix], size="65x49")
    details, target = run(tmp_path, source, limits)
    assert details["remuxed"] is False
    found = streams(target)
    assert [s["codec_name"] for s in found] == ["h264", "aac"]
    assert (found[0]["width"], found[0]["height"]) == (64, 48)
    assert found[0]["pix_fmt"] == "yuv420p"


@needs_ffmpeg
@pytest.mark.parametrize(("fmt", "codec"), [("mp3", "mp3"), ("wav", "pcm_s16le")])
def test_audio_extraction(tmp_path: Path, limits: Limits, fmt: str, codec: str) -> None:
    source = make_video(tmp_path / "in.mp4", *H264)
    details, target = run(tmp_path, source, limits, format=fmt)
    assert details == {
        "format": fmt,
        "durationSeconds": details["durationSeconds"],
        "remuxed": False,
    }
    assert [s["codec_name"] for s in streams(target)] == [codec]


@needs_ffmpeg
def test_video_without_audio(tmp_path: Path, limits: Limits) -> None:
    source = make_video(tmp_path / "in.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p", audio=False)
    with pytest.raises(ProcessingError) as error:
        run(tmp_path, source, limits, format="mp3")
    assert error.value.code == "no-audio-stream"
    (tmp_path / "result").unlink()
    details, target = run(tmp_path, source, limits)
    assert details["remuxed"] is True
    assert [s["codec_name"] for s in streams(target)] == ["h264"]


@needs_ffmpeg
def test_limits_are_enforced(tmp_path: Path, limits: Limits) -> None:
    source = make_video(tmp_path / "in.mp4", *H264, size="320x240")
    with pytest.raises(ProcessingError) as error:
        convert(
            source,
            target_file(tmp_path / "a"),
            options(),
            replace(limits, video_max_edge=200),
        )
    assert error.value.code == "dimensions-too-large"
    with pytest.raises(ProcessingError) as error:
        convert(
            source,
            target_file(tmp_path / "b"),
            options(format="wav"),
            replace(limits, video_max_output_bytes=4096),
        )
    assert error.value.code == "result-too-large"


@needs_ffmpeg
def test_broken_input_is_decode_failed(tmp_path: Path, limits: Limits) -> None:
    source = tmp_path / "broken.mp4"
    source.write_bytes(b"\x00\x00\x00\x20ftypisom" + b"\xff" * 512)
    with pytest.raises(ProcessingError) as error:
        convert(source, target_file(tmp_path / "out"), options(), limits)
    assert error.value.code == "decode-failed"


@needs_ffmpeg
def test_cli_video_job_completes(tmp_path: Path) -> None:
    source = make_video(tmp_path / "in.mov", *H264)
    result_id = new_id()
    target = target_file(tmp_path / "out")
    body = request(
        source,
        {"tool": "video-convert", "format": "mp3"},
        [(result_id, None, target)],
        memory=2 << 30,
    )
    result = run_cli(["run"], encode(body))
    assert result.returncode == 0, result.stderr
    events = result.events
    assert events[0] == {"kind": "progress", "phase": "encode"}
    assert events[-1]["kind"] == "result" and events[-1]["id"] == result_id
    assert events[-1]["details"]["format"] == "mp3"
    assert target.stat().st_size > 0


@pytest.mark.skipif(pipeline.PREEXEC is None, reason="preexec nur unter Linux")
def test_child_stack_limit_is_capped_for_ffmpeg_threads() -> None:
    """Großes RLIMIT_STACK des Hosts darf ffmpeg-Threads nicht am RLIMIT_AS scheitern lassen."""
    import resource
    import sys

    SHOW_STACK = "import resource; print(resource.getrlimit(resource.RLIMIT_STACK)[0])"
    soft, hard = resource.getrlimit(resource.RLIMIT_STACK)
    big = 256 << 20 if hard == resource.RLIM_INFINITY else min(hard, 256 << 20)
    if big <= pipeline.CHILD_STACK_BYTES:
        pytest.skip("hartes Stack-Limit zu klein für den Test")
    resource.setrlimit(resource.RLIMIT_STACK, (big, hard))
    try:
        child = subprocess.run(
            [sys.executable, "-c", SHOW_STACK],
            capture_output=True,
            check=True,
            preexec_fn=pipeline.PREEXEC,
        )
    finally:
        resource.setrlimit(resource.RLIMIT_STACK, (soft, hard))
    assert int(child.stdout) == pipeline.CHILD_STACK_BYTES
