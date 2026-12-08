package converter

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"miconverter/server/internal/jobs"
)

const videoOptions = `{"format":"mp4","quality":0.8,"tool":"video-convert"}`

func TestValidateVideoDetails(t *testing.T) {
	limits := DefaultLimits()
	for _, ok := range []string{
		`{"format":"mp4","durationSeconds":12.5,"remuxed":true}`,
		`{"format":"mp3","durationSeconds":0,"remuxed":false}`,
		`{"format":"wav","durationSeconds":1800,"remuxed":false}`,
	} {
		got, err := ValidateVideoDetails([]byte(ok), limits)
		if err != nil || string(got) != ok {
			t.Fatalf("%s: %s %v", ok, got, err)
		}
	}
	for name, raw := range map[string]string{
		"unbekanntes Format":  `{"format":"gif","durationSeconds":1,"remuxed":false}`,
		"zu lang":             `{"format":"mp4","durationSeconds":1800.5,"remuxed":false}`,
		"negativ":             `{"format":"mp4","durationSeconds":-1,"remuxed":false}`,
		"remuxed bei mp3":     `{"format":"mp3","durationSeconds":1,"remuxed":true}`,
		"remuxed fehlt":       `{"format":"mp4","durationSeconds":1}`,
		"Zusatzfeld":          `{"format":"mp4","durationSeconds":1,"remuxed":false,"path":"/etc/passwd"}`,
		"doppelter Schlüssel": `{"format":"mp4","format":"mp3","durationSeconds":1,"remuxed":false}`,
		"Audiodetails":        `{"format":"mp3","durationSeconds":1,"sampleRate":44100,"channels":2,"qualityApplied":true}`,
	} {
		if _, err := ValidateVideoDetails([]byte(raw), limits); err == nil {
			t.Errorf("%s akzeptiert", name)
		}
	}
	limits.VideoMaxDurationSeconds = 60
	if _, err := ValidateVideoDetails([]byte(`{"format":"mp4","durationSeconds":61,"remuxed":false}`), limits); err == nil {
		t.Error("konfigurierte Höchstdauer wird nicht beachtet")
	}
}

func TestAdapterBuildsVideoRequest(t *testing.T) {
	cfg := pdfImageConfig(t, map[string]string{"CONVERTER_VIDEO_TIMEOUT_SECONDS": "500", "CONVERTER_VIDEO_MAX_EDGE": "1920",
		"CONVERTER_VIDEO_MEMORY_BYTES": "3221225472", "CONVERTER_VIDEO_MAX_OUTPUT_BYTES": "700000000"})
	task := jobs.Task{Tool: "video-convert", InputPath: "/data/input", Options: json.RawMessage(videoOptions),
		Results: []jobs.TaskResult{{ID: [16]byte{1}, Path: "/data/result"}}}
	req, err := NewProcessor(nil, cfg).request(task)
	if err != nil {
		t.Fatal(err)
	}
	if !req.isVideo() || req.isPDF() || req.isAudio() || req.isPDFImage() {
		t.Fatalf("Werkzeugerkennung: %+v", req)
	}
	if req.Timeout != 500*time.Second || req.MemoryBytes != 3<<30 || req.OutputLimit != 700_000_000 {
		t.Fatalf("Grenzen: timeout=%v memory=%d output=%d", req.Timeout, req.MemoryBytes, req.OutputLimit)
	}
	if req.Limits.VideoMaxEdge != 1920 || req.Limits.VideoMaxInputBytes != 104_857_600 || req.Limits.VideoMaxDurationSeconds != 1800 {
		t.Fatalf("Videogrenzen: %+v", req.Limits)
	}
	// Andere Werkzeuge behalten die Parsergrenzen.
	task.Tool, task.Options = "audio-convert", json.RawMessage(`{"channels":"original","format":"mp3","quality":0.8,"tool":"audio-convert"}`)
	req, err = NewProcessor(nil, cfg).request(task)
	if err != nil || req.MemoryBytes != 1<<30 {
		t.Fatalf("Audio: %+v %v", req, err)
	}
}

func TestRequestRejectsZeroVideoLimits(t *testing.T) {
	limits := DefaultLimits()
	if !limits.valid() {
		t.Fatal("Standardgrenzen ungültig")
	}
	limits.VideoMaxEdge = 0
	if limits.valid() {
		t.Fatal("Videogrenze 0 akzeptiert")
	}
}

// TestVideoHelper läuft als Kindprozess und spielt den Konverter nach.
func TestVideoHelper(t *testing.T) {
	mode := os.Getenv("CONVERTER_VIDEO_HELPER")
	if mode == "" {
		return
	}
	data, _ := io.ReadAll(os.Stdin)
	var req wireRequest
	_ = json.Unmarshal(data, &req)
	id, path := req.Results[0].ID, req.Results[0].Path
	size := 20
	if mode == "large" {
		size = 4096
	}
	_ = os.WriteFile(path, make([]byte, size), 0o600)
	fmt.Println(`{"kind":"progress","phase":"encode"}`)
	switch mode {
	case "progress", "bad-progress":
		fmt.Println(`{"kind":"progress","phase":"encode","progress":{"step":"encode","current":1000,"total":2000}}`)
		if mode == "bad-progress" {
			fmt.Println(`{"kind":"progress","phase":"encode","progress":{"step":"encode","current":3000,"total":2000}}`)
			os.Exit(0)
		}
	case "no-audio":
		fmt.Printf("{\"kind\":\"error\",\"id\":%q,\"code\":\"no-audio-stream\"}\n", id)
		os.Exit(0)
	}
	details := `{"format":"mp4","durationSeconds":2,"remuxed":true}`
	if mode == "bad-details" {
		details = `{"format":"mp3","durationSeconds":2,"remuxed":true}`
	}
	fmt.Printf("{\"kind\":\"result\",\"id\":%q,\"details\":%s}\n", id, details)
	os.Exit(0)
}

func videoRunner(mode string) *Runner {
	r := NewRunner()
	r.python = os.Args[0]
	r.args = []string{"-test.run=^TestVideoHelper$", "--"}
	r.env = []string{"CONVERTER_VIDEO_HELPER=" + mode, "PATH=" + os.Getenv("PATH"), "GORACE=atexit_sleep_ms=0"}
	r.waitDelay = 100 * time.Millisecond
	return r
}

func videoRequest(t *testing.T) Request {
	req := audioRequest(t)
	req.Options = json.RawMessage(videoOptions)
	req.Timeout = 600 * time.Second
	return req
}

func TestRunnerAcceptsVideoProgressAndDetails(t *testing.T) {
	var events []Event
	out, err := videoRunner("progress").Run(context.Background(), videoRequest(t), func(e Event) error { events = append(events, e); return nil })
	if err != nil || out.ErrorCode != "" || len(events) != 3 {
		t.Fatalf("out=%+v err=%v events=%+v", out, err, events)
	}
	if p := events[1].Progress; p == nil || *p != (Progress{Step: "encode", Current: 1000, Total: 2000}) {
		t.Fatalf("Fortschritt: %+v", events[1])
	}
	if events[2].Kind != KindResult || string(events[2].Details) != `{"format":"mp4","durationSeconds":2,"remuxed":true}` {
		t.Fatalf("Ergebnis: %+v", events[2])
	}
}

func TestRunnerForwardsNoAudioStream(t *testing.T) {
	var events []Event
	out, err := videoRunner("no-audio").Run(context.Background(), videoRequest(t), func(e Event) error { events = append(events, e); return nil })
	if err != nil || len(events) != 2 || events[1].Kind != KindError || events[1].Code != "no-audio-stream" {
		t.Fatalf("out=%+v err=%v events=%+v", out, err, events)
	}
}

func TestRunnerRejectsInvalidVideoEvents(t *testing.T) {
	for _, mode := range []string{"bad-progress", "bad-details"} {
		out, err := videoRunner(mode).Run(context.Background(), videoRequest(t), func(Event) error { return nil })
		if err != nil || out.ErrorCode != CodeWorkerFailed {
			t.Errorf("%s: out=%+v err=%v", mode, out, err)
		}
	}
}

func TestRunnerBoundsVideoOutput(t *testing.T) {
	req := videoRequest(t)
	req.Limits.VideoMaxOutputBytes = 1024
	var events []Event
	out, err := videoRunner("large").Run(context.Background(), req, func(e Event) error { events = append(events, e); return nil })
	if err != nil || len(events) != 2 || events[1].Kind != KindError || events[1].Code != "result-too-large" {
		t.Fatalf("out=%+v err=%v events=%+v", out, err, events)
	}
}

func TestProbeReportsVideoAvailability(t *testing.T) {
	now := time.Now().UTC()
	with := strings.Replace(probeOK, `"markdown":{"available":true},`, `"markdown":{"available":true},"video":{"available":true},`, 1)
	rep, err := parseProbe([]byte(with), now)
	if err != nil || !rep.Video.Available {
		t.Fatalf("video verfügbar: %+v %v", rep, err)
	}
	// Ohne Abschnitt (Image ohne ffmpeg, älterer Bericht) bleibt Video aus.
	rep, err = parseProbe([]byte(probeOK), now)
	if err != nil || rep.Video.Available {
		t.Fatalf("ohne Abschnitt: %+v %v", rep, err)
	}
	for _, bad := range []string{`"video":{"available":"yes"}`, `"video":{}`, `"video":{"available":true,"ffmpeg":"7"}`, `"video":true`} {
		raw := strings.Replace(probeOK, `"markdown":{"available":true},`, `"markdown":{"available":true},`+bad+",", 1)
		if _, err := parseProbe([]byte(raw), now); err == nil {
			t.Errorf("%s akzeptiert", bad)
		}
	}
	path := t.TempDir() + "/" + ReportFile
	rep, _ = parseProbe([]byte(with), now)
	if err := WriteReport(path, rep); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadReport(path, now, time.Minute)
	if err != nil || !loaded.Video.Available {
		t.Fatalf("Rundreise des Berichts: %+v %v", loaded, err)
	}
}
