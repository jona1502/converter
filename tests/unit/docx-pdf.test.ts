import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/lib/api/client';
import {
  buildDocxPdfOptions,
  checkDocxFile,
  docxCheckMessage,
  docxPdfMessage,
  DOCX_PDF_LIMITS,
  hasEncryptionInfo,
  isDocxHead,
  isDocxName,
  pageCountLabel,
} from '../../src/lib/docx-pdf';

const ZIP = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const utf16 = (text: string) => Array.from(text).flatMap(char => [char.charCodeAt(0), 0]);
const file = (name: string, bytes: number[], size = bytes.length) =>
  new File([new Uint8Array([...bytes, ...new Array(Math.max(0, size - bytes.length)).fill(0)])], name);
/** OLE2-Container mit dem Verzeichniseintrag `EncryptionInfo` weit hinter dem Kopf, wie bei geschützten Office-Dateien. */
const encrypted = (name: string) => file(name, [...OLE, ...new Array(4096).fill(0), ...utf16('EncryptionInfo'), 0, 0, ...utf16('EncryptedPackage')]);

describe('Word zu PDF: Optionen', () => {
  it('sendet nur das Werkzeug, keine Einstellungen', () => {
    expect(buildDocxPdfOptions()).toEqual({ tool: 'docx-pdf' });
  });
});

describe('Word zu PDF: lokale Prüfung', () => {
  it('erkennt Endung und ZIP-Signatur', () => {
    expect(isDocxName('Bericht.DOCX')).toBe(true);
    expect(isDocxName('alt.doc')).toBe(false);
    expect(isDocxName('vorlage.dotx')).toBe(false);
    expect(isDocxHead('a.docx', new Uint8Array(ZIP))).toBe(true);
    expect(isDocxHead('a.zip', new Uint8Array(ZIP))).toBe(false);
    expect(isDocxHead('a.xlsx', new Uint8Array(ZIP))).toBe(false);
    expect(isDocxHead('a.docx', new Uint8Array(OLE))).toBe(false);
  });
  it('findet EncryptionInfo nur als UTF-16LE-Namen', () => {
    expect(hasEncryptionInfo(new Uint8Array(utf16('EncryptionInfo')))).toBe(true);
    expect(hasEncryptionInfo(new Uint8Array([1, 2, ...utf16('xEncryptionInfo')]))).toBe(true);
    expect(hasEncryptionInfo(new Uint8Array(Array.from('EncryptionInfo').map(char => char.charCodeAt(0))))).toBe(false);
    expect(hasEncryptionInfo(new Uint8Array(utf16('EncryptionInf')))).toBe(false);
    expect(hasEncryptionInfo(new Uint8Array(0))).toBe(false);
  });
  it('akzeptiert DOCX mit ZIP-Signatur', async () => {
    expect(await checkDocxFile(file('Bericht.docx', ZIP))).toEqual({ ok: true });
    expect(await checkDocxFile(file('BERICHT.DOCX', ZIP))).toEqual({ ok: true });
  });
  it('lehnt .doc, geschützte Dokumente, Fremdformate, Leeres und Übergroßes ab', async () => {
    expect(await checkDocxFile(file('alt.doc', OLE))).toEqual({ ok: false, code: 'legacy-doc' });
    expect(await checkDocxFile(file('alt.doc', ZIP))).toEqual({ ok: false, code: 'legacy-doc' });
    expect(await checkDocxFile(file('umbenannt.docx', OLE, 512))).toEqual({ ok: false, code: 'legacy-doc' });
    expect(await checkDocxFile(encrypted('geheim.docx'))).toEqual({ ok: false, code: 'encrypted' });
    expect(await checkDocxFile(encrypted('geheim.doc'))).toEqual({ ok: false, code: 'encrypted' });
    expect(await checkDocxFile(file('text.docx', [0x48, 0x61, 0x6c, 0x6c, 0x6f]))).toEqual({ ok: false, code: 'not-docx' });
    expect(await checkDocxFile(file('archiv.zip', ZIP))).toEqual({ ok: false, code: 'not-docx' });
    expect(await checkDocxFile(file('tabelle.xlsx', ZIP))).toEqual({ ok: false, code: 'not-docx' });
    expect(await checkDocxFile(file('leer.docx', []))).toEqual({ ok: false, code: 'empty' });
    expect(await checkDocxFile(file('gross.docx', ZIP, 2048), 1024)).toEqual({ ok: false, code: 'file-too-large' });
    expect(await checkDocxFile(file('gross.docx', ZIP, DOCX_PDF_LIMITS.maxFileBytes + 1))).toEqual({ ok: false, code: 'file-too-large' });
  });
  it('erklärt jede Ablehnung auf Deutsch', () => {
    expect(docxCheckMessage('legacy-doc')).toContain('als .docx');
    expect(docxCheckMessage('encrypted')).toContain('passwortgeschützt');
    expect(docxCheckMessage('encrypted')).toContain('Kennwortschutz');
    expect(docxCheckMessage('not-docx')).toContain('kein Word-Dokument');
    expect(docxCheckMessage('file-too-large')).toMatch(/höchstens/);
    expect(docxCheckMessage('empty')).toContain('leer');
  });
});

describe('Word zu PDF: Anzeige und Servermeldungen', () => {
  it('benennt Seiten in Einzahl und Mehrzahl', () => {
    expect(pageCountLabel(1)).toBe('1 Seite');
    expect(pageCountLabel(3)).toBe('3 Seiten');
    expect(pageCountLabel(1200)).toBe('1.200 Seiten');
  });
  it('nennt Ursachen und Grenzen', () => {
    expect(docxPdfMessage(new ApiError('unsupported-type'))).toContain('.doc');
    expect(docxPdfMessage(new ApiError('encrypted'))).toContain('Passwortgeschützte');
    expect(docxPdfMessage(new ApiError('parse-failed'))).toBe('Das Dokument ist beschädigt oder keine Word-Datei.');
    expect(docxPdfMessage(new ApiError('file-too-large'))).toMatch(/höchstens .* Datei und .* entpackt/);
    expect(docxPdfMessage(new ApiError('result-too-large'))).toContain('500 Seiten');
    expect(docxPdfMessage(new ApiError('result-too-large'), { ...DOCX_PDF_LIMITS, maxPages: 7 })).toContain('7 Seiten');
    expect(docxPdfMessage(new ApiError('encode-failed'))).toBe('LibreOffice konnte das Dokument nicht umwandeln.');
    expect(docxPdfMessage(new ApiError('timeout'))).toContain('Zeitlimit');
    expect(docxPdfMessage(new ApiError('service-unavailable'))).toContain('nicht verfügbar');
    expect(docxPdfMessage(new ApiError('server-busy'))).toContain('ausgelastet');
    expect(docxPdfMessage(new Error('x'))).toContain('nicht erreichbar');
  });
});
