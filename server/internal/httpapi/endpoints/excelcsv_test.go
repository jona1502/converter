package endpoints

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"miconverter/server/internal/apitypes"
	"miconverter/server/internal/contracttest"
	"miconverter/server/internal/converter"
	"miconverter/server/internal/httpapi"
)

func spreadsheetReport(t *testing.T, f *apiFixture, available bool) {
	t.Helper()
	report := converter.Report{SchemaVersion: converter.ReportSchemaVersion, ProtocolVersion: converter.ProtocolVersion,
		GeneratedAt: time.Now().UTC(), InputFormats: converter.RequiredInputFormats, OutputFormats: converter.RequiredOutputFormats,
		PDF: true, Audio: converter.AudioReport{InputFormats: converter.RequiredAudioFormats, OutputFormats: converter.RequiredAudioFormats},
		Spreadsheet: converter.SpreadsheetReport{Available: available},
		Versions: converter.Versions{Python: "3.13.17", Pillow: "13.0.0", Pikepdf: "10.17.0", Qpdf: "12.4.2",
			Soundfile: "0.14.0", Libsndfile: "1.2.2", Numpy: "2.5.4"}}
	if err := converter.WriteReport(filepath.Join(f.api.cfg.StorageDir, converter.ReportFile), report); err != nil {
		t.Fatal(err)
	}
}

// workbookBytes: minimaler OOXML-Container; Inhalt prüft erst der Konverter.
func workbookBytes(t *testing.T, extra map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	entries := map[string][]byte{"[Content_Types].xml": []byte("<Types/>"), "xl/workbook.xml": []byte("<workbook/>")}
	for name, data := range extra {
		entries[name] = data
	}
	for name, data := range entries {
		part, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = part.Write(data)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestExcelCsvOptionsAreCanonicalWithDefaults(t *testing.T) {
	cases := map[string]string{
		`{"tool":"excel-csv"}`: `{"delimiter":";","encoding":"utf-8-sig","sheets":"first","tool":"excel-csv"}`,
		`{"tool":"excel-csv","sheets":"all","delimiter":",","encoding":"utf-8"}`: `{"delimiter":",","encoding":"utf-8","sheets":"all","tool":"excel-csv"}`,
	}
	for input, want := range cases {
		got, err := parseOptions([]byte(input))
		if err != nil || string(got.canonical) != want || got.tool != "excel-csv" {
			t.Errorf("%s: %s %v", input, got.canonical, err)
		}
	}
	for _, bad := range []string{
		`{"tool":"excel-csv","sheets":"second"}`, `{"tool":"excel-csv","delimiter":"\t"}`,
		`{"tool":"excel-csv","encoding":"latin-1"}`, `{"tool":"excel-csv","sheets":null}`,
		`{"tool":"excel-csv","formulas":true}`, `{"tool":"excel-csv","sheets":0}`,
	} {
		_, err := parseOptions([]byte(bad))
		var api *httpapi.Error
		if !errors.As(err, &api) || (api.Code != apitypes.CodeInvalidOptions && api.Code != apitypes.CodeInvalidRequest) {
			t.Errorf("%s: %v", bad, err)
		}
	}
}

type excelCsvJob struct {
	Tool  string `json:"tool"`
	Input struct {
		Format string `json:"format"`
		Name   string `json:"name"`
		Width  *int   `json:"width"`
	} `json:"input"`
	Results []struct {
		Mime         string `json:"mime"`
		DownloadName string `json:"downloadName"`
	} `json:"results"`
}

func TestExcelCsvUploadDecidesBetweenCsvAndArchive(t *testing.T) {
	cases := []struct {
		options, name, format, mime, download string
	}{
		{`{"tool":"excel-csv"}`, "Umsatz 2026.xlsx", "xlsx", "text/csv", "Umsatz 2026.csv"},
		{`{"tool":"excel-csv","sheets":"all"}`, "Umsatz 2026.xlsx", "xlsx", "application/zip", "Umsatz 2026-csv.zip"},
		{`{"tool":"excel-csv","delimiter":","}`, "Makros.XLSM", "xlsm", "text/csv", "Makros.csv"},
	}
	for _, c := range cases {
		f := fixture(t)
		spreadsheetReport(t, f, true)
		payload, content := bodyNamed(t, c.options, c.name, workbookBytes(t, nil))
		response := f.request("POST", "/jobs", payload, content)
		if response.Code != 202 {
			t.Fatalf("%s: %d %s", c.options, response.Code, response.Body.String())
		}
		var job excelCsvJob
		if err := json.Unmarshal(response.Body.Bytes(), &job); err != nil {
			t.Fatal(err)
		}
		if job.Tool != "excel-csv" || job.Input.Format != c.format || job.Input.Width != nil || job.Input.Name != c.name ||
			len(job.Results) != 1 || job.Results[0].Mime != c.mime || job.Results[0].DownloadName != c.download {
			t.Errorf("%s: %+v", c.options, job)
		}
	}
}

func TestExcelCsvUploadRejections(t *testing.T) {
	f := fixture(t)
	spreadsheetReport(t, f, true)
	f.api.cfg.SpreadsheetMaxUncompressedBytes = 100_000
	ole := append([]byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}, make([]byte, 600)...)
	encrypted := append(bytes.Clone(ole), []byte("E\x00n\x00c\x00r\x00y\x00p\x00t\x00i\x00o\x00n\x00I\x00n\x00f\x00o\x00")...)
	cases := []struct {
		name, file string
		data       []byte
		status     int
		code, text string
	}{
		{"xls", "alt.xls", ole, 415, "unsupported-type", ".xls"},
		{"xls als xlsx", "alt.xlsx", ole, 415, "unsupported-type", ".xls"},
		{"passwortgeschützt", "geheim.xlsx", encrypted, 415, "unsupported-type", "Passwortgeschützte"},
		{"CSV", "daten.xlsx", []byte("a;b\n1;2\n"), 415, "unsupported-type", "Excel-Arbeitsmappe"},
		{"falsche Endung", "daten.zip", workbookBytes(t, nil), 415, "unsupported-type", "Excel-Arbeitsmappe"},
		{"ZIP ohne Mappe", "daten.xlsx", workbookBytes(t, nil)[:40], 415, "unsupported-type", "Excel-Arbeitsmappe"},
		{"ZIP-Bombe", "bombe.xlsx", workbookBytes(t, map[string][]byte{"big": make([]byte, 200_000)}), 413, "file-too-large", "Grenzen"},
	}
	for _, c := range cases {
		payload, content := bodyNamed(t, `{"tool":"excel-csv"}`, c.file, c.data)
		response := f.request("POST", "/jobs", payload, content)
		var problem struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(response.Body.Bytes(), &problem)
		if response.Code != c.status || problem.Error.Code != c.code || !strings.Contains(response.Body.String(), c.text) {
			t.Errorf("%s: %d %s", c.name, response.Code, response.Body.String())
		}
	}
	f.api.cfg.SpreadsheetMaxInputBytes = 100
	payload, content := bodyNamed(t, `{"tool":"excel-csv"}`, "gross.xlsx", workbookBytes(t, map[string][]byte{"x": make([]byte, 500)}))
	if response := f.request("POST", "/jobs", payload, content); response.Code != 413 {
		t.Errorf("Eingabegrenze: %d %s", response.Code, response.Body.String())
	}
	var count int64
	_ = f.pool.QueryRow(t.Context(), "SELECT count(*) FROM upload_reservations").Scan(&count)
	if count != 0 {
		t.Fatalf("Reservierung bleibt: %d", count)
	}
}

func TestExcelCsvUploadNeedsConfirmedProbe(t *testing.T) {
	f := fixture(t)
	spreadsheetReport(t, f, false)
	payload, content := bodyNamed(t, `{"tool":"excel-csv"}`, "a.xlsx", workbookBytes(t, nil))
	response := f.request("POST", "/jobs", payload, content)
	if response.Code != 503 || !strings.Contains(response.Body.String(), "service-unavailable") {
		t.Fatalf("%d %s", response.Code, response.Body.String())
	}
}

func TestExcelCsvCapabilities(t *testing.T) {
	f := fixture(t)
	spreadsheetReport(t, f, true)
	response := f.request("GET", "/capabilities", nil, "")
	var caps struct {
		Tools       []string        `json:"tools"`
		Spreadsheet json.RawMessage `json:"spreadsheet"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &caps); err != nil {
		t.Fatal(err)
	}
	if response.Code != 200 || !slices.Contains(caps.Tools, "excel-csv") {
		t.Fatalf("%d %v", response.Code, caps.Tools)
	}
	if err := contracttest.MustLoad(t).ValidateComponent("SpreadsheetCapabilities", caps.Spreadsheet); err != nil {
		t.Fatalf("spreadsheet: %v (%s)", err, caps.Spreadsheet)
	}
	want := `{"available":true,"inputExtensions":["xlsx","xlsm"],"delimiters":[";",","],"encodings":["utf-8-sig","utf-8"],` +
		`"maxFileBytes":20971520,"maxUncompressedBytes":209715200,"maxCells":1000000,"maxSheets":100,"maxOutputBytes":104857600}`
	if string(caps.Spreadsheet) != want {
		t.Fatalf("spreadsheet:\n%s\n%s", caps.Spreadsheet, want)
	}
	spreadsheetReport(t, f, false)
	response = f.request("GET", "/capabilities", nil, "")
	caps.Tools = nil
	if err := json.Unmarshal(response.Body.Bytes(), &caps); err != nil || slices.Contains(caps.Tools, "excel-csv") ||
		!strings.Contains(string(caps.Spreadsheet), `"available":false`) {
		t.Fatalf("nicht verfügbar: %v %s %v", caps.Tools, caps.Spreadsheet, err)
	}
}
