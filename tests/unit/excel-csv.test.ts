import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/lib/api/client';
import {
  buildExcelCsvOptions,
  checkWorkbookFile,
  DEFAULT_EXCEL_CSV_SETTINGS,
  excelCsvMessage,
  EXCEL_CSV_LIMITS,
  isWorkbookHead,
  resultKind,
  workbookCheckMessage,
  workbookExtension,
} from '../../src/lib/excel-csv';

const ZIP = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const file = (name: string, bytes: number[], size = bytes.length) =>
  new File([new Uint8Array([...bytes, ...new Array(Math.max(0, size - bytes.length)).fill(0)])], name);

describe('Excel zu CSV: Optionen', () => {
  it('sendet immer vollständige Optionen mit deutschen Standardwerten', () => {
    expect(buildExcelCsvOptions(DEFAULT_EXCEL_CSV_SETTINGS)).toEqual({ tool: 'excel-csv', sheets: 'first', delimiter: ';', encoding: 'utf-8-sig' });
    expect(buildExcelCsvOptions({ sheets: 'all', delimiter: ',', encoding: 'utf-8' })).toEqual({ tool: 'excel-csv', sheets: 'all', delimiter: ',', encoding: 'utf-8' });
  });
  it('alle Blätter ergeben immer ein ZIP, das erste Blatt eine CSV', () => {
    expect(resultKind(DEFAULT_EXCEL_CSV_SETTINGS)).toBe('csv');
    expect(resultKind({ ...DEFAULT_EXCEL_CSV_SETTINGS, sheets: 'all' })).toBe('archive');
  });
});

describe('Excel zu CSV: lokale Prüfung', () => {
  it('erkennt Endung und ZIP-Signatur', () => {
    expect(workbookExtension('Umsatz.XLSX')).toBe('xlsx');
    expect(workbookExtension('makro.xlsm')).toBe('xlsm');
    expect(workbookExtension('alt.xls')).toBeNull();
    expect(workbookExtension('daten.csv')).toBeNull();
    expect(isWorkbookHead('a.xlsx', new Uint8Array(ZIP))).toBe(true);
    expect(isWorkbookHead('a.zip', new Uint8Array(ZIP))).toBe(false);
    expect(isWorkbookHead('a.xlsx', new Uint8Array(OLE))).toBe(false);
  });
  it('akzeptiert XLSX und XLSM mit ZIP-Signatur', async () => {
    expect(await checkWorkbookFile(file('a.xlsx', ZIP))).toEqual({ ok: true, format: 'xlsx' });
    expect(await checkWorkbookFile(file('b.xlsm', ZIP))).toEqual({ ok: true, format: 'xlsm' });
  });
  it('lehnt .xls, geschützte Mappen, Fremdformate, Leeres und Übergroßes ab', async () => {
    expect(await checkWorkbookFile(file('alt.xls', OLE))).toEqual({ ok: false, code: 'legacy-xls' });
    expect(await checkWorkbookFile(file('alt.xls', ZIP))).toEqual({ ok: false, code: 'legacy-xls' });
    expect(await checkWorkbookFile(file('geheim.xlsx', OLE))).toEqual({ ok: false, code: 'encrypted-or-legacy' });
    expect(await checkWorkbookFile(file('daten.xlsx', [0x61, 0x3b, 0x62]))).toEqual({ ok: false, code: 'not-workbook' });
    expect(await checkWorkbookFile(file('archiv.zip', ZIP))).toEqual({ ok: false, code: 'not-workbook' });
    expect(await checkWorkbookFile(file('leer.xlsx', []))).toEqual({ ok: false, code: 'empty' });
    expect(await checkWorkbookFile(file('gross.xlsx', ZIP, 2048), 1024)).toEqual({ ok: false, code: 'file-too-large' });
  });
  it('erklärt jede Ablehnung auf Deutsch', () => {
    expect(workbookCheckMessage('legacy-xls')).toContain('.xlsx');
    expect(workbookCheckMessage('encrypted-or-legacy')).toContain('passwortgeschützt');
    expect(workbookCheckMessage('file-too-large')).toMatch(/höchstens/);
  });
});

describe('Excel zu CSV: Servermeldungen', () => {
  it('nennt die Grenzen und Ursachen', () => {
    expect(excelCsvMessage(new ApiError('result-too-large'), EXCEL_CSV_LIMITS)).toContain('1.000.000 Zellen');
    expect(excelCsvMessage(new ApiError('file-too-large'))).toContain('100 Tabellenblätter');
    expect(excelCsvMessage(new ApiError('encrypted'))).toContain('Passwortgeschützte');
    expect(excelCsvMessage(new ApiError('unsupported-type'))).toContain('.xls');
    expect(excelCsvMessage(new ApiError('parse-failed'))).toContain('beschädigt');
    expect(excelCsvMessage(new Error('x'))).toContain('nicht erreichbar');
  });
});
