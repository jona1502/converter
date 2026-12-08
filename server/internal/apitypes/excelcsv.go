package apitypes

import "miconverter/server/internal/validation"

// Typen des Werkzeugs excel-csv („Excel zu CSV“): eine XLSX/XLSM-Mappe wird zu
// einer CSV (erstes Arbeitsblatt) oder einem ZIP mit einer CSV je Blatt.
// Entwurf: docs/superpowers/specs/2026-12-08-excel-csv-design.md.

// ExcelCsvSheets: Feld sheets der excel-csv-Optionen (Inline-Enum).
type ExcelCsvSheets string

const (
	ExcelCsvSheetsFirst ExcelCsvSheets = "first"
	ExcelCsvSheetsAll   ExcelCsvSheets = "all"
)

func ExcelCsvSheetModes() []ExcelCsvSheets {
	return []ExcelCsvSheets{ExcelCsvSheetsFirst, ExcelCsvSheetsAll}
}

// ExcelCsvDelimiter: Feld delimiter (Inline-Enum). Standard ";" wie im
// deutschen Excel.
type ExcelCsvDelimiter string

const (
	ExcelCsvSemicolon ExcelCsvDelimiter = ";"
	ExcelCsvComma     ExcelCsvDelimiter = ","
)

func ExcelCsvDelimiters() []ExcelCsvDelimiter {
	return []ExcelCsvDelimiter{ExcelCsvSemicolon, ExcelCsvComma}
}

// ExcelCsvEncoding: Feld encoding (Inline-Enum). utf-8-sig schreibt eine BOM,
// an der Excel UTF-8 erkennt.
type ExcelCsvEncoding string

const (
	ExcelCsvUTF8BOM ExcelCsvEncoding = "utf-8-sig"
	ExcelCsvUTF8    ExcelCsvEncoding = "utf-8"
)

func ExcelCsvEncodings() []ExcelCsvEncoding {
	return []ExcelCsvEncoding{ExcelCsvUTF8BOM, ExcelCsvUTF8}
}

type ExcelCsvOptions struct {
	Tool      Tool                                   `json:"tool"`
	Sheets    validation.Optional[ExcelCsvSheets]    `json:"sheets,omitzero" strict:"notnull"`
	Delimiter validation.Optional[ExcelCsvDelimiter] `json:"delimiter,omitzero" strict:"notnull"`
	Encoding  validation.Optional[ExcelCsvEncoding]  `json:"encoding,omitzero" strict:"notnull"`
}

// SpreadsheetCapabilities meldet Verfügbarkeit (echte openpyxl-Rundreise),
// Optionen und Grenzen von excel-csv.
type SpreadsheetCapabilities struct {
	Available            bool                `json:"available"`
	InputExtensions      []string            `json:"inputExtensions"`
	Delimiters           []ExcelCsvDelimiter `json:"delimiters"`
	Encodings            []ExcelCsvEncoding  `json:"encodings"`
	MaxFileBytes         int64               `json:"maxFileBytes"`
	MaxUncompressedBytes int64               `json:"maxUncompressedBytes"`
	MaxCells             int64               `json:"maxCells"`
	MaxSheets            int64               `json:"maxSheets"`
	MaxOutputBytes       int64               `json:"maxOutputBytes"`
}

// ExcelCsvDetails beschreibt das einzige Ergebnis: sheetCount exportierte
// Blätter, sourceSheetCount Arbeitsblätter der Mappe, rowCount geschriebene
// Zeilen über alle Blätter, archive true bei ZIP.
type ExcelCsvDetails struct {
	SheetCount       int64 `json:"sheetCount"`
	SourceSheetCount int64 `json:"sourceSheetCount"`
	RowCount         int64 `json:"rowCount"`
	Archive          bool  `json:"archive"`
}

// ExcelCsv liefert die excel-csv-Optionen, falls gesetzt.
func (o JobOptions) ExcelCsv() (*ExcelCsvOptions, bool) {
	v, ok := o.Value.(*ExcelCsvOptions)
	return v, ok
}
