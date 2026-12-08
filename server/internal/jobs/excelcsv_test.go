package jobs

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"testing"
)

// workbookZip baut einen minimalen OOXML-Container mit den angegebenen Einträgen.
func workbookZip(t *testing.T, entries map[string][]byte, method uint16) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for name, body := range entries {
		f, err := w.CreateHeader(&zip.FileHeader{Name: name, Method: method})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func validWorkbook(t *testing.T) []byte {
	return workbookZip(t, map[string][]byte{
		"[Content_Types].xml": []byte("<Types/>"),
		"xl/workbook.xml":     []byte("<workbook/>"),
	}, zip.Deflate)
}

func TestValidateWorkbookAcceptsOOXMLPackages(t *testing.T) {
	data := validWorkbook(t)
	if err := ValidateWorkbook(bytes.NewReader(data), int64(len(data)), 1<<20); err != nil {
		t.Fatal(err)
	}
}

func TestValidateWorkbookRejections(t *testing.T) {
	ole := append([]byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}, make([]byte, 512)...)
	encrypted := append(append([]byte{}, ole...), utf16le("EncryptionInfo")...)
	bomb := workbookZip(t, map[string][]byte{"[Content_Types].xml": []byte("<Types/>"), "big": make([]byte, 5_000_000)}, zip.Deflate)
	many := map[string][]byte{"[Content_Types].xml": []byte("<Types/>")}
	for i := range MaxWorkbookEntries {
		many[string(rune('a'+i%26))+string(rune(i))] = nil
	}
	cases := map[string]struct {
		data []byte
		want error
	}{
		"xls":                {ole, ErrWorkbookLegacy},
		"passwortgeschützt":  {encrypted, ErrWorkbookEncrypted},
		"kein ZIP":           {[]byte("Name;Wert\nA;1\n"), ErrWorkbookInvalid},
		"kaputtes ZIP":       {[]byte("PK\x03\x04kaputt-und-ohne-verzeichnis"), ErrWorkbookInvalid},
		"ohne Content-Types": {workbookZip(t, map[string][]byte{"xl/workbook.xml": nil}, zip.Deflate), ErrWorkbookInvalid},
		"ZIP-Bombe":          {bomb, ErrWorkbookLimit},
		"zu viele Einträge":  {workbookZip(t, many, zip.Store), ErrWorkbookLimit},
		"zu kurz":            {[]byte("PK"), ErrWorkbookInvalid},
	}
	for name, tc := range cases {
		err := ValidateWorkbook(bytes.NewReader(tc.data), int64(len(tc.data)), 1_000_000)
		if !errors.Is(err, tc.want) {
			t.Errorf("%s: %v, erwartet %v", name, err, tc.want)
		}
	}
}

func TestValidateWorkbookRejectsEncryptedEntriesAndOtherMethods(t *testing.T) {
	data := validWorkbook(t)
	// Bit 0 der Flags im Zentralverzeichnis setzen (verschlüsselter Eintrag).
	flagged := bytes.Clone(data)
	central := bytes.LastIndex(flagged, []byte("PK\x01\x02"))
	flagged[central+8] |= 0x1
	if err := ValidateWorkbook(bytes.NewReader(flagged), int64(len(flagged)), 1<<20); !errors.Is(err, ErrWorkbookEncrypted) {
		t.Errorf("verschlüsselter Eintrag: %v", err)
	}
	other := bytes.Clone(data)
	central = bytes.LastIndex(other, []byte("PK\x01\x02"))
	other[central+10] = 12 // bzip2
	if err := ValidateWorkbook(bytes.NewReader(other), int64(len(other)), 1<<20); err == nil {
		t.Error("bzip2 akzeptiert")
	}
}

func TestWorkbookFormatAndNames(t *testing.T) {
	for name, want := range map[string]string{"a.xlsx": "xlsx", "B.XLSM": "xlsm", "c.xls": "", "d.csv": "", "xlsx": ""} {
		if got := WorkbookFormat(name); got != want {
			t.Errorf("WorkbookFormat(%q) = %q", name, got)
		}
	}
	if got := ExcelCsvDownloadName("Umsatz 2026.xlsx", false); got != "Umsatz 2026.csv" {
		t.Error(got)
	}
	if got := ExcelCsvDownloadName("Umsatz 2026.xlsm", true); got != "Umsatz 2026-csv.zip" {
		t.Error(got)
	}
	if got := ExcelCsvDownloadName("", false); got != "tabelle.csv" {
		t.Error(got)
	}
}

func TestExcelCsvRowFollowsSheetSelection(t *testing.T) {
	csv, err := excelCsvRow("Liste.xlsx", json.RawMessage(`{"tool":"excel-csv","sheets":"first"}`))
	if err != nil || csv.mime != CSVMIME || csv.name != "Liste.csv" {
		t.Fatalf("%+v %v", csv, err)
	}
	archive, err := excelCsvRow("Liste.xlsx", json.RawMessage(`{"tool":"excel-csv","sheets":"all"}`))
	if err != nil || archive.mime != ZIPMIME || archive.name != "Liste-csv.zip" {
		t.Fatalf("%+v %v", archive, err)
	}
	if _, err := excelCsvRow("Liste.xlsx", json.RawMessage(`{"tool":"excel-csv"}`)); err == nil {
		t.Fatal("fehlende Blattauswahl akzeptiert")
	}
	rows, err := Upload{Tool: "excel-csv", Options: json.RawMessage(`{"sheets":"all","tool":"excel-csv"}`)}.resultRows("x.xlsx")
	if err != nil || len(rows) != 1 || rows[0].mime != ZIPMIME {
		t.Fatalf("%+v %v", rows, err)
	}
}

func TestRuntimeConfigDefaultsSpreadsheetBudget(t *testing.T) {
	if got := (RuntimeConfig{}).withDefaults().SpreadsheetMaxOutputBytes; got != 104_857_600 {
		t.Fatalf("%d", got)
	}
}
