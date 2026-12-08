package converter

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"
)

// twoSheetWorkbook baut eine kleine, gültige XLSX-Mappe mit zwei Arbeitsblättern
// (Inline-Strings, Zahlen und eine Formel mit gespeichertem Wert) ohne openpyxl.
func twoSheetWorkbook(t *testing.T) []byte {
	t.Helper()
	parts := []struct{ name, body string }{
		{"[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
			`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
			`<Default Extension="xml" ContentType="application/xml"/>` +
			`<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
			`<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
			`<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
			`</Types>`},
		{"_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
			`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
			`</Relationships>`},
		{"xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
			`xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
			`<sheet name="Umsatz" sheetId="1" r:id="rId1"/><sheet name="Kosten" sheetId="2" r:id="rId2"/></sheets></workbook>`},
		{"xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
			`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
			`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>` +
			`</Relationships>`},
		{"xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
			`<row r="1"><c r="A1" t="inlineStr"><is><t>Stadt</t></is></c><c r="B1" t="inlineStr"><is><t>Betrag</t></is></c></row>` +
			`<row r="2"><c r="A2" t="inlineStr"><is><t>Köln; Mitte</t></is></c><c r="B2"><v>12.5</v></c></row>` +
			`<row r="3"><c r="A3" t="inlineStr"><is><t>Summe</t></is></c><c r="B3"><f>SUM(B2:B2)</f><v>12.5</v></c></row>` +
			`</sheetData></worksheet>`},
		{"xl/worksheets/sheet2.xml", `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
			`<row r="1"><c r="A1"><v>1</v></c><c r="B1" t="b"><v>1</v></c></row>` +
			`</sheetData></worksheet>`},
	}
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, part := range parts {
		f, err := w.Create(part.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write([]byte(part.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestRealPythonExcelCsvPipeline(t *testing.T) {
	r := realRunner(t)
	report, err := r.Probe(context.Background())
	if err != nil || !report.Spreadsheet.Available {
		t.Fatalf("probe=%+v err=%v", report, err)
	}
	for _, tc := range []struct {
		name, options, details string
		check                  func(t *testing.T, data []byte)
	}{
		{"first", `{"delimiter":";","encoding":"utf-8-sig","sheets":"first","tool":"excel-csv"}`,
			`{"sheetCount":1,"sourceSheetCount":2,"rowCount":3,"archive":false}`,
			func(t *testing.T, data []byte) {
				want := "\ufeffStadt;Betrag\r\n\"Köln; Mitte\";12.5\r\nSumme;12.5\r\n"
				if string(data) != want {
					t.Fatalf("CSV = %q", data)
				}
			}},
		{"all", `{"delimiter":",","encoding":"utf-8","sheets":"all","tool":"excel-csv"}`,
			`{"sheetCount":2,"sourceSheetCount":2,"rowCount":4,"archive":true}`,
			func(t *testing.T, data []byte) {
				archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
				if err != nil || len(archive.File) != 2 || archive.File[0].Name != "Umsatz.csv" || archive.File[1].Name != "Kosten.csv" {
					t.Fatalf("Archiv: %v %v", archive, err)
				}
				file, _ := archive.File[1].Open()
				var out bytes.Buffer
				_, _ = out.ReadFrom(file)
				_ = file.Close()
				if out.String() != "1,TRUE\r\n" {
					t.Fatalf("Kosten.csv = %q", out.String())
				}
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := requestFor(t)
			req.Options = json.RawMessage(tc.options)
			req.Timeout = 60 * time.Second
			if err := os.WriteFile(req.Source, twoSheetWorkbook(t), 0o600); err != nil {
				t.Fatal(err)
			}
			var details json.RawMessage
			out, err := r.Run(context.Background(), req, func(e Event) error {
				if e.Kind == KindResult {
					details = e.Details
				}
				return nil
			})
			if err != nil || out.ErrorCode != "" || string(details) != tc.details {
				t.Fatalf("out=%+v details=%s err=%v", out, details, err)
			}
			data, err := os.ReadFile(req.Results[0].Path)
			if err != nil {
				t.Fatal(err)
			}
			tc.check(t, data)
		})
	}
}
