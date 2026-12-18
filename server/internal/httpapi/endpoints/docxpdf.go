package endpoints

import (
	"errors"
	"io"
	"path/filepath"
	"time"

	"miconverter/server/internal/apitypes"
	"miconverter/server/internal/converter"
	"miconverter/server/internal/httpapi"
	"miconverter/server/internal/jobs"
)

// Word zu PDF (docx-pdf). Entwurf: docs/superpowers/specs/2026-12-18-docx-pdf-design.md.

// parseDocxPdfOptions prüft docx-pdf. Das Werkzeug hat keine Einstellungen;
// unbekannte Felder lehnt bereits die strikte Dekodierung ab.
func parseDocxPdfOptions(_ *apitypes.DocxPdfOptions) (options, error) {
	canonical, err := jobs.CanonicalJSON(map[string]any{"tool": "docx-pdf"})
	return options{tool: "docx-pdf", canonical: canonical, format: "pdf"}, err
}

// requireDocxPdf liefert 503, solange die Konverter-Probe Word zu PDF nicht bestätigt.
func (a *API) requireDocxPdf() error {
	report, err := converter.LoadReport(filepath.Join(a.cfg.StorageDir, converter.ReportFile), time.Now().UTC(), 15*time.Minute)
	if err != nil || !report.DocxPdf.Available {
		return httpapi.NewError(503, apitypes.CodeServiceUnavailable, "Word zu PDF ist nicht verfügbar.")
	}
	return nil
}

// checkDocumentUpload prüft die gespoolte Eingabe: Endung .docx und Container
// (ZIP-Verzeichnis, deklarierte Größe, word/document.xml). Den Inhalt prüft
// und rendert der Konverter im Worker. Liefert das Eingabeformat.
func (a *API) checkDocumentUpload(file io.ReaderAt, size int64, originalName string) (string, error) {
	unsupported := httpapi.NewError(415, apitypes.CodeUnsupportedType, "Ein Word-Dokument (.docx) wird benötigt.")
	err := jobs.ValidateWordDocument(file, size, a.cfg.DocxMaxUncompressedBytes)
	switch {
	case errors.Is(err, jobs.ErrWorkbookLegacy):
		return "", httpapi.NewError(415, apitypes.CodeUnsupportedType, "Das alte Word-Format (.doc) wird nicht unterstützt. Speichern Sie die Datei in Word als .docx.")
	case errors.Is(err, jobs.ErrWorkbookEncrypted):
		return "", httpapi.NewError(415, apitypes.CodeUnsupportedType, "Passwortgeschützte Dokumente werden nicht unterstützt. Entfernen Sie den Schutz und versuchen Sie es erneut.")
	case errors.Is(err, jobs.ErrWorkbookLimit):
		return "", httpapi.NewError(413, apitypes.CodeFileTooLarge, "Das Dokument überschreitet die Grenzen.")
	case err != nil:
		return "", unsupported
	}
	format := jobs.DocumentFormat(originalName)
	if format == "" {
		return "", unsupported
	}
	return format, nil
}

// docxPdfCapabilities beschreibt Verfügbarkeit und Grenzen für /capabilities.
func (a *API) docxPdfCapabilities(report converter.Report) apitypes.DocxPdfCapabilities {
	return apitypes.DocxPdfCapabilities{
		Available: report.DocxPdf.Available, InputExtensions: []string{"docx"},
		MaxFileBytes: a.cfg.DocxMaxInputBytes, MaxUncompressedBytes: a.cfg.DocxMaxUncompressedBytes,
		MaxOutputBytes: a.cfg.DocxMaxOutputBytes, MaxPages: a.cfg.DocxMaxPages,
	}
}
