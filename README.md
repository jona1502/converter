# MI converter

Deutschsprachige Astro/React-Website mit Go-Backend für Bildkonvertierung, Komprimierung, Skalierung, PDF-Komprimierung, Markdown zu PDF, PDF drehen, PDF teilen, PDF zusammenführen, Bild zu PDF, PDF zu Bild, Audio- und Videokonvertierung Excel zu CSV sowie Word zu PDF. Die Website verarbeitet Dateien auf dem Server. Ein Upload beginnt erst nach einem ausdrücklichen Klick auf den Verarbeitungsbutton.

## Lokal starten

**Entwicklung:** `npm run dev` baut und startet den Compose-Stack (`npm run stack:up`) und danach Astro dev auf **http://localhost:4321**. Astro leitet `/api` an den Stack auf Port 8080 weiter; Origin `localhost:4321` ist dafür in `compose.yaml` erlaubt. Nur Frontend ohne Stack: `npm run dev:web`. Stack stoppen: `npm run stack:down` (Volumes bleiben), Logs: `npm run stack:logs`.

Voraussetzung: Docker mit Compose und laufender Linux-Container-Engine. Im Projektverzeichnis:

```sh
docker compose up -d --build --wait
```

Website: **http://localhost:8080**. Der Dienst `migrate` führt die Go-Schemamigration aus und endet erfolgreich, bevor API und Worker starten.

```sh
docker compose ps
docker compose logs --tail 50 api worker cleanup
docker compose down
```

`down` erhält die Volumes. Diese enthalten temporäre Dateien bzw. Auftragsmetadaten. Volumes nicht pauschal löschen, um Installationsprobleme zu beheben.

Compose ist für lokalen HTTP-Betrieb konfiguriert: lokale Zugangsdaten, Entwicklungssecret und Cookie ohne Secure. Für öffentliches Hosting sind individuelle Secrets, HTTPS, Secure-Cookies, erlaubte Origins und echte Betreiber-/Datenschutzhinweise erforderlich. Es erfolgt keine automatische Veröffentlichung.

## Architektur und Weg einer Datei

1. Nginx liefert den statischen Astro-Build und leitet `/api/v1/` an die Go-API weiter. Downloads sind keine öffentlichen Dateipfade.
2. Go verwaltet eine anonyme Sitzung mit HttpOnly-Cookie und CSRF-Schutz. Jeder Auftragszugriff prüft den Besitzer.
3. Nach Klick auf den Verarbeitungsbutton werden Optionen und eine Datei streamend geprüft. Auftrag und Outbox werden gemeinsam in PostgreSQL angenommen; Antwort: `202`.
4. Go-Worker beanspruchen die PostgreSQL-Outbox direkt als Queue. PostgreSQL bleibt die Quelle für Status und Wiederanlauf; Valkey verwaltet nur Ratenlimits.
5. Ein Worker beansprucht den Auftrag mit Lease. Ein separater Linux-Prozess verarbeitet ihn ohne Netzwerksockets und DB-/Broker-Secrets, mit Zeit-, Speicher- und Dateigrößenlimits.
6. Fertige Dateien werden synchronisiert und in der Datenbank veröffentlicht. Die Oberfläche fragt den Status ab und bietet autorisierte Downloads an.
7. Cleanup sperrt abgelaufene Aufträge und entfernt Dateien und Metadaten. Download- und alte Worker-Leases werden berücksichtigt.

Ein Bild oder Markdown-Dokument entspricht einem Auftrag mit einem Ergebnis. PDF-Komprimierung erzeugt drei sequenzielle Varianten; fertige Varianten sind bereits während der übrigen Verarbeitung abrufbar.

## Funktionen und Grenzen

- Bilder: statische JPEG/PNG/WebP/GIF/BMP/ICO/AVIF als Eingabe; JPEG, PNG, WebP, BMP und ICO als Ausgabe. Codecs werden mit echten Rundreisen geprüft.
- Komprimierung: Qualität für JPEG/WebP, optional kleinere Abmessungen. PNG wird verlustfrei optimiert; keine wirkungslose Qualitätsanzeige.
- Skalierung: Prozent/Zielmaße, Seitenverhältnis standardmäßig erhalten, Vergrößerung nur ausdrücklich.
- PDF: high/balanced/small mit 300/150/100-DPI-Zielen und zusätzlichen Pixelgrenzen. Jede Variante beginnt beim Original. Keine Rasterung ganzer Seiten, OCR oder Verkleinerung von Schriften. Masken, Spezialfarbräume und unsicher unterstützte Filter bleiben unverändert.
- Markdown zu PDF (`/pdf/markdown`): jeweils eine `.md`- oder `.markdown`-Datei in UTF-8, optional mit BOM. Auswahl und vollständige lokale Textprüfung laden nichts hoch; erst „PDF erstellen“ startet den Serverauftrag. Überschriften, Absätze, Listen, Zitate, Links, Tabellen und Codeblöcke erscheinen als auswählbarer Text. Einstellungen: Seitenformat (`pageSize`: `a4` oder `letter`, Standard `a4`) und Ausrichtung (`orientation`: `portrait` oder `landscape`, Standard `portrait`); unbekannte Werte oder Felder weist die API mit `invalid-options` zurück. Lange Codezeilen und Tabellenzellen werden umgebrochen, Tabellenköpfe wiederholt. Eingebettete lizenzierte Schrift für lateinisches Alphabet und deutsche Umlaute; keine vollständige CJK-/Emoji-Abdeckung. Bilder werden ausschließlich als Alternativtext ausgegeben, ohne Ressourcen zu laden; HTML wird nicht ausgeführt. Aktive Links nur für `https`, `http`, `mailto`. Kein eigenes CSS, JavaScript, Mermaid, LaTeX oder ZIP.
- PDF teilen (`/pdf/teilen`): eine PDF wird in Seitenbereiche oder in einzelne Seiten aufgeteilt. Auswahl, Signatur-, Verschlüsselungs- und Seitenzahlprüfung laufen lokal im Browser ohne Upload; erst „PDF teilen“ startet den Serverauftrag. Optionen: `mode` `ranges` mit `ranges` (z. B. `1-3,5,7-`) oder `mode` `each` (jede Seite einzeln, ohne `ranges`); unbekannte Felder, `ranges` bei `each` und fehlende oder fehlerhafte Angaben weist die API mit `invalid-options` zurück. Syntax (identisch in Browser, Go-API und Konverter, gemeinsame Testvektoren in `api/page-range-vectors.json`): einzelne Seite `5`, Bereich `1-3`, offener Bereich `7-` (bis zur letzten Seite), durch Kommas getrennt; nur ASCII-Ziffern, keine Leerzeichen, keine führenden Nullen, Seitenzahlen 1 bis 99999, höchstens 500 Bereiche und 1024 Zeichen. Bereiche dürfen sich überlappen, jeder ergibt eine eigene Teil-PDF. Ergebnis: genau ein Bereich ergibt eine PDF (`<name>-seiten-2-4.pdf`, `<name>-seite-5.pdf`, `<name>-seiten-7-ende.pdf`), mehrere Bereiche und „Jede Seite einzeln“ ergeben ein ZIP (`<name>-geteilt.zip`) mit ASCII-Dateinamen in Eingabereihenfolge (`teil-01-seiten-1-3.pdf`, `seite-01.pdf`). Liegt ein Bereich hinter der letzten Seite, scheitert der Auftrag mit `page-range-invalid`. Teil-PDFs enthalten nur die gewählten Seiten und die von ihnen erreichbaren Objekte; Lesezeichen, Formularfelder, Anhänge und Dokumentmetadaten werden nicht übernommen. Verschlüsselte, beschädigte und keine PDFs werden abgelehnt; die Schnellwahl der Startseite bietet das Werkzeug nicht an, weil es Einstellungen braucht.
- PDF zusammenführen (`/pdf/zusammenfuehren`): zwei bis zwanzig PDFs, zusammen höchstens `PDF_MAX_INPUT_BYTES` (100.000.000 Bytes). Auswahl, lokale Prüfung (Größe, PDF-Signatur) und Sortieren laden nichts hoch; erst „PDFs zusammenführen“ startet den Serverauftrag. Die Reihenfolge der Liste (Schaltflächen „Nach oben“/„Nach unten“, per Tastatur bedienbar) ist die Reihenfolge im Ergebnis `zusammengefuehrt.pdf`; jede Änderung der Liste verwirft ein vorhandenes Ergebnis und fordert die Löschung des Auftrags an. Seiten werden unverändert übernommen, höchstens 2000 Seiten und `PDF_MAX_INPUT_BYTES` Ergebnis. Verschlüsselte, beschädigte oder nur durch Reparatur lesbare PDFs werden abgelehnt (`encrypted`, `parse-failed`); Lesezeichen, Formularfelder, Dokumenteigenschaften und Signaturen der Quellen werden nicht übernommen, Signaturen werden ungültig. Optionen: nur `{"tool":"pdf-merge"}`, weitere Felder weist die API zurück. Die Dateien werden beim Upload zu einem Bündel in der einen Eingabedatei des Auftrags zusammengefasst; Details: `docs/superpowers/specs/2026-11-18-pdf-merge-design.md`.
- Bild zu PDF (`/pdf/aus-bildern`): ein oder mehrere Bilder (JPEG, PNG, WebP, GIF unbewegt, BMP; dieselben Formatprüfungen wie die Bildwerkzeuge, ohne ICO und AVIF) werden lokal geprüft, per Schaltfläche in Seitenreihenfolge gebracht und erst nach „PDF erstellen“ als ein ZIP-Bündel (nur ungepackte Einträge `001.ext`, `002.ext`, …; Eingabeformat `zip`, Werkzeug `image-pdf`) hochgeladen. Ergebnis: eine PDF, ein Bild pro Seite. Einstellungen: `pageSize` (`a4`, `letter`, `fit` = Bildgröße bei 0,75 pt je Pixel, Standard `a4`), `orientation` (`auto`, `portrait`, `landscape`, Standard `auto`; bei `fit` nur `auto`, sonst `invalid-options`), `margin` (`none`, `small` = 10 mm, `medium` = 20 mm, Standard `small`). Bilder werden eingepasst, zentriert und nie beschnitten; EXIF-Drehung wird angewandt, Transparenz wird weiß, Farbprofile werden nach sRGB gewandelt, JPEG ohne Drehung/Profil/CMYK wird unverändert eingebettet, Metadaten werden nicht übernommen.
- Audio: MP3, WAV, FLAC und OGG (Vorbis/Opus) als Eingabe; MP3, WAV, FLAC und Ogg Vorbis als Ausgabe (soundfile/libsndfile aus dem Wheel, kein ffmpeg). Qualität wirkt nur bei MP3/OGG, optional Mono-Downmix. Abtastrate bleibt erhalten; MP3 nur bis 48 kHz und höchstens zwei Kanäle. Tags und Cover werden nicht übernommen. Kein M4A/AAC.
- Stapel-ZIP: Sind nach einem Durchlauf mindestens zwei Audio- oder Bilddateien (Konvertieren, Komprimieren, Skalieren) fertig, lädt „Alle als ZIP speichern“ deren Ergebnisse als `ergebnisse.zip` (`GET /api/v1/jobs/archive?job_id=…`, höchstens 30 Aufträge der eigenen Sitzung, gestreamt ohne Zwischendatei). Dateinamen im Archiv sind eindeutig (`a.mp3`, `a-2.mp3`); fehlgeschlagene, noch laufende, abgelaufene oder fremde Aufträge werden übersprungen und in `_uebersprungen.txt` aufgeführt. Download-Lease und Zeitlimit wie beim Einzeldownload. Ein Auftrag mit mehreren Ergebnissen kommt mit allen fertigen Ergebnissen ins Archiv; die PDF-Komprimierung bietet das ab zwei fertigen Varianten über `job_id` des einen Auftrags an. Das Frontend baut die URL mit `batchZipUrl` (mehrere Aufträge) bzw. `jobZipUrl` (ein Auftrag) in `src/lib/api/client.ts`; neue Werkzeuge nutzen dieselben Helfer. Der Endpunkt ist nur im Go-Backend vorhanden und nicht in `api/openapi.json`, das aus dem Python-Backend erzeugt wird.
- PDF drehen (`/pdf/drehen`): jeweils eine PDF; Winkel `angle` 90, 180 oder 270 Grad im Uhrzeigersinn für alle Seiten (`pages`: `all`, Standard) oder für eine Liste einzelner Seiten und Bereiche wie `1-3,5` (1-basiert, ohne Leerzeichen, Vorzeichen oder führende Nullen, höchstens 256 Zeichen). Auswahl und lokale Prüfung (Größe, `%PDF-`-Signatur, Seitenangabe) laden nichts hoch; erst „PDF drehen“ startet den Serverauftrag. Der Server setzt nur `/Rotate` der gewählten Seiten relativ zu einem vorhandenen Wert; Seiteninhalt wird weder gerastert noch neu kodiert. Das Ergebnis heißt `<Name>-gedreht.pdf`; `details` melden `pageCount` und `rotatedPages`. Verschlüsselte oder beschädigte PDFs und Seitenangaben hinter dem Dokumentende (`invalid-options`) führen zu einem Fehler ohne Download. Es gelten dieselben Grenzen wie bei der PDF-Komprimierung (Eingabe `PDF_MAX_INPUT_BYTES`, Ergebnis bis zum Gesamtbudget, 300 s); die Arbeitsreserve je Auftrag beträgt das Doppelte der Eingabe plus 1 MiB. `GET /api/v1/capabilities` meldet `pdfRotate` (`available`, `maxFileBytes`, `maxOutputBytes`, `angles`). Neue Migration `0006_pdf_rotate.sql` erlaubt das Werkzeug in der Jobtabelle.
- PDF zu Bild (`/pdf/zu-bild`): jeweils eine PDF. Auswahl und lokale Prüfung (Größe, Signatur, Verschlüsselung, Seitenzahl) laden nichts hoch; erst „Bilder erstellen“ startet den Serverauftrag. Einstellungen: Format (`format`: `png`, `jpeg`, `webp`), Auflösung (`dpi`, ganzzahlig 72 bis 300, Standard 150; die Oberfläche bietet 72, 150 und 300) und Seiten (`pages`: `all` oder Liste wie `1-3,5`, Seiten ab 1; der Server normalisiert sortiert und ohne Duplikate). Genau eine ausdrücklich gewählte Seite ergibt ein Bild (`<Name>-seite-<n>.png|jpg|webp`), jede andere Auswahl ein ZIP (`<Name>-bilder.zip` mit `seite-001.png` …); die Oberfläche wählt bei einseitigen PDFs ausdrücklich Seite 1. Gerendert wird mit PDFium (pypdfium2, BSD-3/Apache-2.0) im selben isolierten Prozess wie die übrigen Codecs, auf weißem Grund, ohne Formulare und Skripte. Verschlüsselte PDFs werden abgelehnt (`encrypted`). Entscheidung und Begründung: [Design](docs/superpowers/specs/2026-11-18-pdf-to-image-design.md).
- Video konvertieren (`/video/konvertieren`, Kategorie „Video“, Werkzeug `video-convert`): MP4, MOV, M4V, WebM und MKV als Eingabe (Erkennung am Inhalt). Ausgabe `mp4` (H.264 `yuv420p` + AAC, `faststart`; schon passende Spuren werden ohne Neukodierung umverpackt), `mp3` (nur Tonspur, Qualität wie beim Audiowerkzeug) oder `wav` (nur Tonspur, PCM 16 Bit). Typische Fälle: MP4 zu MP3 und MOV zu MP4. Stapel wie bei Audio, ein Auftrag je Datei. Video ohne Tonspur mit Ziel MP3/WAV ergibt `no-audio-stream` („Das Video enthält keine Tonspur.“). Kein Schneiden, Skalieren oder Herunterladen von Videoportalen; Metadaten, Kapitel und Untertitel werden nicht übernommen. Umgewandelt wird mit den Binärdateien `ffmpeg`/`ffprobe` aus dem Worker-Image (Debian-Paket), gestartet vom isolierten Python-Prozess mit festen Argumenten, `-protocol_whitelist file` und erzwungenem Demuxer. Ohne ffmpeg meldet die Probe `video.available: false`, das Werkzeug fehlt in `tools` und der Upload antwortet `503`. Design: [Video konvertieren](docs/superpowers/specs/2026-12-08-video-convert-design.md).
- Excel zu CSV (`/daten/excel-csv`, Kategorie „Daten“): jeweils eine Arbeitsmappe `.xlsx` oder `.xlsm` (nur als Daten gelesen). Auswahl und lokale Prüfung (Größe, Endung, ZIP-Signatur; `.xls` und passwortgeschützte Mappen werden als OLE2-Container sofort erkannt und mit eigener Meldung abgelehnt) laden nichts hoch; erst „CSV erstellen“ startet den Serverauftrag. Einstellungen: Tabellenblätter (`sheets`: `first`, Standard, ergibt `<Name>.csv`; `all` ergibt immer `<Name>-csv.zip` mit einer CSV je Arbeitsblatt, Blattnamen bereinigt und eindeutig), Trennzeichen (`delimiter`: `;`, Standard wie im deutschen Excel, oder `,`) und Kodierung (`encoding`: `utf-8-sig`, Standard, mit BOM für Excel, oder `utf-8`). Gelesen werden mit openpyxl (MIT) nur die gespeicherten Zellwerte (`data_only`, `read_only`, ohne VBA und externe Verknüpfungen): Formeln und Makros werden nie ausgewertet, Formeln ohne gespeichertes Ergebnis bleiben leer. Zahlen ohne Gebietsschema (Punkt als Dezimaltrennzeichen), Datum ISO 8601 (`2026-12-08`, `2026-12-08T14:30:05`), Wahrheitswerte `TRUE`/`FALSE`, RFC-4180-Zeilenenden `\r\n`. Zellinhalte, die mit `=`, `+`, `-` oder `@` beginnen, bleiben unverändert (keine CSV-Injection-Neutralisierung). Entscheidung und Begründung: [Design](docs/superpowers/specs/2026-12-08-excel-csv-design.md).
- Word zu PDF (`/pdf/aus-word`): jeweils ein Word-Dokument `.docx`. Auswahl und lokale Prüfung (Größe, Endung, ZIP-Signatur; `.doc` und passwortgeschützte Dokumente werden als OLE2-Container sofort erkannt und mit eigener Meldung abgelehnt) laden nichts hoch; erst „PDF erstellen“ startet den Serverauftrag. Es gibt keine Optionen (`{"tool":"docx-pdf"}`). Das Ergebnis heißt `<Name>.pdf` (Fallback `dokument`); `details` melden `pageCount`. Gerendert wird mit LibreOffice (headless) im isolierten Konverter. Das Seitenlayout kann vom Aussehen in Word abweichen; fehlende Schriften werden ersetzt (Liberation, Carlito, Caladea, DejaVu). Verknüpfte Dateien und Makros werden nicht geladen. `.doc` und passwortgeschützte Dokumente werden abgelehnt (PDF → DOCX gibt es weiterhin nicht). Entscheidung und Begründung: [Design](docs/superpowers/specs/2026-12-18-docx-pdf-design.md).

Bilder: maximal 52.428.800 Bytes Eingabe, 40 MP, 16.384 px je Kante und 104.857.600 Bytes Ausgabe. Bis zu 30 Bilder je Stapel, zwei parallele Uploads und standardmäßig drei aktive Aufträge je Sitzung.

PDF: maximal 100.000.000 Bytes Eingabe, 300.000.000 Bytes über alle Ergebnisse und 40 MP je neu kodiertem Bild. Verschlüsselte oder nur durch Reparatur lesbare PDFs werden abgelehnt. Signaturen können ungültig werden; PDF/A-Erhalt ist nicht garantiert. Ergebnisse können größer werden; echte Größen werden angezeigt.

PDF teilen: wie PDF (maximal 100.000.000 Bytes Eingabe, 300.000.000 Bytes Ausgabe gesamt, 300 s Prozesslaufzeit) und höchstens 500 Teile je Auftrag. Die Fähigkeiten melden `pdfSplit` (`available`, `maxFileBytes`, `maxOutputBytes`, `maxParts`); ohne bestätigte PDF-Rundreise fehlt `pdf-split` in `tools` und `POST /api/v1/jobs` antwortet mit 503. Die Migration `0006_pdf_split.sql` erweitert die Werkzeugliste der Tabelle `jobs`.

Audio: maximal 104.857.600 Bytes Eingabe, 1800 s Dauer (laut Header und beim Dekodieren gezählt), 8 Kanäle, 192.000 Hz und 419.430.400 Bytes Ausgabe. Verarbeitung blockweise, damit 1 GiB Adressraum reicht.

PDF zusammenführen: 2 bis 20 Dateien, 100.000.000 Bytes über alle Eingaben und ebenso viele Bytes Ergebnis, 2000 Seiten, Prozesszeitlimit 300 s. Alle Quellen sind gleichzeitig im Arbeitsspeicher des Parsers geöffnet (1 GiB Adressraum). `GET /api/v1/capabilities` meldet Verfügbarkeit und Grenzen unter `pdfMerge`.

Markdown: maximal 2.097.152 Bytes Eingabe, 20.971.520 Bytes PDF-Ausgabe, 300 Seiten und 120 Sekunden Prozesslaufzeit. Ungültiges UTF-8, leere/whitespace-only Dateien, Binärdaten und C0/C1-Steuerzeichen außer Tab/CR/LF werden abgelehnt. Serverfähigkeiten melden Verfügbarkeit und Grenzen; Fehler oder unvollständige Ergebnisse erzeugen keinen Download. Entfernen/Reset fordert wie bei den anderen Werkzeugen die Serverlöschung an.

Bild zu PDF: höchstens 30 Bilder (`IMAGE_PDF_MAX_IMAGES`), je Bild die Bildgrenzen (50 MiB, 40 Megapixel, 16.384 Pixel je Kante), zusammen 104.857.600 Bytes (`IMAGE_PDF_MAX_INPUT_BYTES`), 104.857.600 Bytes PDF-Ausgabe und 300 Sekunden Prozesslaufzeit. Animierte oder unlesbare Bilder, ein ungültiges Bündel und Überschreitungen führen zu `animated-unsupported`, `decode-failed`, `unsupported-type`, `file-too-large`, `dimensions-too-large` bzw. `result-too-large`. Verfügbarkeit folgt aus den bestätigten Decoder- und PDF-Proben; `/capabilities` meldet `imagePdf` mit den Grenzen. Dimensionen und Animation prüft der Konverter erst im Worker; der Browser prüft sie vorab am Header.
PDF zu Bild: maximal 100.000.000 Bytes Eingabe, 100 Seiten je Auftrag (`CONVERTER_PDF_RENDER_MAX_PAGES`), 40 MP und 16.383 px Kante je gerenderter Seite, 300.000.000 Bytes Ergebnis und 300 Sekunden Prozesslaufzeit. Seitengrößen und Auflösung werden vor dem Rendern geprüft: zu große Seiten ergeben `dimensions-too-large`, zu viele Seiten oder ein zu großes Archiv `result-too-large`, Seiten außerhalb des Dokuments und beschädigte PDFs `parse-failed`. `GET /api/v1/capabilities` meldet unter `pdfImage` Verfügbarkeit (echte PDFium-Probe) und Grenzen; ohne bestätigte Probe fehlt das Werkzeug in `tools` und der Upload antwortet `503`.
Excel zu CSV: maximal 20.971.520 Bytes Eingabe (`CONVERTER_SPREADSHEET_MAX_INPUT_BYTES`), 209.715.200 Bytes deklarierte entpackte Größe aller ZIP-Einträge (`CONVERTER_SPREADSHEET_MAX_UNCOMPRESSED_BYTES`, geprüft bei der Annahme und erneut im Konverter), höchstens 10.000 ZIP-Einträge, 1.000.000 Zellen im Ausgaberaster über alle gewählten Blätter (`CONVERTER_SPREADSHEET_MAX_CELLS`), 100 Arbeitsblätter (`CONVERTER_SPREADSHEET_MAX_SHEETS`), 104.857.600 Bytes CSV-Ausgabe, auch im ZIP entpackt gezählt (`CONVERTER_SPREADSHEET_MAX_OUTPUT_BYTES`), und 120 Sekunden Prozesslaufzeit (Bildzeitlimit). Vor openpyxl prüft der Konverter das ZIP-Verzeichnis und entpackt jeden Eintrag gestreamt, um DTDs (`<!DOCTYPE`, `<!ENTITY`) abzulehnen; die deklarierte Blattgröße (`<dimension>`) wird ignoriert und jedes Blatt vor dem Schreiben vermessen. Fehler: `unsupported-type` (`.xls`, OLE2), `encrypted`, `parse-failed`, `file-too-large` (Eingabe, entpackt, Blätter), `result-too-large` (Zellen, Zeilen, Spalten, Ausgabe). `GET /api/v1/capabilities` meldet unter `spreadsheet` Verfügbarkeit (echte openpyxl-Rundreise) und Grenzen; ohne bestätigte Probe fehlt das Werkzeug in `tools` und der Upload antwortet `503`. Migration: `0012_excel_csv.sql` (Werkzeug, Eingabeformate `xlsx`/`xlsm`; folgt auf `0011_video_convert.sql`).
Word zu PDF: maximal 20.971.520 Bytes Eingabe (`CONVERTER_DOCX_MAX_INPUT_BYTES`), 209.715.200 Bytes deklarierte entpackte Größe aller ZIP-Einträge (`CONVERTER_DOCX_MAX_UNCOMPRESSED_BYTES`), höchstens 10.000 ZIP-Einträge, 52.428.800 Bytes PDF-Ausgabe (`CONVERTER_DOCX_MAX_OUTPUT_BYTES`), 500 Seiten (`CONVERTER_DOCX_MAX_PAGES`), 180 Sekunden Prozesslaufzeit (`CONVERTER_DOCX_TIMEOUT_SECONDS`) und 2 GiB Adressraum (`CONVERTER_DOCX_MEMORY_BYTES`). Fehler: `unsupported-type` (`.doc`), `encrypted`, `parse-failed` (beschädigt, DTD, kein Word-Paket), `file-too-large` (Eingabe, entpackt, Einträge), `result-too-large` (PDF oder Seiten), `encode-failed` (LibreOffice scheitert), `timeout`. `GET /api/v1/capabilities` meldet unter `docxPdf` Verfügbarkeit (echte LibreOffice-Rundreise) und Grenzen; ohne bestätigte Probe fehlt das Werkzeug in `tools` und der Upload antwortet `503`. Migration: `0013_docx_pdf.sql` (Werkzeug, Eingabeformat `docx`).
Sicherheit Word zu PDF: Die Seccomp-Ausnahme erlaubt nur für dieses Werkzeug `socket` mit `AF_UNIX` (Instanz-Pipe von LibreOffice; `connect` und Netzwerksockets bleiben gesperrt). `soffice.bin` wird zusätzlich per Landlock auf Systempfade und das private Arbeitsverzeichnis beschränkt. Das Worker-Image wird dadurch etwa 540 MB größer; `/tmp` im Worker ist ein tmpfs mit 192 MiB.

Video: maximal 104.857.600 Bytes (100 MiB) Eingabe (`VIDEO_MAX_INPUT_BYTES`; Nginx erlaubt 101 MiB, passend zur Upload-Grenze von Cloudflare Free), 1800 s Dauer (`VIDEO_MAX_DURATION_SECONDS`, ffprobe plus `-t` gegen lügende Header), 4096 px je Kante (`VIDEO_MAX_EDGE`, „bis 4K“, größere werden abgelehnt statt verkleinert), 1.073.741.824 Bytes Ausgabe (`VIDEO_MAX_OUTPUT_BYTES`), 600 s Prozesslaufzeit (`VIDEO_TIMEOUT_SECONDS`) und 2 GiB Adressraum je Prozess (`VIDEO_MEMORY_BYTES`), weil libx264 bei 4K mehr als die 1 GiB der übrigen Parser reserviert. ffmpeg läuft mit 2 Threads; da RLIMIT_CPU je Prozess gilt, bleibt so etwa die halbe Wanduhrzeit als CPU-Zeit. `PHYSICAL_DELETE_MAX_SECONDS` steht deshalb standardmäßig auf 900 s. Ein 100-MiB-Upload braucht innerhalb von `UPLOAD_MAX_SECONDS` (600 s) etwa 1,4 Mbit/s.

Startwerte: eine Stunde Gültigkeit, 5 GB gemeinsames Dateibudget, 50 aktive Aufträge insgesamt, zehn Erstellversuche pro Minute je Sitzung und Client-IP. Prozesszeitlimit: 120 s Bild, 300 s PDF, 300 s Audio, 600 s Video, 180 s Word zu PDF. Linux-Parser: 1 GiB Adressraum (Video und Word zu PDF 2 GiB); Workercontainer: 1,5 GiB. Konfiguration: `server/internal/config/config.go`.

Metadaten/Farbprofile können entfernt oder verändert werden. Kein geprüftes Verfahren zur Metadatenbereinigung. Server- und Browserencoder erzeugen nicht dieselben Bytes.

## Dateien und Löschung

Dateien und bereinigte Namen liegen temporär auf dem Server. Inhalte, Namen, Cookies und Tokens gehören nicht in Logs. Die Anwendung speichert keine Dateien oder Tokens in Web Storage/IndexedDB.

Entfernen/Reset fordert Serverlöschung an. Bei Uploadabbruch oder Verlassen der Seite ist dies nur möglich, soweit eine Auftrags-ID bekannt ist; eine zuverlässige Löschung beim Schließen des Browsers wird nicht versprochen. Die reguläre Gültigkeit bleibt die Rückfallebene.

Nach Ablauf/Löschung sind neue Downloads gesperrt. Aktive Downloads sind zeitlich auf 300 s begrenzt. Cleanup läuft minütlich; bei gesundem Stack ist das konfigurierte physische Löschfenster zehn Minuten. Crashreste behalten bis zum sicheren Ende des Parserzeitlimits ihre Speicherreservierung. Bei gestoppten Diensten, DB-Ausfall oder Dateisystemfehlern kann sich Cleanup verzögern; es wird beim Wiederanlauf erneut ausgeführt. Dateivolumes nicht in Langzeitbackups aufnehmen.

Hostingprotokolle, Impressum und vollständige rechtliche Datenschutzhinweise muss der Betreiber vor Veröffentlichung regeln.

## Entwicklung und Tests

Frontend: Node 24 LTS und npm. Go benötigt lokal keine Installation: die isolierte Testumgebung enthält den gepinnten Compiler. Python 3.13 und uv werden nur für die privaten Codecs benötigt.

```sh
npm ci
npx playwright install chromium firefox webkit
npm run check
npm test
node scripts/generate-api-types.mjs --check
docker compose -f server/compose.test.yaml up -d --wait db valkey
docker compose -f server/compose.test.yaml run --rm go go vet ./...
docker compose -f server/compose.test.yaml run --rm go go test -race ./...
uv sync --frozen --project converter
uv run --project converter pytest converter/tests
uv run --project converter python scripts/smoke-stack.py
```

Der Smoke-Test braucht den vollständigen Stack. Go-Tests verwenden separate Testvolumes und Datenbanken; niemals die Testkonfiguration auf Nutzdaten richten. Die bisherigen lokalen Bild-/PDF-Engines bleiben durch Browser-Unit-Tests geprüft; die Website bietet keinen stillen lokalen Fallback.

Die vollständigen E2E laufen gegen den echten Compose-Stack. PowerShell:

```powershell
$env:E2E_BASE_URL = 'http://localhost:8080'
npm run test:e2e
```

Für große Testläufe teilen sich viele Sitzungen eine IP. CI setzt beim Compose-Start deshalb `CONVERTER_IP_CREATES_PER_MINUTE`, `CONVERTER_SESSION_CREATES_PER_MINUTE` und `CONVERTER_SESSION_NEW_PER_MINUTE` explizit auf 1000. Die normalen Limits werden separat geprüft. Diese Testwerte nicht für öffentliches Hosting übernehmen.

Ohne `E2E_BASE_URL` startet Playwright nur den statischen Previewserver; Serverwerkzeuge benötigen eine API. WebKit unter Windows ersetzt kein echtes Safari/iPhone. Der tatsächliche GitHub-Actions-Lauf erfolgt erst nach einem später autorisierten Push.

## Im Code orientieren

- `server/internal/httpapi/endpoints`: HTTP, Sitzung, Upload und Downloads.
- `server/internal/store` und `server/migrations`: PostgreSQL und Schemaänderungen.
- `server/internal/jobs`: Annahme, Queue, Worker, Recovery und Cleanup.
- `server/internal/converter`: begrenzte Go-Prozesssteuerung ohne Shell.
- `converter`: private Pillow-/pikepdf-/soundfile-Codecs und LibreOffice (Word zu PDF) ohne FastAPI oder Celery.
- `api/openapi.json`: kanonischer API-Vertrag; `src/lib/api`: Browserclient.
- `docs/go-backend`: Architektur, Betriebsanleitung, Prüfergebnisse und Commitlog.

Zum Lernen zuerst die Sitzungsroute lesen, dann `POST /jobs`, die Datenbanktransaktion, den Worker-Claim und den Konvertierungsprozess. `scripts/smoke-stack.py` zeigt den vollständigen HTTP-Ablauf.

`backend/` und `infra/compose.fastapi.yaml` bleiben ausschließlich als getesteter Rückweg und historische Referenz erhalten. Der normale Compose-Stack baut und startet keine FastAPI-/Celery-Dienste. Betriebswechsel: [Go-Betriebsanleitung](docs/go-backend/operations.md).
