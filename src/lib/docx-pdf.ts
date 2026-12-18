/**
 * Word zu PDF: Optionen für den Server und lokale Vorprüfung.
 * Umgewandelt wird ausschließlich auf dem Server (LibreOffice); hier wird nichts hochgeladen.
 * Die Regeln entsprechen der Annahme des Servers (siehe docs/superpowers/specs/2026-12-18-docx-pdf-design.md).
 */
import { ApiError, apiMessage } from './api/client';
import type { ApiSchemas } from './api/generated';
import { formatBytes } from './format';

export const DOCX_PDF_ACCEPT = '.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
/** Startwerte bis der Server seine Grenzen meldet (capabilities.docxPdf). */
export const DOCX_PDF_LIMITS = {
  maxFileBytes: 20_971_520,
  maxUncompressedBytes: 209_715_200,
  maxOutputBytes: 52_428_800,
  maxPages: 500,
};
export type DocxPdfLimits = typeof DOCX_PDF_LIMITS;

export type DocxPdfOptions = ApiSchemas['DocxPdfOptions'];

/** Optionen für POST /jobs: Word zu PDF hat keine Einstellungen. */
export function buildDocxPdfOptions(): DocxPdfOptions {
  return { tool: 'docx-pdf' };
}

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const startsWith = (head: Uint8Array, magic: readonly number[]) => magic.every((byte, index) => head[index] === byte);
/** Name des Datenstroms, den passwortgeschützte Office-Dateien im OLE2-Verzeichnis tragen (UTF-16LE). */
const ENCRYPTION_INFO = Array.from('EncryptionInfo').flatMap(char => [char.charCodeAt(0), 0]);

/** true bei Endung `.docx` (ohne Rücksicht auf Groß- und Kleinschreibung). */
export function isDocxName(name: string): boolean {
  return /\.docx$/i.test(name);
}

/** Erkennt ein Word-Dokument an Endung und ZIP-Signatur (für die Startseite). */
export function isDocxHead(name: string, head: Uint8Array): boolean {
  return isDocxName(name) && startsWith(head, ZIP);
}

/** Sucht den UTF-16LE-Namen `EncryptionInfo` in einem OLE2-Container. */
export function hasEncryptionInfo(bytes: Uint8Array): boolean {
  const first = ENCRYPTION_INFO[0]!;
  const last = bytes.length - ENCRYPTION_INFO.length;
  outer: for (let index = bytes.indexOf(first); index !== -1 && index <= last; index = bytes.indexOf(first, index + 1)) {
    for (let offset = 1; offset < ENCRYPTION_INFO.length; offset++) {
      if (bytes[index + offset] !== ENCRYPTION_INFO[offset]) continue outer;
    }
    return true;
  }
  return false;
}

export type DocxCheck = { ok: true } | { ok: false; code: 'empty' | 'file-too-large' | 'legacy-doc' | 'encrypted' | 'not-docx' };

/**
 * Lokale Prüfung ohne Upload: Größe, Endung und Signatur. `.doc` und passwortgeschützte Dokumente sind
 * OLE2-Container und werden hier schon erkannt; Inhalt und entpackte Größe prüft der Server.
 */
export async function checkDocxFile(file: File, maxBytes = DOCX_PDF_LIMITS.maxFileBytes): Promise<DocxCheck> {
  if (file.size === 0) return { ok: false, code: 'empty' };
  if (file.size > maxBytes) return { ok: false, code: 'file-too-large' };
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (startsWith(head, OLE)) {
    // Die Größe ist bereits begrenzt: Das Verzeichnis kann irgendwo liegen, daher wird die ganze Datei durchsucht.
    return { ok: false, code: hasEncryptionInfo(new Uint8Array(await file.arrayBuffer())) ? 'encrypted' : 'legacy-doc' };
  }
  if (/\.doc$/i.test(file.name)) return { ok: false, code: 'legacy-doc' };
  if (!isDocxName(file.name) || !startsWith(head, ZIP)) return { ok: false, code: 'not-docx' };
  return { ok: true };
}

/** Meldung zur lokalen Prüfung. */
export function docxCheckMessage(code: Exclude<DocxCheck, { ok: true }>['code'], limits: DocxPdfLimits = DOCX_PDF_LIMITS): string {
  switch (code) {
    case 'empty': return 'Die Datei ist leer.';
    case 'file-too-large': return `Das Dokument ist zu groß. Erlaubt sind höchstens ${formatBytes(limits.maxFileBytes)}.`;
    case 'legacy-doc': return 'Das alte Word-Format (.doc) wird nicht unterstützt. Öffnen Sie die Datei in Word und speichern Sie sie als .docx.';
    case 'encrypted': return 'Das Dokument ist passwortgeschützt. Entfernen Sie den Kennwortschutz in Word und versuchen Sie es erneut.';
    case 'not-docx': return 'Die Datei ist kein Word-Dokument (.docx).';
  }
}

/** Seitenzahl mit Einzahl und Mehrzahl („1 Seite“, „3 Seiten“). */
export function pageCountLabel(count: number): string {
  return `${count.toLocaleString('de-DE')} ${count === 1 ? 'Seite' : 'Seiten'}`;
}

export function docxPdfMessage(error: unknown, limits: DocxPdfLimits = DOCX_PDF_LIMITS): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'unsupported-type': return 'Die Datei ist kein unterstütztes Word-Dokument (.docx). Das alte Format .doc wird nicht unterstützt; speichern Sie die Datei in Word als .docx.';
      case 'encrypted': return 'Passwortgeschützte Word-Dokumente werden nicht unterstützt. Entfernen Sie den Kennwortschutz in Word und versuchen Sie es erneut.';
      case 'parse-failed': return 'Das Dokument ist beschädigt oder keine Word-Datei.';
      case 'file-too-large': return `Das Dokument ist zu groß: höchstens ${formatBytes(limits.maxFileBytes)} Datei und ${formatBytes(limits.maxUncompressedBytes)} entpackt.`;
      case 'result-too-large': return `Die PDF wäre zu groß: höchstens ${pageCountLabel(limits.maxPages)} und ${formatBytes(limits.maxOutputBytes)}. Teilen Sie das Dokument auf.`;
      case 'encode-failed': return 'LibreOffice konnte das Dokument nicht umwandeln.';
      case 'service-unavailable': return 'Word zu PDF ist derzeit nicht verfügbar. Bitte versuchen Sie es später erneut.';
      case 'timeout': return 'Die Umwandlung hat das Zeitlimit überschritten. Verkleinern oder teilen Sie das Dokument.';
    }
  }
  return apiMessage(error);
}
