package converter

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

// minimalDocx baut ein kleinstes gültiges DOCX (je Eintrag ein Absatz, getrennt
// durch Seitenumbrüche) ohne Python.
func minimalDocx(t *testing.T, pages ...string) []byte {
	t.Helper()
	const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
	paragraphs := make([]string, len(pages))
	for i, text := range pages {
		paragraphs[i] = "<w:p><w:r><w:t>" + text + "</w:t></w:r></w:p>"
	}
	body := strings.Join(paragraphs, `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`)
	parts := []struct{ name, body string }{
		{"[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
			`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
			`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
			`<Default Extension="xml" ContentType="application/xml"/>` +
			`<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`},
		{"_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
			`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
			`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`},
		{"word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="` + w + `"><w:body>` + body + `</w:body></w:document>`},
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, part := range parts {
		f, err := zw.Create(part.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write([]byte(part.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// TestRealPythonDocxPdfPipeline läuft nur mit Konverter-Laufzeit
// (CONVERTER_TEST_PYTHON) und bestätigter LibreOffice-Probe.
func TestRealPythonDocxPdfPipeline(t *testing.T) {
	r := realRunner(t)
	report, err := r.Probe(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !report.DocxPdf.Available {
		t.Skip("LibreOffice oder Landlock nicht verfügbar (Probe: docxPdf.available=false)")
	}
	req := requestFor(t)
	req.Options = json.RawMessage(docxPdfOptions)
	req.Timeout = 120 * time.Second
	req.MemoryBytes = 2 << 30
	req.OutputLimit = req.Limits.DocxMaxOutputBytes
	if err := os.WriteFile(req.Source, minimalDocx(t, "Erste Seite: Grüße", "Zweite Seite"), 0o600); err != nil {
		t.Fatal(err)
	}
	var details json.RawMessage
	out, err := r.Run(context.Background(), req, func(e Event) error {
		if e.Kind == KindResult {
			details = e.Details
		}
		return nil
	})
	if err != nil || out.ErrorCode != "" || string(details) != `{"pageCount":2}` {
		t.Fatalf("out=%+v details=%s err=%v", out, details, err)
	}
	data, err := os.ReadFile(req.Results[0].Path)
	if err != nil || !bytes.HasPrefix(data, []byte("%PDF-")) {
		t.Fatalf("kein PDF: %v %.8q", err, data)
	}
}

func TestRealPythonDocxPdfRejectsLegacyDocument(t *testing.T) {
	r := realRunner(t)
	report, err := r.Probe(context.Background())
	if err != nil || !report.DocxPdf.Available {
		t.Skip("LibreOffice nicht verfügbar")
	}
	req := requestFor(t)
	req.Options = json.RawMessage(docxPdfOptions)
	req.Timeout = 60 * time.Second
	req.MemoryBytes = 2 << 30
	ole := append([]byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}, make([]byte, 600)...)
	if err := os.WriteFile(req.Source, ole, 0o600); err != nil {
		t.Fatal(err)
	}
	var events []Event
	if _, err := r.Run(context.Background(), req, func(e Event) error { events = append(events, e); return nil }); err != nil {
		t.Fatal(err)
	}
	last := events[len(events)-1]
	if last.Kind != KindError || last.Code != "unsupported-type" {
		t.Fatalf("events=%+v", events)
	}
}
