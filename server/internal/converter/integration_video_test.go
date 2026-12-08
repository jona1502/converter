package converter

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"testing"
	"time"
)

// writeTestVideo erzeugt mit dem ffmpeg des Worker-Images ein kurzes Testvideo.
func writeTestVideo(t *testing.T, path string, args ...string) {
	t.Helper()
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skip("ffmpeg fehlt im Testimage")
	}
	base := []string{"-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=64x48:rate=10:duration=1"}
	cmd := exec.Command(ffmpeg, append(append(base, args...), "-y", path)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("ffmpeg: %v %s", err, out)
	}
}

func TestRealPythonVideoPipeline(t *testing.T) {
	r := realRunner(t)
	report, err := r.Probe(context.Background())
	if err != nil || !report.Video.Available {
		t.Fatalf("probe=%+v err=%v", report, err)
	}
	sine := []string{"-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-map", "0:v", "-map", "1:a"}
	h264 := append(append([]string{}, sine...), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-f", "mov")
	mpeg4 := append(append([]string{}, sine...), "-c:v", "mpeg4", "-c:a", "libmp3lame", "-f", "matroska")
	silent := []string{"-c:v", "libx264", "-pix_fmt", "yuv420p", "-f", "mp4"}
	for _, tc := range []struct {
		name, format, code string
		input              []string
		remuxed            bool
		magic              []byte
	}{
		{"mov zu mp4 umverpackt", "mp4", "", h264, true, []byte("ftyp")},
		{"mkv zu mp4 neu kodiert", "mp4", "", mpeg4, false, []byte("ftyp")},
		{"mov zu mp3", "mp3", "", h264, false, nil},
		{"wav aus mkv", "wav", "", mpeg4, false, []byte("RIFF")},
		{"ohne Ton zu mp3", "mp3", "no-audio-stream", silent, false, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := requestFor(t)
			req.Options = json.RawMessage(`{"format":"` + tc.format + `","quality":0.8,"tool":"video-convert"}`)
			req.Timeout = 120 * time.Second
			req.MemoryBytes = 2 << 30
			req.OutputLimit = req.Limits.VideoMaxOutputBytes
			writeTestVideo(t, req.Source, tc.input...)
			var code string
			var details json.RawMessage
			progress := 0
			out, err := r.Run(context.Background(), req, func(e Event) error {
				switch e.Kind {
				case KindResult:
					details = e.Details
				case KindError:
					code = e.Code
				case KindProgress:
					if e.Progress != nil {
						progress++
					}
				}
				return nil
			})
			if err != nil || out.ErrorCode != "" || code != tc.code {
				t.Fatalf("out=%+v code=%q err=%v", out, code, err)
			}
			data, err := os.ReadFile(req.Results[0].Path)
			if err != nil {
				t.Fatal(err)
			}
			if tc.code != "" {
				if len(data) != 0 {
					t.Fatalf("fehlgeschlagene Ausgabe hat %d Bytes", len(data))
				}
				return
			}
			var d struct {
				Format          string  `json:"format"`
				DurationSeconds float64 `json:"durationSeconds"`
				Remuxed         bool    `json:"remuxed"`
			}
			if err := json.Unmarshal(details, &d); err != nil || d.Format != tc.format || d.Remuxed != tc.remuxed ||
				d.DurationSeconds < 0.9 || d.DurationSeconds > 1.1 || progress == 0 || len(data) == 0 {
				t.Fatalf("details=%s progress=%d size=%d", details, progress, len(data))
			}
			if tc.magic != nil && !bytes.Contains(data[:min(len(data), 16)], tc.magic) {
				t.Fatalf("Kopf: %q", data[:min(len(data), 16)])
			}
		})
	}
}
