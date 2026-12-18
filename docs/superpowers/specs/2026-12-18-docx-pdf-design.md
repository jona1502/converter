# Word zu PDF

## Ziel

Neues Werkzeug `docx-pdf` („Word zu PDF“) unter `/pdf/aus-word` in der Katalogkategorie `pdf`, Aktion `convert`. Genau ein Word-Dokument (`.docx`) auswählen, ausdrücklich „PDF erstellen“ starten und das Ergebnis herunterladen. Verarbeitung serverseitig mit LibreOffice (headless) im bestehenden isolierten Konverterprozess (Go-Worker startet `converter/`, der Konverter startet `soffice.bin`). Auswählen allein lädt nichts hoch.

## Nicht-Ziele

- Kein PDF zu Word, kein `.doc` (Word 97–2003, OLE2), kein `.docm`/`.dotx`, kein ODT/RTF. `.doc` und passwortgeschützte Dokumente (ebenfalls OLE2-Container) werden mit eigener Meldung abgelehnt („als .docx speichern“ bzw. „Schutz entfernen“).
- Keine Einstellungen: Seitengröße, Ränder und Ausrichtung stammen aus dem Dokument. Keine PDF/A-Ausgabe.
- Keine Makros, keine verknüpften Dateien, keine Netzwerkzugriffe: verknüpfte Bilder, Felder wie `INCLUDETEXT`/`INCLUDEPICTURE`, Unterdokumente und OLE-Verknüpfungen bleiben leer bzw. zeigen ihren gespeicherten Platzhalter.
- Keine Layouttreue wie in Microsoft Word: LibreOffice rendert DOCX eigenständig. Fehlende Schriften werden durch metrisch kompatible ersetzt (Liberation für Arial/Times New Roman/Courier New, Carlito für Calibri, Caladea für Cambria, sonst DejaVu). Zeilen- und Seitenumbrüche können abweichen.

## Optionen

`{"tool":"docx-pdf"}`, keine weiteren Felder; unbekannte Felder lehnt die strikte Dekodierung der API ab (`422 invalid-request`, Feldcode `unknown-field`), wie bei allen Werkzeugen.

Ergebnis: eine PDF (`application/pdf`, `<Stamm>.pdf`), Fallback-Stamm `dokument`. Details: `{ "pageCount": <n> }`. Fortschritt: nur `encode` ohne Zähler (LibreOffice meldet keinen Fortschritt).

## Grenzen

| Grenze | Wert | Variable (`CONVERTER_…`) |
| --- | --- | --- |
| Eingabegröße | 20 MiB (20 971 520 Byte) | `DOCX_MAX_INPUT_BYTES` |
| Entpackte Größe aller ZIP-Einträge (deklariert, beim Lesen erzwungen) | 200 MiB (209 715 200 Byte) | `DOCX_MAX_UNCOMPRESSED_BYTES` |
| ZIP-Einträge | 10 000 | fest |
| PDF-Ausgabe | 50 MiB (52 428 800 Byte) | `DOCX_MAX_OUTPUT_BYTES` |
| Seiten im Ergebnis | 500 | `DOCX_MAX_PAGES` |
| Laufzeit | 180 s | `DOCX_TIMEOUT_SECONDS` |
| Adressraum je Prozess | 2 GiB | `DOCX_MEMORY_BYTES` |

Fehlercodes: `.doc` `unsupported-type`, verschlüsselt `encrypted`, beschädigt oder kein Word-Paket (`word/document.xml` fehlt, DTD) `parse-failed`, Grenzen der Eingabe (Größe, entpackt, Einträge) `file-too-large`, zu große PDF oder zu viele Seiten `result-too-large`, LibreOffice scheitert `encode-failed`, Zeitlimit `timeout`.

## Sicherheit

LibreOffice ist ein großer, nativer Parser mit vielen Wegen, beim Laden weitere Dateien zu öffnen. Schutzmaßnahmen, in dieser Reihenfolge:

1. **Go (Annahme):** Endung `.docx`, ZIP-Signatur, Zentralverzeichnis mit `archive/zip` lesbar, höchstens 10 000 Einträge, deklarierte entpackte Größe ≤ Grenze, nur Store/Deflate, keine doppelten oder verschlüsselten Einträge, `[Content_Types].xml` und `word/document.xml` vorhanden. OLE2-Dateien (`.doc`, passwortgeschützte `.docx`) werden mit eigener Meldung abgelehnt.
2. **Konverter vor LibreOffice:** dieselben ZIP-Prüfungen erneut (gemeinsam mit Excel zu CSV in `processing/ooxml.py`); jeder Eintrag wird gestreamt entpackt und auf `<!DOCTYPE`/`<!ENTITY` geprüft. DOCX enthält nie DTDs.
3. **Seccomp (wie alle Konverter, eine Ausnahme):** LibreOffice legt beim Start zwingend eine Instanz-Pipe an (`socket(AF_UNIX)`, `bind`, `listen`). Nur für `docx-pdf` erlaubt der Filter deshalb `socket` mit Adressfamilie `AF_UNIX`. `connect`, `sendto`, `sendmsg`, `sendmmsg`, `socketpair` und `io_uring_setup` bleiben gesperrt; ein solcher Socket erreicht keinen anderen Prozess und keinen Dienst. Alle anderen Werkzeuge behalten den unveränderten Filter. Die Probe nutzt dieselbe Ausnahme, weil sie LibreOffice mit einer eingebauten Fixture prüft.
4. **Landlock (nur `soffice.bin`):** zwischen `fork` und `exec` sperrt der Konverter den Kindprozess auf: lesen und ausführen unter `/usr`, `/etc`, `/lib`, `/lib64`, `/var/cache/fontconfig`, `/dev/null`, `/dev/urandom` und `/proc/<eigene PID>`; alle Rechte nur im privaten Arbeitsverzeichnis; in `/tmp` nur Unix-Sockets anlegen (dort legt LibreOffice die Instanz-Pipe fest an). Das Speicherverzeichnis mit fremden Aufträgen, `/proc` des Go-Workers (Umgebung mit Secrets) und alle übrigen Pfade sind unerreichbar, gleich über welche Dokumentfunktion LibreOffice eine Datei öffnen will. Ab Landlock-ABI 6 zusätzlich keine abstrakten Unix-Sockets und keine Signale nach außen. Ohne Landlock (Kernel < 5.13 oder Seccomp-Profil des Containers verbietet die Aufrufe) scheitert die Probe und das Werkzeug ist nicht verfügbar (geschlossen fehlschlagen).
5. **LibreOffice-Profil:** frisches Benutzerprofil je Auftrag im Arbeitsverzeichnis mit Makrosicherheit „sehr hoch“, deaktivierter Makroausführung, `BlockUntrustedRefererLinks` und Verknüpfungsaktualisierung „nie“ (zusätzliche Schicht unter Landlock). Importfilter fest `MS Word 2007 XML` (keine Formaterkennung am Inhalt), Export `writer_pdf_Export`.
6. **Prozess:** feste Argumente ohne Shell, leere Umgebung bis auf `HOME`/`TMPDIR` (Arbeitsverzeichnis) und `LC_ALL`, Parent-Death-Signal, RLIMITs der Sandbox (Adressraum 2 GiB, CPU, Dateigröße, 64 Dateideskriptoren) und Zeitlimit.

Arbeitsverzeichnis: `/tmp/docx-pdf-<PID>-…` (0700) mit Kopie der Eingabe, Profil und Ausgabe. Der Konverter löscht es im `finally`; Reste nach einem Absturz (SIGKILL beim Zeitlimit) entfernt der nächste Lauf, sobald der Prozess mit dieser PID nicht mehr lebt. Die Instanz-Pipe in `/tmp` kann `soffice.bin` wegen Landlock selbst nicht löschen; das übernimmt der Konverter nach jedem Start (auch nach dem Neustart mit Code 81, den LibreOffice beim ersten Start mit neuem Profil auslöst). Der Worker-Container erhält dafür 192 MiB tmpfs unter `/tmp` (Eingabe 20 MiB + PDF 50 MiB + Profil, bei `WORKER_CONCURRENCY` 1).

## Abhängigkeiten

Debian-Pakete `libreoffice-writer-nogui` (MPL-2.0) sowie die Schriften `fonts-liberation2`, `fonts-crosextra-carlito`, `fonts-crosextra-caladea` (OFL-1.1/Apache-2.0) und `fonts-dejavu-core`, in Konverter- und Worker-Image. Das Worker-Image wird dadurch um etwa 540 MB größer. Seitenzählung mit pikepdf (bereits vorhanden).

## Technische Integration

Werkzeug `docx-pdf`, Eingabeformat `docx`, ein Ergebnis. Datenbank-Constraints additiv in Migration `0013_docx_pdf.sql`. Capabilities: `docxPdf` mit `available` (echte Rundreise in der Probe: eingebaute Fixture-DOCX durch LibreOffice unter Seccomp und Landlock), `inputExtensions`, `maxFileBytes`, `maxUncompressedBytes`, `maxOutputBytes`, `maxPages`. Frontend: Seite, Komponente, Hook, Hilfsmodul (lokale Prüfung: Größe, Endung, ZIP-Signatur; OLE2 mit eigener Meldung), Schnellstart erkennt `.docx` an ZIP-Signatur plus Endung.

## Nachweise

Python: Rundreise mit echter DOCX (Text, Umlaute, Tabelle, Seitenzahl), mehrseitig, Grenzen (Eingabe, entpackt, Seiten, Ausgabe), OLE2/verschlüsselt, beschädigt, DTD, fehlendes `word/document.xml`; präparierte DOCX mit `INCLUDETEXT`, `INCLUDEPICTURE`, extern verknüpftem Bild und Unterdokument auf eine lesbare Geheimdatei: kein Geheimnis im PDF; Landlock-Test (Kindprozess kann Datei außerhalb nicht lesen); Seccomp-Test (`AF_UNIX` erlaubt, `AF_INET` und `connect` gesperrt). Go: Optionen, Namen, Annahme inklusive `.doc`-Ablehnung, Capabilities, Details, Protokoll, Migration, Integration Go → Python. Frontend: lokale Prüfung, Katalog, Schnellstart; E2E mit Mock-API.
