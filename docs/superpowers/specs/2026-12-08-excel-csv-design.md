# Excel zu CSV

## Ziel

Neues Werkzeug `excel-csv` („Excel zu CSV“) unter `/daten/excel-csv` in der neuen Katalogkategorie `daten` („Daten“), Aktion `convert`. Genau eine Excel-Arbeitsmappe (`.xlsx`, `.xlsm`) auswählen, Tabellenblätter, Trennzeichen und Kodierung festlegen, ausdrücklich „CSV erstellen“ starten und das Ergebnis herunterladen. Verarbeitung serverseitig im bestehenden isolierten Konverterprozess (Go-Worker startet `converter/`); Auswählen allein lädt nichts hoch.

## Nicht-Ziele

- Kein CSV zu Excel (spätere Richtung, eigenes Werkzeug).
- Keine Formelauswertung: Es werden ausschließlich die in der Datei gespeicherten Ergebniswerte gelesen (`openpyxl`, `data_only=True`). Formeln ohne gespeicherten Wert ergeben eine leere Zelle.
- Keine Makros: VBA-Projekte in `.xlsm` werden weder geladen noch ausgeführt; `.xlsm` wird nur als Daten gelesen.
- Kein altes Binärformat `.xls` (BIFF/OLE2) und keine passwortgeschützten Arbeitsmappen (ebenfalls OLE2-Container). Beide werden mit einer klaren deutschen Meldung abgelehnt („als .xlsx speichern“ bzw. „Schutz entfernen“).
- Keine Zahlenformate, keine Gebietsschema-Formatierung: Zahlen werden als Rohwerte mit Punkt als Dezimaltrennzeichen geschrieben (`0.25`, nicht `25 %` oder `0,25`). Keine Übernahme von Formatierung, Kommentaren, Diagrammen oder Bildern. Verbundene Zellen: Wert nur in der linken oberen Zelle.
- Keine Neutralisierung von „CSV-Injection“: Textzellen, die mit `=`, `+`, `-` oder `@` beginnen, werden unverändert geschrieben (Daten bleiben unverfälscht). Hinweis in der Oberfläche.

## Optionen

`{"tool":"excel-csv", "sheets":"first|all", "delimiter":";|,", "encoding":"utf-8-sig|utf-8"}`, alle optional außer `tool`.

| Option | Werte | Standard | Begründung |
| --- | --- | --- | --- |
| `sheets` | `first`, `all` | `first` | `first` = erstes Arbeitsblatt in Mappenreihenfolge (Diagrammblätter zählen nicht). Bewusst keine Auswahl nach Name/Index, um Oberfläche und Vertrag einfach zu halten. |
| `delimiter` | `;`, `,` | `;` | Deutsches Excel verwendet `;` als Listentrennzeichen; so öffnet ein Doppelklick die Datei spaltenrichtig. `,` für internationale Werkzeuge. |
| `encoding` | `utf-8-sig`, `utf-8` | `utf-8-sig` | Mit BOM erkennt Excel UTF-8 (Umlaute); ohne BOM für Skripte und Unix-Werkzeuge. |

Ergebnisform steht bei der Annahme fest (Name und Medientyp): `first` ergibt **eine CSV** (`text/csv`, `<Stamm>.csv`), `all` ergibt **immer ein ZIP** (`application/zip`, `<Stamm>-csv.zip`) mit einer CSV je Arbeitsblatt, auch wenn die Mappe nur ein Blatt hat. Fallback-Stamm `tabelle`.

Dateinamen im ZIP: Blattname normalisiert (NFC), alles außer Buchstaben, Ziffern, Leerzeichen, `-`, `_`, `.`, `(`, `)` wird `_`, Punkte/Leerzeichen am Rand entfernt, höchstens 80 Zeichen, reservierte Windows-Namen (`CON`, `NUL`, `COM1` …) erhalten ein `_` davor, leer ergibt `tabelle-<n>`; Kollisionen (ohne Groß-/Kleinschreibung) erhalten `-2`, `-3` ….

CSV-Format: RFC 4180 (`\r\n`, Anführungszeichen nur wenn nötig), Rechteck aus dem tatsächlich belegten Bereich (Zeilen auf die breiteste Zeile aufgefüllt, leere Zeilen und Spalten am Ende entfernt; vorangestellte leere Zeilen/Spalten bleiben, damit Zellbezüge erkennbar bleiben). Werte: Text unverändert; ganze Zahlen ohne Nachkommastellen; Gleitkommazahlen in kürzester verlustfreier Darstellung; Wahrheitswerte `TRUE`/`FALSE`; Datum `YYYY-MM-DD`, Datum mit Uhrzeit `YYYY-MM-DDTHH:MM:SS` (ISO 8601), Uhrzeit `HH:MM:SS`, Zeitdauer `[-]H:MM:SS`; Fehlerwerte wie `#DIV/0!` als Text. Ein leeres Blatt ergibt eine CSV mit einer leeren Zeile (ein Ergebnis darf nie 0 Byte groß sein).

Details des Ergebnisses: `{ "sheetCount", "sourceSheetCount", "rowCount", "archive" }`. Fortschritt: `encode` mit `current`/`total` in Blättern.

## Grenzen

| Grenze | Wert | Variable (`CONVERTER_…`) |
| --- | --- | --- |
| Eingabegröße | 20 MiB (20 971 520 Byte) | `SPREADSHEET_MAX_INPUT_BYTES` |
| Entpackte Größe aller ZIP-Einträge (deklariert, wird beim Lesen erzwungen) | 200 MiB (209 715 200 Byte) | `SPREADSHEET_MAX_UNCOMPRESSED_BYTES` |
| Zellen (Ausgaberaster über alle Blätter) | 1 000 000 | `SPREADSHEET_MAX_CELLS` |
| Arbeitsblätter | 100 | `SPREADSHEET_MAX_SHEETS` |
| Ergebnisgröße (entpackt gezählt, auch im ZIP) | 100 MiB (104 857 600 Byte) | `SPREADSHEET_MAX_OUTPUT_BYTES` |
| ZIP-Einträge | 10 000 | fest |
| Zeilen / Spalten je Blatt | 1 048 576 / 16 384 (Excel-Grenzen) | fest |
| Laufzeit | 120 s | bestehend `IMAGE_TIMEOUT_SECONDS` (Standardzeit) |

Fehlercodes: beschädigt oder kein gültiges Arbeitsmappen-ZIP `parse-failed`, verschlüsselt `encrypted`, Grenzen der Eingabe (entpackt, Blätter) `file-too-large`, zu viele Zellen oder zu große Ausgabe `result-too-large`, kein Arbeitsblatt `parse-failed`.

## Sicherheit

Eine `.xlsx` ist ein ZIP mit XML-Teilen. Schutzmaßnahmen, in dieser Reihenfolge:

1. **Go (Annahme):** Endung `.xlsx`/`.xlsm`, ZIP-Signatur, Zentralverzeichnis mit `archive/zip` lesbar, höchstens 10 000 Einträge, deklarierte entpackte Größe ≤ Grenze, `[Content_Types].xml` vorhanden (den Pfad der Mappe bestimmt erst openpyxl über die Beziehungen), keine verschlüsselten Einträge. OLE2-Dateien (`.xls`, passwortgeschützte `.xlsx`) werden mit eigener Meldung abgelehnt.
2. **Konverter vor openpyxl:** dieselben ZIP-Prüfungen erneut (nur Kompressionsverfahren stored/deflate, keine doppelten Namen); jeder Eintrag wird gestreamt entpackt und auf `<!DOCTYPE`/`<!ENTITY` (UTF-8 und UTF-16) geprüft. XLSX enthält nie DTDs; damit sind Entity-Expansion („billion laughs“) und externe Entitäten ausgeschlossen, unabhängig vom XML-Parser. Python's `zipfile` liest nie mehr als die deklarierte Größe, die Summenprüfung ist daher bindend.
3. **openpyxl:** `read_only=True` (streamend), `data_only=True` (keine Formeln), `keep_vba=False`, `keep_links=False` (keine externen Verknüpfungen). `defusedxml` ist installiert; openpyxl nutzt es dann für seine XML-Parser. Die deklarierte Blattgröße (`<dimension>`) wird ignoriert (`reset_dimensions`), Zeilen und Zellen werden beim Lesen gezählt und vor dem Schreiben begrenzt (zwei Durchläufe: messen, dann schreiben).
4. **Sandbox:** wie alle Konverter (Seccomp ohne Netzwerk, 1 GiB Adressraum, CPU- und Dateigrößenlimit, Timeout). Import von openpyxl erst nach `sandbox.isolate`.

## Abhängigkeiten

`openpyxl` (MIT) mit `et-xmlfile` (MIT) und `defusedxml` (PSF-2.0), reine Python-Pakete ohne native Bibliotheken.

## Technische Integration

Werkzeug `excel-csv`, Eingabeformate `xlsx` und `xlsm`, ein Ergebnis. Datenbank-Constraints additiv in Migration `0012_excel_csv.sql`. Weil der Migrator lückenlose Versionen verlangt und Version 0011 auf einem parallelen Zweig (Video-Werkzeug) vergeben ist, enthält dieser Zweig einen leeren Platzhalter `0011_reserved.sql`, der beim Zusammenführen durch die echte 0011 ersetzt wird; die Werkzeugliste in 0012 muss dabei um das Video-Werkzeug ergänzt werden. Capabilities: `spreadsheet` mit Verfügbarkeit (echte Rundreise-Probe: Mappe mit openpyxl erzeugen und durch die Pipeline schicken), Optionen und Grenzen. Frontend: neue Kategorie „Daten“, Seite, Komponente, Hook, Hilfsmodul, Schnellstart erkennt `.xlsx`/`.xlsm` an ZIP-Signatur plus Endung.

## Nachweise

Python: Rundreisen mit echten Mappen (Typen, Datum, Formeln mit/ohne gespeicherten Wert, mehrere Blätter, Namenskollisionen), Grenzen, ZIP-Bomben-Deklaration, DTD-Ablehnung, beschädigte und verschlüsselte Dateien. Go: Optionsvalidierung, Namen, Annahme inklusive `.xls`-Ablehnung, Capabilities, Details, Protokoll, Migration. Frontend: Einstellungen, lokale Prüfung, Katalog, Schnellstart; E2E mit Mock-API.
