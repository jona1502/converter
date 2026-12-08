package converter

import (
	"encoding/json"
	"errors"

	"miconverter/server/internal/apitypes"
)

// isExcelCsv: options.tool ist excel-csv (Optionen sind bereits geprüft).
func (r Request) isExcelCsv() bool {
	var head struct {
		Tool string `json:"tool"`
	}
	return json.Unmarshal(r.Options, &head) == nil && head.Tool == "excel-csv"
}

// defaultSpreadsheetLimits ergänzt fehlende Excel-Grenzen (Tests ohne volle
// Konfiguration) mit den Startwerten aus DefaultLimits.
func defaultSpreadsheetLimits(l *Limits) {
	d := DefaultLimits()
	for _, pair := range []struct{ value, fallback *int64 }{
		{&l.SpreadsheetMaxInputBytes, &d.SpreadsheetMaxInputBytes},
		{&l.SpreadsheetMaxUncompressedBytes, &d.SpreadsheetMaxUncompressedBytes},
		{&l.SpreadsheetMaxCells, &d.SpreadsheetMaxCells},
		{&l.SpreadsheetMaxSheets, &d.SpreadsheetMaxSheets},
		{&l.SpreadsheetMaxOutputBytes, &d.SpreadsheetMaxOutputBytes},
	} {
		if *pair.value == 0 {
			*pair.value = *pair.fallback
		}
	}
}

// ValidateExcelCsvDetails prüft details des einzigen excel-csv-Ergebnisses:
// exportierte Blätter bis zur Blattgrenze, nie mehr als die Mappe hat, und
// höchstens so viele Zeilen wie Zellen erlaubt sind.
func ValidateExcelCsvDetails(raw []byte, limits Limits) (json.RawMessage, error) {
	if len(raw) > MaxDetailsBytes {
		return nil, detailsErr(errors.New("zu groß"))
	}
	o, err := parseObject(raw, []string{"sheetCount", "sourceSheetCount", "rowCount", "archive"}, nil)
	if err != nil {
		return nil, detailsErr(err)
	}
	var d apitypes.ExcelCsvDetails
	if d.SheetCount, err = o.integer("sheetCount", 1, limits.SpreadsheetMaxSheets); err != nil {
		return nil, detailsErr(err)
	}
	if d.SourceSheetCount, err = o.integer("sourceSheetCount", d.SheetCount, limits.SpreadsheetMaxSheets); err != nil {
		return nil, detailsErr(err)
	}
	if d.RowCount, err = o.integer("rowCount", 0, limits.SpreadsheetMaxCells); err != nil {
		return nil, detailsErr(err)
	}
	if d.Archive, err = o.boolean("archive"); err != nil {
		return nil, detailsErr(err)
	}
	if !d.Archive && d.SheetCount != 1 {
		return nil, detailsErr(errors.New("mehrere Blätter ohne Archiv"))
	}
	return json.Marshal(d)
}

// SpreadsheetReport ist durch eine echte openpyxl-Rundreise bestätigt. Fehlt
// der Abschnitt (älterer Bericht), gilt das Werkzeug als nicht verfügbar.
type SpreadsheetReport struct {
	Available bool `json:"available"`
}

func decodeSpreadsheet(o object) (SpreadsheetReport, error) {
	raw, present := o["spreadsheet"]
	if !present {
		return SpreadsheetReport{}, nil
	}
	m, err := parseObject(raw, []string{"available"}, nil)
	if err != nil {
		return SpreadsheetReport{}, err
	}
	available, err := m.boolean("available")
	return SpreadsheetReport{Available: available}, err
}
