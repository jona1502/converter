package converter

import (
	"encoding/json"
	"errors"

	"miconverter/server/internal/apitypes"
)

// Word zu PDF (docx-pdf): LibreOffice im Konverter, ein PDF-Ergebnis.
// Entwurf: docs/superpowers/specs/2026-12-18-docx-pdf-design.md.

// isDocxPdf: options.tool ist docx-pdf (Optionen sind bereits geprüft).
func (r Request) isDocxPdf() bool {
	var head struct {
		Tool string `json:"tool"`
	}
	return json.Unmarshal(r.Options, &head) == nil && head.Tool == "docx-pdf"
}

// defaultDocxLimits ergänzt fehlende Word-Grenzen (Tests ohne volle
// Konfiguration) mit den Startwerten aus DefaultLimits.
func defaultDocxLimits(l *Limits) {
	d := DefaultLimits()
	for _, pair := range []struct{ value, fallback *int64 }{
		{&l.DocxMaxInputBytes, &d.DocxMaxInputBytes},
		{&l.DocxMaxUncompressedBytes, &d.DocxMaxUncompressedBytes},
		{&l.DocxMaxOutputBytes, &d.DocxMaxOutputBytes},
		{&l.DocxMaxPages, &d.DocxMaxPages},
	} {
		if *pair.value == 0 {
			*pair.value = *pair.fallback
		}
	}
}

// ValidateDocxPdfDetails prüft details des einzigen docx-pdf-Ergebnisses:
// Seitenzahl zwischen 1 und der Seitengrenze.
func ValidateDocxPdfDetails(raw []byte, limits Limits) (json.RawMessage, error) {
	if len(raw) > MaxDetailsBytes {
		return nil, detailsErr(errors.New("zu groß"))
	}
	o, err := parseObject(raw, []string{"pageCount"}, nil)
	if err != nil {
		return nil, detailsErr(err)
	}
	var d apitypes.DocxPdfDetails
	if d.PageCount, err = o.integer("pageCount", 1, limits.DocxMaxPages); err != nil {
		return nil, detailsErr(err)
	}
	return json.Marshal(d)
}

// DocxPdfReport ist durch eine echte LibreOffice-Rundreise unter Seccomp und
// Landlock bestätigt. Fehlt der Abschnitt (älterer Bericht), gilt das
// Werkzeug als nicht verfügbar.
type DocxPdfReport struct {
	Available bool `json:"available"`
}

func decodeDocxPdf(o object) (DocxPdfReport, error) {
	raw, present := o["docxPdf"]
	if !present {
		return DocxPdfReport{}, nil
	}
	m, err := parseObject(raw, []string{"available"}, nil)
	if err != nil {
		return DocxPdfReport{}, err
	}
	available, err := m.boolean("available")
	return DocxPdfReport{Available: available}, err
}
