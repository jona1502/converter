/**
 * Excel zu CSV: Einstellungen, Optionen für den Server und lokale Vorprüfung.
 * Gelesen und umgewandelt wird ausschließlich auf dem Server; hier wird nichts hochgeladen.
 * Die Regeln entsprechen server/internal/jobs/excelcsv.go und
 * converter/converter/processing/spreadsheet/pipeline.py.
 */
import { ApiError, apiMessage } from './api/client';
import type { ApiSchemas } from './api/generated';
import { formatBytes } from './format';

export const EXCEL_CSV_ACCEPT = '.xlsx,.xlsm,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel.sheet.macroEnabled.12';
/** Startwerte bis der Server seine Grenzen meldet (capabilities.spreadsheet). */
export const EXCEL_CSV_LIMITS = {
  maxFileBytes: 20_971_520,
  maxUncompressedBytes: 209_715_200,
  maxCells: 1_000_000,
  maxSheets: 100,
  maxOutputBytes: 104_857_600,
};
export type ExcelCsvLimits = typeof EXCEL_CSV_LIMITS;

export type ExcelCsvOptions = ApiSchemas['ExcelCsvOptions'];
export type SheetMode = NonNullable<ExcelCsvOptions['sheets']>;
export type Delimiter = NonNullable<ExcelCsvOptions['delimiter']>;
export type CsvEncoding = NonNullable<ExcelCsvOptions['encoding']>;

export const SHEET_MODES: ReadonlyArray<{ value: SheetMode; label: string }> = [
  { value: 'first', label: 'Erstes Tabellenblatt (eine CSV-Datei)' },
  { value: 'all', label: 'Alle Tabellenblätter (ZIP mit einer CSV je Blatt)' },
];
export const DELIMITERS: ReadonlyArray<{ value: Delimiter; label: string }> = [
  { value: ';', label: 'Semikolon ; (deutsches Excel)' },
  { value: ',', label: 'Komma , (international)' },
];
export const ENCODINGS: ReadonlyArray<{ value: CsvEncoding; label: string }> = [
  { value: 'utf-8-sig', label: 'UTF-8 mit BOM (Excel erkennt Umlaute)' },
  { value: 'utf-8', label: 'UTF-8 ohne BOM (Skripte, Datenbanken)' },
];

export interface ExcelCsvSettings {
  readonly sheets: SheetMode;
  readonly delimiter: Delimiter;
  readonly encoding: CsvEncoding;
}
/** Semikolon und BOM: Ein Doppelklick öffnet die CSV im deutschen Excel spaltenrichtig mit Umlauten. */
export const DEFAULT_EXCEL_CSV_SETTINGS: ExcelCsvSettings = { sheets: 'first', delimiter: ';', encoding: 'utf-8-sig' };

/** Optionen für POST /jobs, immer vollständig, damit der Idempotenzschlüssel zur Auswahl passt. */
export function buildExcelCsvOptions(settings: ExcelCsvSettings): ExcelCsvOptions {
  return { tool: 'excel-csv', sheets: settings.sheets, delimiter: settings.delimiter, encoding: settings.encoding };
}

/** `all` ergibt immer ein ZIP, `first` eine CSV (steht beim Server schon bei der Annahme fest). */
export function resultKind(settings: ExcelCsvSettings): 'csv' | 'archive' {
  return settings.sheets === 'all' ? 'archive' : 'csv';
}

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const startsWith = (head: Uint8Array, magic: readonly number[]) => magic.every((byte, index) => head[index] === byte);

/** Endung einer unterstützten Arbeitsmappe (`xlsx`, `xlsm`) oder null. */
export function workbookExtension(name: string): 'xlsx' | 'xlsm' | null {
  const match = /\.(xlsx|xlsm)$/i.exec(name);
  return match ? (match[1]!.toLowerCase() as 'xlsx' | 'xlsm') : null;
}

/** Erkennt eine Excel-Arbeitsmappe an Endung und ZIP-Signatur (für die Startseite). */
export function isWorkbookHead(name: string, head: Uint8Array): boolean {
  return workbookExtension(name) !== null && startsWith(head, ZIP);
}

export type WorkbookCheck = { ok: true; format: 'xlsx' | 'xlsm' } | { ok: false; code: 'file-too-large' | 'legacy-xls' | 'encrypted-or-legacy' | 'not-workbook' | 'empty' };

/**
 * Lokale Prüfung ohne Upload: Größe, Endung und Signatur. `.xls` und passwortgeschützte Mappen sind
 * OLE2-Container und werden hier schon erkannt; Inhalt, Blätter und Zellen prüft der Server.
 */
export async function checkWorkbookFile(file: File, maxBytes = EXCEL_CSV_LIMITS.maxFileBytes): Promise<WorkbookCheck> {
  if (file.size === 0) return { ok: false, code: 'empty' };
  if (file.size > maxBytes) return { ok: false, code: 'file-too-large' };
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (startsWith(head, OLE)) return { ok: false, code: /\.xls$/i.test(file.name) ? 'legacy-xls' : 'encrypted-or-legacy' };
  const format = workbookExtension(file.name);
  if (/\.xls$/i.test(file.name)) return { ok: false, code: 'legacy-xls' };
  if (!format || !startsWith(head, ZIP)) return { ok: false, code: 'not-workbook' };
  return { ok: true, format };
}

/** Meldung zur lokalen Prüfung. */
export function workbookCheckMessage(code: Exclude<WorkbookCheck, { ok: true }>['code'], limits: ExcelCsvLimits = EXCEL_CSV_LIMITS): string {
  switch (code) {
    case 'empty': return 'Die Datei ist leer.';
    case 'file-too-large': return `Die Arbeitsmappe ist zu groß. Erlaubt sind höchstens ${formatBytes(limits.maxFileBytes)}.`;
    case 'legacy-xls': return 'Das alte Excel-Format (.xls) wird nicht unterstützt. Öffnen Sie die Datei in Excel und speichern Sie sie als .xlsx.';
    case 'encrypted-or-legacy': return 'Die Datei ist passwortgeschützt oder im alten Excel-Format (.xls). Entfernen Sie den Schutz bzw. speichern Sie sie als .xlsx.';
    case 'not-workbook': return 'Die Datei ist keine Excel-Arbeitsmappe (.xlsx oder .xlsm).';
  }
}

export function excelCsvMessage(error: unknown, limits: ExcelCsvLimits = EXCEL_CSV_LIMITS): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'unsupported-type': return 'Die Datei ist keine unterstützte Excel-Arbeitsmappe (.xlsx oder .xlsm). Das alte Format .xls und passwortgeschützte Mappen werden nicht unterstützt.';
      case 'encrypted': return 'Passwortgeschützte Arbeitsmappen werden nicht unterstützt. Entfernen Sie den Schutz und versuchen Sie es erneut.';
      case 'parse-failed': return 'Die Arbeitsmappe ist beschädigt oder kann nicht gelesen werden.';
      case 'file-too-large': return `Die Arbeitsmappe ist zu groß: höchstens ${formatBytes(limits.maxFileBytes)} Datei, ${formatBytes(limits.maxUncompressedBytes)} entpackt und ${limits.maxSheets} Tabellenblätter.`;
      case 'result-too-large': return `Das Ergebnis wäre zu groß: höchstens ${limits.maxCells.toLocaleString('de-DE')} Zellen und ${formatBytes(limits.maxOutputBytes)} CSV je Auftrag. Wählen Sie nur das erste Tabellenblatt oder verkleinern Sie die Mappe.`;
      case 'service-unavailable': return 'Excel zu CSV ist derzeit nicht verfügbar. Bitte versuchen Sie es später erneut.';
      case 'timeout': return 'Die Verarbeitung hat das Zeitlimit überschritten. Verkleinern Sie die Arbeitsmappe.';
      case 'invalid-options': return 'Bitte prüfen Sie Tabellenblätter, Trennzeichen und Kodierung.';
    }
  }
  return apiMessage(error);
}
