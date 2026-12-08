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

const excelCsvOptions = `{"delimiter":";","encoding":"utf-8-sig","sheets":"all","tool":"excel-csv"}`

func TestValidateExcelCsvDetails(t *testing.T) {
	limits := DefaultLimits()
	for _, ok := range []string{
		`{"sheetCount":3,"sourceSheetCount":4,"rowCount":120,"archive":true}`,
		`{"sheetCount":1,"sourceSheetCount":9,"rowCount":0,"archive":false}`,
	} {
		got, err := ValidateExcelCsvDetails([]byte(ok), limits)
		if err != nil || string(got) != ok {
			t.Fatalf("%s %v", got, err)
		}
	}
	for name, raw := range map[string]string{
		"kein Blatt":          `{"sheetCount":0,"sourceSheetCount":1,"rowCount":1,"archive":true}`,
		"mehr als Mappe":      `{"sheetCount":3,"sourceSheetCount":2,"rowCount":1,"archive":true}`,
		"über Blattgrenze":    `{"sheetCount":101,"sourceSheetCount":101,"rowCount":1,"archive":true}`,
		"negative Zeilen":     `{"sheetCount":1,"sourceSheetCount":1,"rowCount":-1,"archive":false}`,
		"über Zellgrenze":     `{"sheetCount":1,"sourceSheetCount":1,"rowCount":1000001,"archive":false}`,
		"CSV mit 2 Blättern":  `{"sheetCount":2,"sourceSheetCount":2,"rowCount":1,"archive":false}`,
		"Archiv als Text":     `{"sheetCount":1,"sourceSheetCount":1,"rowCount":1,"archive":"true"}`,
		"Zusatzfeld":          `{"sheetCount":1,"sourceSheetCount":1,"rowCount":1,"archive":false,"path":"/etc"}`,
		"doppelter Schlüssel": `{"sheetCount":1,"sheetCount":1,"sourceSheetCount":1,"rowCount":1,"archive":false}`,
		"PDF-zu-Bild-Details": `{"pageCount":4,"sourcePageCount":9,"archive":true}`,
	} {
		if _, err := ValidateExcelCsvDetails([]byte(raw), limits); err == nil {
			t.Errorf("%s akzeptiert", name)
		}
	}
	limits.SpreadsheetMaxSheets = 2
	if _, err := ValidateExcelCsvDetails([]byte(`{"sheetCount":1,"sourceSheetCount":3,"rowCount":1,"archive":false}`), limits); err == nil {
		t.Error("konfigurierte Blattgrenze wird nicht beachtet")
	}
}

func TestAdapterBuildsExcelCsvRequest(t *testing.T) {
	cfg := pdfImageConfig(t, map[string]string{"CONVERTER_SPREADSHEET_MAX_CELLS": "5000",
		"CONVERTER_SPREADSHEET_MAX_OUTPUT_BYTES": "777777", "CONVERTER_IMAGE_TIMEOUT_SECONDS": "90"})
	task := jobs.Task{Tool: "excel-csv", InputPath: "/data/input", Options: json.RawMessage(excelCsvOptions),
		Results: []jobs.TaskResult{{ID: [16]byte{1}, Path: "/data/result"}}}
	req, err := NewProcessor(nil, cfg).request(task)
	if err != nil {
		t.Fatal(err)
	}
	if !req.isExcelCsv() || req.isPDF() || req.isPDFImage() || req.isAudio() {
		t.Fatalf("Werkzeugerkennung: %+v", req)
	}
	if req.Timeout != 90*time.Second || req.OutputLimit != 777_777 || req.Limits.SpreadsheetMaxOutputBytes != 777_777 {
		t.Fatalf("Grenzen: timeout=%v output=%d", req.Timeout, req.OutputLimit)
	}
	raw, err := req.encode()
	if err != nil {
		t.Fatal(err)
	}
	var wire struct{ Limits map[string]int64 }
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	if wire.Limits["spreadsheetMaxCells"] != 5000 || wire.Limits["spreadsheetMaxSheets"] != 100 ||
		wire.Limits["spreadsheetMaxInputBytes"] != 20_971_520 || wire.Limits["spreadsheetMaxUncompressedBytes"] != 209_715_200 {
		t.Fatalf("%s", raw)
	}
}

func TestRequestRejectsZeroSpreadsheetCells(t *testing.T) {
	req := audioRequest(t)
	req.Options = json.RawMessage(excelCsvOptions)
	req.Limits.SpreadsheetMaxCells = 0
	if _, err := req.encode(); err == nil {
		t.Fatal("Zellgrenze 0 akzeptiert")
	}
}

// TestExcelCsvHelper läuft als Kindprozess und spielt den Konverter nach.
func TestExcelCsvHelper(t *testing.T) {
	mode := os.Getenv("CONVERTER_EXCELCSV_HELPER")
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
	fmt.Println(`{"kind":"progress","phase":"encode","progress":{"step":"encode","current":1,"total":2}}`)
	details := `{"sheetCount":2,"sourceSheetCount":2,"rowCount":7,"archive":true}`
	if mode == "bad-details" {
		details = `{"pageCount":4,"sourcePageCount":9,"archive":true}`
	}
	fmt.Printf("{\"kind\":\"result\",\"id\":%q,\"details\":%s}\n", id, details)
	os.Exit(0)
}

func excelCsvRunner(mode string) *Runner {
	r := NewRunner()
	r.python = os.Args[0]
	r.args = []string{"-test.run=^TestExcelCsvHelper$", "--"}
	r.env = []string{"CONVERTER_EXCELCSV_HELPER=" + mode, "PATH=" + os.Getenv("PATH"), "GORACE=atexit_sleep_ms=0"}
	r.waitDelay = 100 * time.Millisecond
	return r
}

func excelCsvRequest(t *testing.T) Request {
	req := audioRequest(t)
	req.Options = json.RawMessage(excelCsvOptions)
	req.Timeout = 120 * time.Second
	req.OutputLimit = req.Limits.SpreadsheetMaxOutputBytes
	return req
}

func TestRunnerAcceptsExcelCsvProgressAndDetails(t *testing.T) {
	var events []Event
	out, err := excelCsvRunner("ok").Run(context.Background(), excelCsvRequest(t), func(e Event) error { events = append(events, e); return nil })
	if err != nil || out.ErrorCode != "" || len(events) != 3 {
		t.Fatalf("out=%+v err=%v events=%+v", out, err, events)
	}
	if p := events[1].Progress; p == nil || *p != (Progress{Step: "encode", Current: 1, Total: 2}) {
		t.Fatalf("Blattfortschritt: %+v", events[1])
	}
	if events[2].Kind != KindResult || string(events[2].Details) != `{"sheetCount":2,"sourceSheetCount":2,"rowCount":7,"archive":true}` {
		t.Fatalf("Ergebnis: %+v", events[2])
	}
}

func TestRunnerRejectsInvalidExcelCsvDetails(t *testing.T) {
	out, err := excelCsvRunner("bad-details").Run(context.Background(), excelCsvRequest(t), func(Event) error { return nil })
	if err != nil || out.ErrorCode != CodeWorkerFailed {
		t.Fatalf("out=%+v err=%v", out, err)
	}
}

func TestRunnerBoundsExcelCsvOutput(t *testing.T) {
	req := excelCsvRequest(t)
	req.Limits.SpreadsheetMaxOutputBytes = 1024
	var events []Event
	out, err := excelCsvRunner("large").Run(context.Background(), req, func(e Event) error { events = append(events, e); return nil })
	if err != nil || len(events) != 3 || events[2].Kind != KindError || events[2].Code != "result-too-large" {
		t.Fatalf("out=%+v err=%v events=%+v", out, err, events)
	}
}

func TestProbeReportsSpreadsheetAvailability(t *testing.T) {
	now := time.Now().UTC()
	with := strings.Replace(probeOK, `"markdown":{"available":true},`, `"markdown":{"available":true},"spreadsheet":{"available":true},`, 1)
	rep, err := parseProbe([]byte(with), now)
	if err != nil || !rep.Spreadsheet.Available {
		t.Fatalf("spreadsheet verfügbar: %+v %v", rep, err)
	}
	rep, err = parseProbe([]byte(probeOK), now)
	if err != nil || rep.Spreadsheet.Available {
		t.Fatalf("ohne Abschnitt: %+v %v", rep, err)
	}
	for _, bad := range []string{`"spreadsheet":{"available":1}`, `"spreadsheet":{}`, `"spreadsheet":{"available":true,"x":1}`, `"spreadsheet":true`} {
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
	if err != nil || !loaded.Spreadsheet.Available {
		t.Fatalf("Rundreise des Berichts: %+v %v", loaded, err)
	}
}
