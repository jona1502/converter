package jobs

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"strings"
)

// Excel zu CSV (excel-csv): Erkennung und Vorprüfung der Mappe bei der
// Annahme, Ergebnisnamen und Ergebniszeile. Der Konverter prüft dieselben
// Grenzen erneut und zusätzlich den Inhalt (converter/converter/processing/
// spreadsheet/pipeline.py).

const (
	// CSVMIME ist der Medientyp einer einzelnen CSV.
	CSVMIME = "text/csv"
	// ExcelCsvFallbackBase ist der Namensstamm, wenn der Dateiname unbrauchbar ist.
	ExcelCsvFallbackBase = "tabelle"
	// MaxWorkbookEntries begrenzt die Einträge im ZIP-Container einer Mappe.
	MaxWorkbookEntries = 10_000
)

var (
	// ErrWorkbookLegacy: altes Binärformat .xls (OLE2).
	ErrWorkbookLegacy = errors.New("jobs: altes Excel-Binärformat")
	// ErrWorkbookEncrypted: passwortgeschützte Mappe (OLE2 mit EncryptionInfo) oder verschlüsselter Eintrag.
	ErrWorkbookEncrypted = errors.New("jobs: verschlüsselte Arbeitsmappe")
	// ErrWorkbookInvalid: kein lesbares Office-Open-XML-Paket.
	ErrWorkbookInvalid = errors.New("jobs: keine gültige Arbeitsmappe")
	// ErrWorkbookLimit: zu viele Einträge oder zu große entpackte Größe.
	ErrWorkbookLimit = errors.New("jobs: Arbeitsmappe überschreitet die Grenzen")
)

var (
	oleMagic       = []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}
	zipMagic       = []byte("PK\x03\x04")
	encryptionInfo = utf16le("EncryptionInfo")
)

func utf16le(s string) []byte {
	out := make([]byte, 0, 2*len(s))
	for _, c := range []byte(s) {
		out = append(out, c, 0)
	}
	return out
}

// WorkbookFormat liefert "xlsx" oder "xlsm" anhand der Endung; sonst "".
func WorkbookFormat(originalName string) string {
	switch strings.ToLower(filepath.Ext(originalName)) {
	case ".xlsx":
		return "xlsx"
	case ".xlsm":
		return "xlsm"
	}
	return ""
}

// ValidateWorkbook prüft den Container einer XLSX/XLSM-Mappe ohne zu entpacken:
// ZIP-Signatur, lesbares Zentralverzeichnis, Eintragszahl, deklarierte
// entpackte Größe, keine verschlüsselten Einträge, nur Store/Deflate und
// vorhandenes [Content_Types].xml. OLE2-Dateien ergeben ErrWorkbookLegacy
// bzw. ErrWorkbookEncrypted.
func ValidateWorkbook(r io.ReaderAt, size, maxUncompressed int64) error {
	return validateOOXML(r, size, maxUncompressed)
}

// validateOOXML prüft ein Office-Open-XML-Paket (XLSX, DOCX) wie
// ValidateWorkbook; required nennt Einträge, die zusätzlich zu
// [Content_Types].xml vorhanden sein müssen. Die Fehler gelten für Mappen und
// Word-Dokumente gleichermaßen (ErrWorkbookLegacy = altes OLE2-Binärformat).
func validateOOXML(r io.ReaderAt, size, maxUncompressed int64, required ...string) error {
	head := make([]byte, 8)
	if _, err := r.ReadAt(head, 0); err != nil {
		return ErrWorkbookInvalid
	}
	if bytes.Equal(head, oleMagic) {
		if containsAt(r, size, encryptionInfo) {
			return ErrWorkbookEncrypted
		}
		return ErrWorkbookLegacy
	}
	if !bytes.HasPrefix(head, zipMagic) {
		return ErrWorkbookInvalid
	}
	archive, err := zip.NewReader(r, size)
	if err != nil {
		return ErrWorkbookInvalid
	}
	if len(archive.File) > MaxWorkbookEntries {
		return ErrWorkbookLimit
	}
	var total uint64
	seen := make(map[string]bool, len(archive.File))
	for _, f := range archive.File {
		if f.Flags&0x1 != 0 {
			return ErrWorkbookEncrypted
		}
		if f.Method != zip.Store && f.Method != zip.Deflate {
			return ErrWorkbookInvalid
		}
		if seen[f.Name] {
			return ErrWorkbookInvalid
		}
		seen[f.Name] = true
		total += f.UncompressedSize64
		if total > uint64(maxUncompressed) {
			return ErrWorkbookLimit
		}
	}
	for _, name := range append([]string{"[Content_Types].xml"}, required...) {
		if !seen[name] {
			return ErrWorkbookInvalid
		}
	}
	return nil
}

// containsAt sucht needle in den ersten size Bytes (Eingaben sind klein und begrenzt).
func containsAt(r io.ReaderAt, size int64, needle []byte) bool {
	data, err := io.ReadAll(io.NewSectionReader(r, 0, size))
	return err == nil && bytes.Contains(data, needle)
}

// ExcelCsvDownloadName: CSV "<Stamm>.csv", Archiv "<Stamm>-csv.zip".
func ExcelCsvDownloadName(originalName string, archive bool) string {
	base := CleanBase(originalName, ExcelCsvFallbackBase)
	if archive {
		return base + "-csv.zip"
	}
	return base + ".csv"
}

// excelCsvRow erzeugt die einzige Ergebniszeile aus den kanonischen Optionen:
// sheets "all" ergibt immer ein ZIP, "first" eine CSV.
func excelCsvRow(originalName string, options json.RawMessage) (resultRow, error) {
	var opts struct {
		Sheets string `json:"sheets"`
	}
	if err := json.Unmarshal(options, &opts); err != nil {
		return resultRow{}, err
	}
	switch opts.Sheets {
	case "all":
		return resultRow{mime: ZIPMIME, name: ExcelCsvDownloadName(originalName, true)}, nil
	case "first":
		return resultRow{mime: CSVMIME, name: ExcelCsvDownloadName(originalName, false)}, nil
	}
	return resultRow{}, errors.New("jobs: excel-csv ohne gültige Blattauswahl")
}
