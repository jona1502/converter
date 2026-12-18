package jobs

import (
	"archive/zip"
	"bytes"
	"errors"
	"strings"
	"testing"
)

func validDocx(t *testing.T) []byte {
	return workbookZip(t, map[string][]byte{
		"[Content_Types].xml": []byte("<Types/>"),
		"word/document.xml":   []byte("<w:document/>"),
	}, zip.Deflate)
}

func TestValidateWordDocumentAcceptsDocx(t *testing.T) {
	data := validDocx(t)
	if err := ValidateWordDocument(bytes.NewReader(data), int64(len(data)), 1<<20); err != nil {
		t.Fatal(err)
	}
}

func TestValidateWordDocumentRejections(t *testing.T) {
	ole := append([]byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}, make([]byte, 512)...)
	encrypted := append(append([]byte{}, ole...), utf16le("EncryptionInfo")...)
	bomb := workbookZip(t, map[string][]byte{"[Content_Types].xml": []byte("<Types/>"), "word/document.xml": nil, "big": make([]byte, 5_000_000)}, zip.Deflate)
	many := map[string][]byte{"[Content_Types].xml": []byte("<Types/>"), "word/document.xml": nil}
	for i := range MaxWorkbookEntries {
		many[string(rune('a'+i%26))+string(rune(i))] = nil
	}
	cases := map[string]struct {
		data []byte
		want error
	}{
		"doc":                  {ole, ErrWorkbookLegacy},
		"passwortgeschützt":    {encrypted, ErrWorkbookEncrypted},
		"kein ZIP":             {[]byte("Hallo Welt\n"), ErrWorkbookInvalid},
		"kaputtes ZIP":         {[]byte("PK\x03\x04kaputt-und-ohne-verzeichnis"), ErrWorkbookInvalid},
		"zu kurz":              {[]byte("PK"), ErrWorkbookInvalid},
		"ohne document.xml":    {workbookZip(t, map[string][]byte{"[Content_Types].xml": []byte("<Types/>"), "word/styles.xml": nil}, zip.Deflate), ErrWorkbookInvalid},
		"ohne Content-Types":   {workbookZip(t, map[string][]byte{"word/document.xml": nil}, zip.Deflate), ErrWorkbookInvalid},
		"xlsx statt docx":      {validWorkbook(t), ErrWorkbookInvalid},
		"deklarierte Größe":    {bomb, ErrWorkbookLimit},
		"zu viele Einträge":    {workbookZip(t, many, zip.Store), ErrWorkbookLimit},
		"Dokument in Ordner":   {workbookZip(t, map[string][]byte{"[Content_Types].xml": nil, "x/word/document.xml": nil}, zip.Deflate), ErrWorkbookInvalid},
		"Großschreibung Datei": {workbookZip(t, map[string][]byte{"[Content_Types].xml": nil, "Word/Document.xml": nil}, zip.Deflate), ErrWorkbookInvalid},
	}
	for name, tc := range cases {
		err := ValidateWordDocument(bytes.NewReader(tc.data), int64(len(tc.data)), 1_000_000)
		if !errors.Is(err, tc.want) {
			t.Errorf("%s: %v, erwartet %v", name, err, tc.want)
		}
	}
}

func TestValidateWordDocumentRejectsEncryptedEntries(t *testing.T) {
	flagged := validDocx(t)
	central := bytes.LastIndex(flagged, []byte("PK\x01\x02"))
	flagged[central+8] |= 0x1
	if err := ValidateWordDocument(bytes.NewReader(flagged), int64(len(flagged)), 1<<20); !errors.Is(err, ErrWorkbookEncrypted) {
		t.Errorf("verschlüsselter Eintrag: %v", err)
	}
}

func TestDocumentFormat(t *testing.T) {
	for name, want := range map[string]string{"a.docx": "docx", "B.DOCX": "docx", "c.doc": "", "d.docm": "", "e.dotx": "", "f.xlsx": "", "docx": "", "g.docx.txt": "", "": ""} {
		if got := DocumentFormat(name); got != want {
			t.Errorf("DocumentFormat(%q) = %q, erwartet %q", name, got, want)
		}
	}
}

func TestDocxPdfDownloadName(t *testing.T) {
	for name, want := range map[string]string{
		"Bericht 2026.docx": "Bericht 2026.pdf",
		"Bericht.DOCX":      "Bericht.pdf",
		"":                  "dokument.pdf",
	} {
		if got := DocxPdfDownloadName(name); got != want {
			t.Errorf("DocxPdfDownloadName(%q) = %q, erwartet %q", name, got, want)
		}
	}
	if got := DocxPdfDownloadName("a/b\\c.docx"); strings.ContainsAny(got, `/\`) || !strings.HasSuffix(got, ".pdf") {
		t.Errorf("Pfadtrenner im Namen: %q", got)
	}
}

func TestDocxPdfResultRow(t *testing.T) {
	rows, err := Upload{Tool: "docx-pdf"}.resultRows("Vertrag.docx")
	if err != nil || len(rows) != 1 || rows[0].mime != "application/pdf" || rows[0].name != "Vertrag.pdf" || rows[0].ordinal != 0 {
		t.Fatalf("%+v %v", rows, err)
	}
	rows, err = Upload{Tool: "docx-pdf"}.resultRows("")
	if err != nil || len(rows) != 1 || rows[0].name != "dokument.pdf" {
		t.Fatalf("Fallback: %+v %v", rows, err)
	}
}

func TestRuntimeConfigDefaultsDocx(t *testing.T) {
	c := (RuntimeConfig{}).withDefaults()
	if c.DocxMaxOutputBytes != 52_428_800 || c.DocxTimeout.Seconds() != 180 {
		t.Fatalf("%d %v", c.DocxMaxOutputBytes, c.DocxTimeout)
	}
	if got := DefaultRuntimeConfig(); got.DocxMaxOutputBytes != 52_428_800 || got.DocxTimeout.Seconds() != 180 {
		t.Fatalf("%+v", got)
	}
	long := RuntimeConfig{DocxTimeout: 1000 * 1e9}.withDefaults()
	if long.staleGrace().Seconds() != 1010 {
		t.Fatalf("staleGrace berücksichtigt DocxTimeout nicht: %v", long.staleGrace())
	}
}
