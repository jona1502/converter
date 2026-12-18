package apitypes

// Typen des Werkzeugs docx-pdf („Word zu PDF“): ein DOCX-Dokument wird mit
// LibreOffice zu einer PDF. Entwurf: docs/superpowers/specs/2026-12-18-docx-pdf-design.md.

// DocxPdfOptions: keine Einstellungen; Seitenformat stammt aus dem Dokument.
type DocxPdfOptions struct {
	Tool Tool `json:"tool"`
}

// DocxPdfCapabilities meldet Verfügbarkeit (echte LibreOffice-Rundreise unter
// Seccomp und Landlock) und Grenzen von docx-pdf.
type DocxPdfCapabilities struct {
	Available            bool     `json:"available"`
	InputExtensions      []string `json:"inputExtensions"`
	MaxFileBytes         int64    `json:"maxFileBytes"`
	MaxUncompressedBytes int64    `json:"maxUncompressedBytes"`
	MaxOutputBytes       int64    `json:"maxOutputBytes"`
	MaxPages             int64    `json:"maxPages"`
}

// DocxPdfDetails beschreibt das einzige Ergebnis: Seitenzahl der PDF.
type DocxPdfDetails struct {
	PageCount int64 `json:"pageCount"`
}

// DocxPdf liefert die docx-pdf-Optionen, falls gesetzt.
func (o JobOptions) DocxPdf() (*DocxPdfOptions, bool) {
	v, ok := o.Value.(*DocxPdfOptions)
	return v, ok
}
