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

func docxPdfReport(t *testing.T, f *apiFixture, available bool) {
	t.Helper()
	report := converter.Report{SchemaVersion: converter.ReportSchemaVersion, ProtocolVersion: converter.ProtocolVersion,
		GeneratedAt: time.Now().UTC(), InputFormats: converter.RequiredInputFormats, OutputFormats: converter.RequiredOutputFormats,
		PDF: true, Audio: converter.AudioReport{InputFormats: converter.RequiredAudioFormats, OutputFormats: converter.RequiredAudioFormats},
		DocxPdf: converter.DocxPdfReport{Available: available},
		Versions: converter.Versions{Python: "3.13.17", Pillow: "13.0.0", Pikepdf: "10.17.0", Qpdf: "12.4.2",
			Soundfile: "0.14.0", Libsndfile: "1.2.2", Numpy: "2.5.4"}}
	if err := converter.WriteReport(filepath.Join(f.api.cfg.StorageDir, converter.ReportFile), report); err != nil {
		t.Fatal(err)
	}
}

// docxBytes: minimaler OOXML-Container mit word/document.xml; Inhalt prüft erst der Konverter.
func docxBytes(t *testing.T, extra map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	entries := map[string][]byte{"[Content_Types].xml": []byte("<Types/>"), "word/document.xml": []byte("<w:document/>")}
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

func TestDocxPdfOptionsAreCanonical(t *testing.T) {
	got, err := parseOptions([]byte(`{"tool":"docx-pdf"}`))
	if err != nil || string(got.canonical) != `{"tool":"docx-pdf"}` || got.tool != "docx-pdf" || got.format != "pdf" {
		t.Fatalf("%+v %v", got, err)
	}
	for _, bad := range []string{
		`{"tool":"docx-pdf","pageSize":"a4"}`, `{"tool":"docx-pdf","format":"pdf"}`, `{"tool":"docx-pdf","orientation":null}`,
		`{"tool":"docx-pdf","tool":"docx-pdf"}`, `{"tool":"docx-pdf",}`, `{"tool":"doc-pdf"}`,
	} {
		_, err := parseOptions([]byte(bad))
		var api *httpapi.Error
		if !errors.As(err, &api) || (api.Code != apitypes.CodeInvalidOptions && api.Code != apitypes.CodeInvalidRequest) {
			t.Errorf("%s: %v", bad, err)
		}
	}
}

func TestDocxPdfUploadCreatesOnePdfResult(t *testing.T) {
	f := fixture(t)
	docxPdfReport(t, f, true)
	payload, content := bodyNamed(t, `{"tool":"docx-pdf"}`, "Vertrag 2026.docx", docxBytes(t, nil))
	response := f.request("POST", "/jobs", payload, content)
	if response.Code != 202 {
		t.Fatalf("%d %s", response.Code, response.Body.String())
	}
	var job excelCsvJob
	if err := json.Unmarshal(response.Body.Bytes(), &job); err != nil {
		t.Fatal(err)
	}
	if job.Tool != "docx-pdf" || job.Input.Format != "docx" || job.Input.Width != nil || job.Input.Name != "Vertrag 2026.docx" ||
		len(job.Results) != 1 || job.Results[0].Mime != "application/pdf" || job.Results[0].DownloadName != "Vertrag 2026.pdf" {
		t.Fatalf("%+v", job)
	}
}

func TestDocxPdfUploadRejections(t *testing.T) {
	f := fixture(t)
	docxPdfReport(t, f, true)
	f.api.cfg.DocxMaxUncompressedBytes = 100_000
	ole := append([]byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}, make([]byte, 600)...)
	encrypted := append(bytes.Clone(ole), []byte("E\x00n\x00c\x00r\x00y\x00p\x00t\x00i\x00o\x00n\x00I\x00n\x00f\x00o\x00")...)
	cases := []struct {
		name, file string
		data       []byte
		status     int
		code, text string
	}{
		{"doc", "alt.doc", ole, 415, "unsupported-type", "(.doc)"},
		{"doc als docx", "alt.docx", ole, 415, "unsupported-type", "(.doc)"},
		{"passwortgeschützt", "geheim.docx", encrypted, 415, "unsupported-type", "Passwortgeschützte"},
		{"Text", "notiz.txt", []byte("Hallo Welt\n"), 415, "unsupported-type", "Word-Dokument"},
		{"Text als docx", "notiz.docx", []byte("Hallo Welt\n"), 415, "unsupported-type", "Word-Dokument"},
		{"gültiger Container, falsche Endung", "dokument.zip", docxBytes(t, nil), 415, "unsupported-type", "Word-Dokument"},
		{"docm", "makro.docm", docxBytes(t, nil), 415, "unsupported-type", "Word-Dokument"},
		{"Excel-Mappe", "mappe.docx", workbookBytes(t, nil), 415, "unsupported-type", "Word-Dokument"},
		{"abgeschnittenes ZIP", "kaputt.docx", docxBytes(t, nil)[:40], 415, "unsupported-type", "Word-Dokument"},
		{"ZIP-Bombe", "bombe.docx", docxBytes(t, map[string][]byte{"big": make([]byte, 200_000)}), 413, "file-too-large", "Grenzen"},
	}
	for _, c := range cases {
		payload, content := bodyNamed(t, `{"tool":"docx-pdf"}`, c.file, c.data)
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
	f.api.cfg.DocxMaxInputBytes = 100
	payload, content := bodyNamed(t, `{"tool":"docx-pdf"}`, "gross.docx", docxBytes(t, map[string][]byte{"x": make([]byte, 500)}))
	if response := f.request("POST", "/jobs", payload, content); response.Code != 413 {
		t.Errorf("Eingabegrenze: %d %s", response.Code, response.Body.String())
	}
	var count int64
	_ = f.pool.QueryRow(t.Context(), "SELECT count(*) FROM upload_reservations").Scan(&count)
	if count != 0 {
		t.Fatalf("Reservierung bleibt: %d", count)
	}
}

func TestDocxPdfUploadRejectsExtraOptionFields(t *testing.T) {
	f := fixture(t)
	docxPdfReport(t, f, true)
	payload, content := bodyNamed(t, `{"tool":"docx-pdf","pageSize":"a4"}`, "a.docx", docxBytes(t, nil))
	response := f.request("POST", "/jobs", payload, content)
	// Unbekannte Felder lehnt die strikte Dekodierung wie bei allen Werkzeugen
	// mit invalid-request/unknown-field ab; invalid-options bleibt zulässig.
	if response.Code != 422 || !(strings.Contains(response.Body.String(), "invalid-options") || strings.Contains(response.Body.String(), "unknown-field")) {
		t.Fatalf("%d %s", response.Code, response.Body.String())
	}
}

func TestDocxPdfUploadNeedsConfirmedProbe(t *testing.T) {
	f := fixture(t)
	docxPdfReport(t, f, false)
	payload, content := bodyNamed(t, `{"tool":"docx-pdf"}`, "a.docx", docxBytes(t, nil))
	response := f.request("POST", "/jobs", payload, content)
	if response.Code != 503 || !strings.Contains(response.Body.String(), "service-unavailable") {
		t.Fatalf("%d %s", response.Code, response.Body.String())
	}
}

func TestDocxPdfCapabilities(t *testing.T) {
	f := fixture(t)
	docxPdfReport(t, f, true)
	response := f.request("GET", "/capabilities", nil, "")
	var caps struct {
		Tools   []string        `json:"tools"`
		DocxPdf json.RawMessage `json:"docxPdf"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &caps); err != nil {
		t.Fatal(err)
	}
	if response.Code != 200 || !slices.Contains(caps.Tools, "docx-pdf") {
		t.Fatalf("%d %v", response.Code, caps.Tools)
	}
	if err := contracttest.MustLoad(t).ValidateComponent("DocxPdfCapabilities", caps.DocxPdf); err != nil {
		t.Fatalf("docxPdf: %v (%s)", err, caps.DocxPdf)
	}
	want := `{"available":true,"inputExtensions":["docx"],"maxFileBytes":20971520,"maxUncompressedBytes":209715200,` +
		`"maxOutputBytes":52428800,"maxPages":500}`
	if string(caps.DocxPdf) != want {
		t.Fatalf("docxPdf:\n%s\n%s", caps.DocxPdf, want)
	}
	docxPdfReport(t, f, false)
	response = f.request("GET", "/capabilities", nil, "")
	caps.Tools = nil
	if err := json.Unmarshal(response.Body.Bytes(), &caps); err != nil || slices.Contains(caps.Tools, "docx-pdf") ||
		!strings.Contains(string(caps.DocxPdf), `"available":false`) {
		t.Fatalf("nicht verfügbar: %v %s %v", caps.Tools, caps.DocxPdf, err)
	}
}
