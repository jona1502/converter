package jobs

import (
	"io"
	"path/filepath"
	"strings"
)

// Word zu PDF (docx-pdf): Erkennung und Vorprüfung des Dokuments bei der
// Annahme sowie der Ergebnisname. Der Konverter prüft dieselben Grenzen erneut
// (converter/converter/processing/ooxml.py) und rendert mit LibreOffice.

const (
	// DocxPdfFallbackBase ist der Namensstamm, wenn der Dateiname unbrauchbar ist.
	DocxPdfFallbackBase = "dokument"
	// WordDocumentPart muss in jedem DOCX-Paket vorhanden sein.
	WordDocumentPart = "word/document.xml"
)

// DocumentFormat liefert "docx" anhand der Endung; sonst "".
func DocumentFormat(originalName string) string {
	if strings.ToLower(filepath.Ext(originalName)) == ".docx" {
		return "docx"
	}
	return ""
}

// ValidateWordDocument prüft den Container eines DOCX ohne zu entpacken (wie
// ValidateWorkbook, zusätzlich muss word/document.xml vorhanden sein).
// OLE2-Dateien ergeben ErrWorkbookLegacy (.doc) bzw. ErrWorkbookEncrypted.
func ValidateWordDocument(r io.ReaderAt, size, maxUncompressed int64) error {
	return validateOOXML(r, size, maxUncompressed, WordDocumentPart)
}

// DocxPdfDownloadName: "<Stamm>.pdf".
func DocxPdfDownloadName(originalName string) string {
	return CleanBase(originalName, DocxPdfFallbackBase) + ".pdf"
}
