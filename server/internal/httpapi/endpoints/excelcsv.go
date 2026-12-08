package endpoints

import (
	"errors"
	"io"
	"path/filepath"
	"slices"
	"time"

	"miconverter/server/internal/apitypes"
	"miconverter/server/internal/converter"
	"miconverter/server/internal/httpapi"
	"miconverter/server/internal/jobs"
)

// parseExcelCsvOptions prüft excel-csv und liefert das kanonische JSON mit
// Standardwerten (erstes Blatt, Semikolon, UTF-8 mit BOM). sheets bestimmt
// schon bei der Annahme, ob das Ergebnis eine CSV oder ein ZIP ist.
func parseExcelCsvOptions(o *apitypes.ExcelCsvOptions) (options, error) {
	sheets := o.Sheets.Or(apitypes.ExcelCsvSheetsFirst)
	delimiter := o.Delimiter.Or(apitypes.ExcelCsvSemicolon)
	encoding := o.Encoding.Or(apitypes.ExcelCsvUTF8BOM)
	if !slices.Contains(apitypes.ExcelCsvSheetModes(), sheets) ||
		!slices.Contains(apitypes.ExcelCsvDelimiters(), delimiter) ||
		!slices.Contains(apitypes.ExcelCsvEncodings(), encoding) {
		return options{}, invalidOptions()
	}
	canonical, err := jobs.CanonicalJSON(map[string]any{
		"tool": "excel-csv", "sheets": string(sheets),
		"delimiter": string(delimiter), "encoding": string(encoding),
	})
	return options{tool: "excel-csv", canonical: canonical, format: "csv"}, err
}

// requireSpreadsheet liefert 503, solange die Konverter-Probe Excel zu CSV nicht bestätigt.
func (a *API) requireSpreadsheet() error {
	report, err := converter.LoadReport(filepath.Join(a.cfg.StorageDir, converter.ReportFile), time.Now().UTC(), 15*time.Minute)
	if err != nil || !report.Spreadsheet.Available {
		return httpapi.NewError(503, apitypes.CodeServiceUnavailable, "Excel zu CSV ist nicht verfügbar.")
	}
	return nil
}

// checkWorkbookUpload prüft die gespoolte Eingabe: Endung .xlsx/.xlsm und
// Container (ZIP-Verzeichnis, deklarierte Größe). Inhalt, Zellen und Blätter
// prüft der Konverter im Worker. Liefert das Eingabeformat.
func (a *API) checkWorkbookUpload(file io.ReaderAt, size int64, originalName string) (string, error) {
	unsupported := httpapi.NewError(415, apitypes.CodeUnsupportedType, "Eine Excel-Arbeitsmappe (.xlsx oder .xlsm) wird benötigt.")
	err := jobs.ValidateWorkbook(file, size, a.cfg.SpreadsheetMaxUncompressedBytes)
	switch {
	case errors.Is(err, jobs.ErrWorkbookLegacy):
		return "", httpapi.NewError(415, apitypes.CodeUnsupportedType, "Das alte Excel-Format (.xls) wird nicht unterstützt. Speichern Sie die Datei in Excel als .xlsx.")
	case errors.Is(err, jobs.ErrWorkbookEncrypted):
		return "", httpapi.NewError(415, apitypes.CodeUnsupportedType, "Passwortgeschützte Arbeitsmappen werden nicht unterstützt. Entfernen Sie den Schutz und versuchen Sie es erneut.")
	case errors.Is(err, jobs.ErrWorkbookLimit):
		return "", httpapi.NewError(413, apitypes.CodeFileTooLarge, "Die Arbeitsmappe überschreitet die Grenzen.")
	case err != nil:
		return "", unsupported
	}
	format := jobs.WorkbookFormat(originalName)
	if format == "" {
		return "", unsupported
	}
	return format, nil
}

// spreadsheetCapabilities beschreibt Verfügbarkeit und Grenzen für /capabilities.
func (a *API) spreadsheetCapabilities(report converter.Report) apitypes.SpreadsheetCapabilities {
	return apitypes.SpreadsheetCapabilities{
		Available: report.Spreadsheet.Available, InputExtensions: []string{"xlsx", "xlsm"},
		Delimiters: apitypes.ExcelCsvDelimiters(), Encodings: apitypes.ExcelCsvEncodings(),
		MaxFileBytes: a.cfg.SpreadsheetMaxInputBytes, MaxUncompressedBytes: a.cfg.SpreadsheetMaxUncompressedBytes,
		MaxCells: a.cfg.SpreadsheetMaxCells, MaxSheets: a.cfg.SpreadsheetMaxSheets,
		MaxOutputBytes: a.cfg.SpreadsheetMaxOutputBytes,
	}
}
