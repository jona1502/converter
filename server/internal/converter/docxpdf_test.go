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

const docxPdfOptions = `{"tool":"docx-pdf"}`

func TestValidateDocxPdfDetails(t *testing.T) {
	limits := DefaultLimits()
	for _, ok := range []string{`{"pageCount":1}`, `{"pageCount":500}`} {
		got, err := ValidateDocxPdfDetails([]byte(ok), limits)
		if err != nil || string(got) != ok {
			t.Fatalf("%s %v", got, err)
		}
	}
	for name, raw := range map[string]string{
		"keine Seite":         `{"pageCount":0}`,
		"negativ":             `{"pageCount":-1}`,
		"über Seitengrenze":   `{"pageCount":501}`,
		"Text":                `{"pageCount":"3"}`,
		"Dezimalzahl":         `{"pageCount":1.5}`,
		"fehlt":               `{}`,
		"Zusatzfeld":          `{"pageCount":2,"path":"/etc"}`,
		"doppelter Schlüssel": `{"pageCount":1,"pageCount":2}`,
		"PDF-zu-Bild-Details": `{"pageCount":4,"sourcePageCount":9,"archive":true}`,
		"kein Objekt":         `[1]`,
		"zu groß":             `{"pageCount":1,"x":"` + strings.Repeat("a", MaxDetailsBytes) + `"}`,
	} {
		if _, err := ValidateDocxPdfDetails([]byte(raw), limits); err == nil {
			t.Errorf("%s akzeptiert", name)
		}
	}
	limits.DocxMaxPages = 7
	if _, err := ValidateDocxPdfDetails([]byte(`{"pageCount":8}`), limits); err == nil {
		t.Error("konfigurierte Seitengrenze wird nicht beachtet")
	}
	if _, err := ValidateDocxPdfDetails([]byte(`{"pageCount":7}`), limits); err != nil {
		t.Error(err)
	}
}

func TestAdapterBuildsDocxPdfRequest(t *testing.T) {
	cfg := pdfImageConfig(t, map[string]string{"CONVERTER_DOCX_MAX_PAGES": "40", "CONVERTER_DOCX_MAX_OUTPUT_BYTES": "777777",
		"CONVERTER_DOCX_TIMEOUT_SECONDS": "77", "CONVERTER_DOCX_MEMORY_BYTES": "3221225472", "CONVERTER_IMAGE_TIMEOUT_SECONDS": "90"})
	task := jobs.Task{Tool: "docx-pdf", InputPath: "/data/input", Options: json.RawMessage(docxPdfOptions),
		Results: []jobs.TaskResult{{ID: [16]byte{1}, Path: "/data/result"}}}
	req, err := NewProcessor(nil, cfg).request(task)
	if err != nil {
		t.Fatal(err)
	}
	if !req.isDocxPdf() || req.isPDF() || req.isExcelCsv() || req.isAudio() || req.isPDFImage() {
		t.Fatalf("Werkzeugerkennung: %+v", req)
	}
	if req.Timeout != 77*time.Second || req.OutputLimit != 777_777 || req.MemoryBytes != 3<<30 || req.Limits.DocxMaxOutputBytes != 777_777 {
		t.Fatalf("Grenzen: timeout=%v output=%d memory=%d", req.Timeout, req.OutputLimit, req.MemoryBytes)
	}
	raw, err := req.encode()
	if err != nil {
		t.Fatal(err)
	}
	var wire struct{ Limits map[string]int64 }
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	want := map[string]int64{"docxMaxInputBytes": 20_971_520, "docxMaxUncompressedBytes": 209_715_200,
		"docxMaxOutputBytes": 777_777, "docxMaxPages": 40}
	for k, v := range want {
		if wire.Limits[k] != v {
			t.Errorf("%s = %d, erwartet %d", k, wire.Limits[k], v)
		}
	}
}

func TestAdapterDocxPdfDefaults(t *testing.T) {
	cfg := pdfImageConfig(t, nil)
	task := jobs.Task{Tool: "docx-pdf", InputPath: "/data/input", Options: json.RawMessage(docxPdfOptions),
		Results: []jobs.TaskResult{{ID: [16]byte{1}, Path: "/data/result"}}}
	req, err := NewProcessor(nil, cfg).request(task)
	if err != nil {
		t.Fatal(err)
	}
	if req.Timeout != 180*time.Second || req.OutputLimit != 52_428_800 || req.MemoryBytes != 2<<30 {
		t.Fatalf("Standardwerte: timeout=%v output=%d memory=%d", req.Timeout, req.OutputLimit, req.MemoryBytes)
	}
	// Andere Werkzeuge behalten den kleineren Adressraum.
	other := jobs.Task{Tool: "excel-csv", InputPath: "/data/input", Options: json.RawMessage(excelCsvOptions),
		Results: []jobs.TaskResult{{ID: [16]byte{1}, Path: "/data/result"}}}
	if req, err = NewProcessor(nil, cfg).request(other); err != nil || req.MemoryBytes != 1<<30 {
		t.Fatalf("Excel: memory=%d err=%v", req.MemoryBytes, err)
	}
}

func TestRequestRejectsZeroDocxLimits(t *testing.T) {
	for name, set := range map[string]func(*Limits){
		"Eingabe":  func(l *Limits) { l.DocxMaxInputBytes = 0 },
		"entpackt": func(l *Limits) { l.DocxMaxUncompressedBytes = 0 },
		"Ausgabe":  func(l *Limits) { l.DocxMaxOutputBytes = 0 },
		"Seiten":   func(l *Limits) { l.DocxMaxPages = 0 },
	} {
		req := audioRequest(t)
		req.Options = json.RawMessage(docxPdfOptions)
		set(&req.Limits)
		if _, err := req.encode(); err == nil {
			t.Errorf("%s: Grenze 0 akzeptiert", name)
		}
	}
}

// TestDocxPdfHelper läuft als Kindprozess und spielt den Konverter nach.
func TestDocxPdfHelper(t *testing.T) {
	mode := os.Getenv("CONVERTER_DOCXPDF_HELPER")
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
	details := `{"pageCount":3}`
	if mode == "bad-details" {
		details = `{"pageCount":0}`
	}
	if mode == "too-many-pages" {
		details = `{"pageCount":501}`
	}
	fmt.Printf("{\"kind\":\"result\",\"id\":%q,\"details\":%s}\n", id, details)
	os.Exit(0)
}

func docxPdfRunner(mode string) *Runner {
	r := NewRunner()
	r.python = os.Args[0]
	r.args = []string{"-test.run=^TestDocxPdfHelper$", "--"}
	r.env = []string{"CONVERTER_DOCXPDF_HELPER=" + mode, "PATH=" + os.Getenv("PATH"), "GORACE=atexit_sleep_ms=0"}
	r.waitDelay = 100 * time.Millisecond
	return r
}

func docxPdfRequest(t *testing.T) Request {
	req := audioRequest(t)
	req.Options = json.RawMessage(docxPdfOptions)
	req.Timeout = 120 * time.Second
	req.OutputLimit = req.Limits.DocxMaxOutputBytes
	return req
}

func TestRunnerAcceptsDocxPdfProgressAndDetails(t *testing.T) {
	var events []Event
	out, err := docxPdfRunner("ok").Run(context.Background(), docxPdfRequest(t), func(e Event) error { events = append(events, e); return nil })
	if err != nil || out.ErrorCode != "" || len(events) != 2 {
		t.Fatalf("out=%+v err=%v events=%+v", out, err, events)
	}
	if events[0].Kind != KindProgress || events[0].Progress != nil {
		t.Fatalf("Fortschritt ohne Zähler erwartet: %+v", events[0])
	}
	if events[1].Kind != KindResult || string(events[1].Details) != `{"pageCount":3}` || events[1].Size != 20 {
		t.Fatalf("Ergebnis: %+v", events[1])
	}
}

func TestRunnerRejectsInvalidDocxPdfDetails(t *testing.T) {
	for _, mode := range []string{"bad-details", "too-many-pages"} {
		out, err := docxPdfRunner(mode).Run(context.Background(), docxPdfRequest(t), func(Event) error { return nil })
		if err != nil || out.ErrorCode != CodeWorkerFailed {
			t.Fatalf("%s: out=%+v err=%v", mode, out, err)
		}
	}
}

func TestRunnerBoundsDocxPdfOutput(t *testing.T) {
	req := docxPdfRequest(t)
	req.Limits.DocxMaxOutputBytes = 1024
	var events []Event
	out, err := docxPdfRunner("large").Run(context.Background(), req, func(e Event) error { events = append(events, e); return nil })
	if err != nil || len(events) != 2 || events[1].Kind != KindError || events[1].Code != "result-too-large" {
		t.Fatalf("out=%+v err=%v events=%+v", out, err, events)
	}
}

func TestProbeReportsDocxPdfAvailability(t *testing.T) {
	now := time.Now().UTC()
	with := strings.Replace(probeOK, `"markdown":{"available":true},`, `"markdown":{"available":true},"docxPdf":{"available":true},`, 1)
	rep, err := parseProbe([]byte(with), now)
	if err != nil || !rep.DocxPdf.Available {
		t.Fatalf("docxPdf verfügbar: %+v %v", rep, err)
	}
	notAvailable := strings.Replace(with, `"docxPdf":{"available":true}`, `"docxPdf":{"available":false}`, 1)
	if rep, err = parseProbe([]byte(notAvailable), now); err != nil || rep.DocxPdf.Available {
		t.Fatalf("docxPdf nicht verfügbar: %+v %v", rep, err)
	}
	rep, err = parseProbe([]byte(probeOK), now)
	if err != nil || rep.DocxPdf.Available {
		t.Fatalf("ohne Abschnitt: %+v %v", rep, err)
	}
	for _, bad := range []string{`"docxPdf":{"available":1}`, `"docxPdf":{}`, `"docxPdf":{"available":true,"x":1}`, `"docxPdf":true`} {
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
	if err != nil || !loaded.DocxPdf.Available {
		t.Fatalf("Rundreise des Berichts: %+v %v", loaded, err)
	}
}
