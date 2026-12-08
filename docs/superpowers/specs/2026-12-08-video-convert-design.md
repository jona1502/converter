# Video konvertieren – Design

**Stand:** 08.12.2026. **Branch:** `feature/video-convert` (von `main` `0fde260`).

## Ziel

Neues Werkzeug „Video konvertieren“ (`video-convert`) unter `/video/konvertieren`, neue Katalogkategorie `video` („Video“), Aktion `convert`. Es deckt zwei häufige Wünsche ab:

- **MP4 → MP3:** Tonspur aus einem Video ziehen.
- **MOV → MP4:** Videos überall abspielbar machen (H.264 + AAC, `faststart`).

Ablauf wie bei Audio: Dateien wählen, Zielformat wählen, ausdrücklich starten, Serververarbeitung im isolierten Python-Prozess, befristeter Download. Batch: ein Auftrag je Datei.

## Umfang v1

- Eingabe: **MP4, MOV, M4V, WebM, MKV** (Erkennung per Magic Bytes in Go und erneut im Konverter).
- Ausgabe:
  - `mp4`: H.264 (`libx264`, `yuv420p`) + AAC, `-movflags +faststart`. Sind die Quellspuren bereits H.264 (`yuv420p`) und AAC (oder es gibt keine Tonspur), wird **ohne Neukodierung umverpackt** (`-c copy`).
  - `mp3`: nur Ton, `libmp3lame` VBR; `quality` 0–1 wie beim Audiowerkzeug (0,8 Standard), abgebildet auf `-q:a 0…9`.
  - `wav`: nur Ton, PCM 16 Bit.
- Optionen: `{tool: "video-convert", format: "mp4" | "mp3" | "wav", quality?: 0..1}`. `quality` wirkt nur bei MP3 (wie Audio: bei anderen Formaten zulässig, aber wirkungslos).
- Ergebnis-`details`: `format`, `durationSeconds`, `remuxed` (true nur bei MP4 ohne Neukodierung).
- Fehler:
  - Video ohne Tonspur und Ziel MP3/WAV: neuer Code `no-audio-stream` („Das Video enthält keine Tonspur.“).
  - Datei ohne Videospur bei Ziel MP4 oder nicht unterstützte Codecs: neuer Code `unsupported-video`.
  - Wiederverwendet: `file-too-large`, `duration-too-long`, `dimensions-too-large`, `result-too-large`, `decode-failed`, `encode-failed`, `unsupported-type`.

## Nicht-Ziele

- Kein Schneiden/Trimmen, kein Skalieren/Auflösung wählen, keine Bitratenwahl für Video, kein GIF, keine Untertitel, keine Kapitel.
- Keine Downloads von YouTube oder anderen URLs; nur hochgeladene Dateien.
- Keine Metadatenübernahme (`-map_metadata -1`, `-map_chapters -1`): GPS-Orte aus Handyvideos gehen bewusst verloren.
- Kein PyAV; ffmpeg/ffprobe als Binärdateien per `subprocess`.

## Grenzen (konfigurierbar in `server/internal/config/config.go`)

| Grenze | Wert | Begründung |
| --- | --- | --- |
| `VIDEO_MAX_INPUT_BYTES` | 104.857.600 (100 MiB) | kurze Handyvideos; passt zu Audio und Cloudflare Free |
| `VIDEO_MAX_DURATION_SECONDS` | 1800 (30 min) | wie Audio |
| `VIDEO_MAX_EDGE` | 4096 px | „bis 4K“; größere Videos werden abgelehnt (`dimensions-too-large`), nicht verkleinert |
| `VIDEO_MAX_OUTPUT_BYTES` | 1.073.741.824 (1 GiB) | 30 min WAV Stereo 48 kHz ≈ 330 MB; MP4-Neukodierung CRF 23 bleibt meist unter der Eingabe |
| `VIDEO_TIMEOUT_SECONDS` | 600 | Neukodierung mit 2 Threads |
| `VIDEO_MEMORY_BYTES` | 2.147.483.648 (2 GiB) | RLIMIT_AS je Prozess; libx264 reserviert bei 4K mehr Adressraum als die 1 GiB der Parser |

Video bleibt bei 100 MiB wie Audio, damit `nginx` (`infra/nginx.conf`, 101 MiB) und `MaxUploadInputBytes` unverändert bleiben und Uploads unter der 100-MB-Grenze von Cloudflare Free liegen.

## Sandbox und ffmpeg

Der Python-Prozess isoliert sich wie bisher (`sandbox.isolate`) und startet danach ffmpeg/ffprobe als Kindprozesse. Kinder erben RLIMIT_AS/CPU/FSIZE/NOFILE, `no_new_privs` und den seccomp-Filter (keine Sockets). Go startet den Konverter in einer eigenen Prozessgruppe und beendet bei Zeitüberschreitung die ganze Gruppe, also auch ffmpeg. ffprobe hat ein eigenes Zeitlimit von 60 s; ffmpeg endet spätestens durch `alarm()` des Konverters (Go beendet dann die Gruppe) oder RLIMIT_CPU (SIGXCPU wird an den Konverter weitergereicht, Go meldet `timeout`).

- `RLIMIT_CPU` gilt je Prozess; mit 2 Threads hat ffmpeg also effektiv etwa die halbe Wanduhrzeit an CPU. Deshalb `-threads 2` fest und Timeout 600 s.
- Binärpfade fest (`/usr/bin/ffmpeg`, `/usr/bin/ffprobe`, sonst `PATH`), leere Umgebung (`LC_ALL=C`), `stdin=DEVNULL`.
- Feste Argumente; einzige variablen Werte sind die von Go erzeugten absoluten Pfade (mit `file:`-Präfix) sowie die validierten Optionen (Format aus fester Liste, `-q:a` als Ganzzahl 0–9) und Grenzen (Zahlen).
- Gemeinsam: `-nostdin -hide_banner -loglevel error -protocol_whitelist file -f <demuxer>`. Der Demuxer wird aus den Magic Bytes bestimmt (`mov` oder `matroska`) und erzwungen, damit z. B. HLS-/concat-Playlists, die weitere Dateien lesen könnten, nie geöffnet werden.
- Prüfung: `ffprobe -v error -protocol_whitelist file -f <demuxer> -show_format -show_streams -of json file:<quelle>` (Ausgabe auf 1 MiB begrenzt). Geprüft werden Dauer, Abmessungen, vorhandene Spuren und Codecs.
- MP4 umverpacken: `-map 0:v:0 -map 0:a:0? -c copy -sn -dn -map_metadata -1 -map_chapters -1 -movflags +faststart -f mp4`.
- MP4 neu kodieren: `-map 0:v:0 -map 0:a:0? -vf scale=trunc(iw/2)*2:trunc(ih/2)*2 -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -c:a aac -b:a 160k -ac 2 …`.
- MP3: `-map 0:a:0 -vn -c:a libmp3lame -q:a <0..9>`; WAV: `-map 0:a:0 -vn -c:a pcm_s16le`.
- Immer `-t <VIDEO_MAX_DURATION_SECONDS>` (lügende Header), `-fs <Grenze minus Reserve>` und `-progress pipe:1 -nostats` (Fortschritt in Millisekunden an Go).
- Fortschrittsereignis wie bei Audio: `{"phase":"encode","progress":{"step":"encode","current":ms,"total":ms}}`.

**Capability-Probe:** meldet `video.available = true` nur, wenn ffmpeg/ffprobe gefunden werden **und** eine echte Rundreise klappt (kleines Testvideo aus `lavfi` nach MP4 mit H.264/AAC und nach MP3 kodieren, anschließend per ffprobe aus einer Pipe lesen). Sonst `false`; die API entfernt dann `video-convert` aus `tools`, und Uploads antworten mit 503.

## Betroffene Teile

1. Vertrag: `api/openapi.json` (Tool, `VideoOptions`, `VideoCapabilities`, `VideoDetails`, Fehlercodes), `docs/backend/api-contract.md`, `npm run api:types`.
2. DB: Migration `0011_video_convert.sql` erweitert `ck_jobs_tool` um `video-convert` und `ck_jobs_input_format` um `mp4, mov, m4v, webm, mkv`.
3. Go: `apitypes`, Optionsvalidierung, Formaterkennung (`jobs/video_signatures.go`), Download-Namen/MIME, Limits/Timeout/Speicher im Adapter, Details-Validierung im Runner, Capabilities, Contract-Registry.
4. Python: `options.py`, `limits.py`, `protocol.py`, `execute.py`, `probe.py`, neu `processing/video/pipeline.py`.
5. Images: `converter/Dockerfile` und `server/Dockerfile` installieren `ffmpeg` aus Debian (trixie, enthält libx264, libmp3lame, AAC).
6. Frontend: Katalog `video`, Seite, `VideoConverter.tsx`, `useVideoBatch.ts`, `src/lib/video.ts`, QuickStart-Erkennung, Tests.

## Tests

- Python: Optionen und Argumentlisten ohne ffmpeg (reine Funktionen); Rundreisen mit echten Mini-Videos aus `lavfi` nur, wenn ffmpeg vorhanden ist, sonst Skip mit Grund.
- Go: Signaturen, Optionen, Details, Migration (isolierter Stack), Contract.
- Frontend: vitest für Formate/Erkennung, Playwright mit API-Doubles.
