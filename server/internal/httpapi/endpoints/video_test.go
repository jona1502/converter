package endpoints

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"miconverter/server/internal/apitypes"
	"miconverter/server/internal/contracttest"
	"miconverter/server/internal/converter"
	"miconverter/server/internal/httpapi"
)

func TestVideoOptionsAreCanonicalWithDefaults(t *testing.T) {
	cases := map[string]string{
		`{"tool":"video-convert","format":"mp4"}`:               `{"format":"mp4","quality":0.8,"tool":"video-convert"}`,
		`{"format":"mp3","tool":"video-convert","quality":0}`:   `{"format":"mp3","quality":0.0,"tool":"video-convert"}`,
		`{"tool":"video-convert","format":"wav","quality":0.5}`: `{"format":"wav","quality":0.5,"tool":"video-convert"}`,
	}
	for input, want := range cases {
		got, err := parseOptions([]byte(input))
		if err != nil {
			t.Fatalf("%s: %v", input, err)
		}
		if string(got.canonical) != want || got.tool != "video-convert" {
			t.Errorf("%s:\n%s\n%s", input, got.canonical, want)
		}
	}
	got, _ := parseOptions([]byte(`{"tool":"video-convert","format":"mp3"}`))
	if got.format != "mp3" {
		t.Errorf("format = %q", got.format)
	}
}

func TestVideoOptionsRejectInvalidValues(t *testing.T) {
	cases := map[string]apitypes.ApiErrorCode{
		`{"tool":"video-convert"}`:                                  apitypes.CodeInvalidRequest,
		`{"tool":"video-convert","format":"gif"}`:                   apitypes.CodeInvalidOptions,
		`{"tool":"video-convert","format":"original"}`:              apitypes.CodeInvalidOptions,
		`{"tool":"video-convert","format":"mp3","quality":1.5}`:     apitypes.CodeInvalidOptions,
		`{"tool":"video-convert","format":"mp3","quality":null}`:    apitypes.CodeInvalidRequest,
		`{"tool":"video-convert","format":"mp4","resize":"720p"}`:   apitypes.CodeInvalidRequest,
		`{"tool":"video-convert","format":"mp4","args":"-f lavfi"}`: apitypes.CodeInvalidRequest,
		`{"tool":"video-convert","format":"mp4","channels":"mono"}`: apitypes.CodeInvalidRequest,
	}
	for input, want := range cases {
		_, err := parseOptions([]byte(input))
		var api *httpapi.Error
		if !errors.As(err, &api) || api.Code != want || api.Status != 422 {
			t.Errorf("%s: %v, erwartet %s", input, err, want)
		}
	}
}

func TestCapabilitiesReportVideo(t *testing.T) {
	f := fixture(t)
	report := converter.Report{SchemaVersion: converter.ReportSchemaVersion, ProtocolVersion: converter.ProtocolVersion,
		GeneratedAt: time.Now().UTC(), InputFormats: converter.RequiredInputFormats, OutputFormats: converter.RequiredOutputFormats,
		PDF: true, Audio: converter.AudioReport{InputFormats: converter.RequiredAudioFormats, OutputFormats: converter.RequiredAudioFormats},
		Versions: converter.Versions{Python: "3.13.17", Pillow: "13.0.0", Pikepdf: "10.17.0", Qpdf: "12.4.2",
			Soundfile: "0.14.0", Libsndfile: "1.2.2", Numpy: "2.5.4"}}
	path := filepath.Join(f.api.cfg.StorageDir, converter.ReportFile)
	read := func() (tools []string, video json.RawMessage) {
		t.Helper()
		response := f.request("GET", "/capabilities", nil, "")
		if response.Code != 200 {
			t.Fatalf("%d %s", response.Code, response.Body.String())
		}
		var caps struct {
			Tools []string        `json:"tools"`
			Video json.RawMessage `json:"video"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &caps); err != nil {
			t.Fatal(err)
		}
		if err := contracttest.MustLoad(t).ValidateComponent("VideoCapabilities", caps.Video); err != nil {
			t.Fatalf("video: %v (%s)", err, caps.Video)
		}
		return caps.Tools, caps.Video
	}
	// Ohne ffmpeg-Probe: Werkzeug fehlt in tools.
	if err := converter.WriteReport(path, report); err != nil {
		t.Fatal(err)
	}
	if tools, _ := read(); slices.Contains(tools, "video-convert") {
		t.Fatalf("tools ohne ffmpeg = %v", tools)
	}
	report.Video = converter.VideoReport{Available: true}
	if err := converter.WriteReport(path, report); err != nil {
		t.Fatal(err)
	}
	tools, video := read()
	if !slices.Contains(tools, "video-convert") {
		t.Fatalf("tools = %v", tools)
	}
	want := `{"available":true,"inputFormats":["mp4","mov","m4v","webm","mkv"],"outputFormats":["mp4","mp3","wav"],` +
		`"qualityFormats":["mp3"],"defaultQuality":0.8,"maxFileBytes":524288000,"maxDurationSeconds":1800,` +
		`"maxEdge":4096,"maxOutputBytes":1073741824}`
	if string(video) != want {
		t.Fatalf("video:\n%s\n%s", video, want)
	}
}

func videoReport(t *testing.T, f *apiFixture, available bool) {
	t.Helper()
	report := converter.Report{SchemaVersion: converter.ReportSchemaVersion, ProtocolVersion: converter.ProtocolVersion,
		GeneratedAt: time.Now().UTC(), InputFormats: converter.RequiredInputFormats, OutputFormats: converter.RequiredOutputFormats,
		PDF: true, Audio: converter.AudioReport{InputFormats: converter.RequiredAudioFormats, OutputFormats: converter.RequiredAudioFormats},
		Video: converter.VideoReport{Available: available},
		Versions: converter.Versions{Python: "3.13.17", Pillow: "13.0.0", Pikepdf: "10.17.0", Qpdf: "12.4.2",
			Soundfile: "0.14.0", Libsndfile: "1.2.2", Numpy: "2.5.4"}}
	if err := converter.WriteReport(filepath.Join(f.api.cfg.StorageDir, converter.ReportFile), report); err != nil {
		t.Fatal(err)
	}
}

func movHead() []byte {
	return append([]byte{0, 0, 0, 0x14}, []byte("ftypqt  \x00\x00\x02\x00qt  ")...)
}

func TestVideoUploadDetectsFormatAndNamesResult(t *testing.T) {
	cases := []struct {
		options, mime, download string
	}{
		{`{"tool":"video-convert","format":"mp4"}`, "video/mp4", "Urlaub.mp4"},
		{`{"tool":"video-convert","format":"mp3"}`, "audio/mpeg", "Urlaub.mp3"},
		{`{"tool":"video-convert","format":"wav","quality":0.2}`, "audio/wav", "Urlaub.wav"},
	}
	for _, c := range cases {
		f := fixture(t)
		videoReport(t, f, true)
		payload, content := bodyNamed(t, c.options, "Urlaub.MOV", append(movHead(), make([]byte, 64)...))
		response := f.request("POST", "/jobs", payload, content)
		if response.Code != 202 {
			t.Fatalf("%s: %d %s", c.options, response.Code, response.Body.String())
		}
		var job pdfImageJob
		if err := json.Unmarshal(response.Body.Bytes(), &job); err != nil {
			t.Fatal(err)
		}
		if job.Tool != "video-convert" || job.Input.Format != "mov" || job.Input.Width != nil ||
			len(job.Results) != 1 || job.Results[0].Mime != c.mime || job.Results[0].DownloadName != c.download {
			t.Errorf("%s: %+v", c.options, job)
		}
	}
}

func TestVideoUploadRejectsUnknownBytesAndMissingFfmpeg(t *testing.T) {
	f := fixture(t)
	videoReport(t, f, true)
	payload, content := bodyNamed(t, `{"tool":"video-convert","format":"mp4"}`, "liste.m3u8", []byte("#EXTM3U\n#EXT-X-VERSION:3\n"))
	if response := f.request("POST", "/jobs", payload, content); response.Code != 415 {
		t.Fatalf("Playlist: %d %s", response.Code, response.Body.String())
	}
	f = fixture(t)
	videoReport(t, f, false)
	payload, content = bodyNamed(t, `{"tool":"video-convert","format":"mp4"}`, "a.mov", movHead())
	if response := f.request("POST", "/jobs", payload, content); response.Code != 503 {
		t.Fatalf("ohne ffmpeg: %d %s", response.Code, response.Body.String())
	}
}
