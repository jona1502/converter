"""TEMP: which sandbox limit breaks ffmpeg in CI? Remove after diagnosis."""

import resource
import subprocess
import sys

from converter import sandbox
from converter.processing.video import pipeline as p

mode = sys.argv[1]
if mode == "full":
    sandbox.isolate(1 << 30, 60, 1 << 20)
elif mode == "as":
    resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
elif mode == "fsize":
    resource.setrlimit(resource.RLIMIT_FSIZE, (1 << 20, 1 << 20))
elif mode == "nofile":
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
elif mode == "seccomp":
    sandbox.deny_network()

args = [
    "/usr/bin/ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-threads", "1",
    "-f", "lavfi", "-i", p.LAVFI_VIDEO, "-f", "lavfi", "-i", p.LAVFI_AUDIO,
    "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "veryfast",
    "-pix_fmt", "yuv420p", "-threads", "1", "-c:a", "aac", "-b:a", "64k",
    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
]
r = subprocess.run(args, capture_output=True, stdin=subprocess.DEVNULL, env=p.CHILD_ENV, check=False)
print(f"{mode}: rc={r.returncode} out={len(r.stdout)} err={r.stderr[-600:]!r}")
print(f"{mode}: probe_available={p.probe_available()}")
