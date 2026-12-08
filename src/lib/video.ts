/**
 * Video konvertieren: Formate, lokale Vorprüfung (nur Kopfbytes), Optionen für den Server und
 * Fehlertexte. Umgewandelt wird ausschließlich auf dem Server (ffmpeg); hier wird nichts
 * hochgeladen oder dekodiert. Die Erkennung entspricht server/internal/jobs/video_signatures.go.
 */
import { ApiError, apiMessage } from './api/client';
import type { ApiSchemas } from './api/generated';
import { formatDurationLimit } from './audio/display';
import { formatBytes } from './format';

export const VIDEO_INPUT_FORMATS = ['mp4', 'mov', 'm4v', 'webm', 'mkv'] as const;
export type VideoInputFormat = (typeof VIDEO_INPUT_FORMATS)[number];
export type VideoFormat = ApiSchemas['VideoOptions']['format'];
export const VIDEO_FORMATS: readonly VideoFormat[] = ['mp4', 'mp3', 'wav'];
export type VideoServerOptions = ApiSchemas['VideoOptions'];

export const VIDEO_INPUT_INFO: Readonly<Record<VideoInputFormat, { label: string; extensions: readonly string[]; mimes: readonly string[] }>> = {
  mp4: { label: 'MP4', extensions: ['mp4', 'm4v'], mimes: ['video/mp4'] },
  mov: { label: 'MOV', extensions: ['mov', 'qt'], mimes: ['video/quicktime'] },
  m4v: { label: 'M4V', extensions: ['m4v', 'mp4'], mimes: ['video/x-m4v'] },
  webm: { label: 'WebM', extensions: ['webm'], mimes: ['video/webm'] },
  mkv: { label: 'MKV', extensions: ['mkv'], mimes: ['video/x-matroska'] },
};

export const VIDEO_FORMAT_INFO: Readonly<Record<VideoFormat, { label: string; extension: string; description: string }>> = {
  mp4: { label: 'MP4 (Video)', extension: 'mp4', description: 'H.264 und AAC, spielt auf fast allen Geräten' },
  mp3: { label: 'MP3 (nur Ton)', extension: 'mp3', description: 'Tonspur als MP3' },
  wav: { label: 'WAV (nur Ton)', extension: 'wav', description: 'Tonspur verlustfrei als WAV' },
};

/** Wert für das accept-Attribut: Endungen und MIME-Typen aller Eingabeformate. */
export function videoAcceptAttribute(): string {
  const parts = new Set<string>();
  for (const format of VIDEO_INPUT_FORMATS) {
    for (const extension of VIDEO_INPUT_INFO[format].extensions) parts.add(`.${extension}`);
    for (const mime of VIDEO_INPUT_INFO[format].mimes) parts.add(mime);
  }
  return [...parts].join(',');
}

export function isVideoFormat(value: unknown): value is VideoFormat {
  return typeof value === 'string' && (VIDEO_FORMATS as readonly string[]).includes(value);
}

export function isVideoInputFormat(value: unknown): value is VideoInputFormat {
  return typeof value === 'string' && (VIDEO_INPUT_FORMATS as readonly string[]).includes(value);
}

/** So viele Bytes reichen für ftyp-Box bzw. EBML-Kopf mit DocType. */
export const VIDEO_SNIFF_BYTES = 64;

const ascii = (bytes: Uint8Array, start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
const QUICKTIME_BOXES = new Set(['moov', 'mdat', 'wide', 'free', 'skip']);
const MP4_BRANDS = ['iso', 'mp4', 'avc1', 'MSNV', 'dash', 'XAVC', 'mmp4', '3gp', '3g2', 'f4v '];

function matroskaDocType(head: Uint8Array): VideoInputFormat | null {
  if (head.length < 8 || head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) return null;
  const window = head.subarray(0, Math.min(head.length, 64));
  for (let i = 4; i + 2 < window.length; i++) {
    if (window[i] !== 0x42 || window[i + 1] !== 0x82) continue;
    const size = window[i + 2]!;
    if ((size & 0x80) === 0) return null;
    const length = size & 0x7f;
    if (i + 3 + length > window.length) return null;
    const docType = ascii(window, i + 3, i + 3 + length);
    return docType === 'webm' ? 'webm' : docType === 'matroska' ? 'mkv' : null;
  }
  return null;
}

/** Erkennt MP4, MOV, M4V, WebM und MKV an den Kopfbytes (wie der Server); sonst null. */
export function sniffVideo(head: Uint8Array): VideoInputFormat | null {
  if (head.length >= 12 && ascii(head, 4, 8) === 'ftyp') {
    const brand = ascii(head, 8, 12);
    if (brand === 'qt  ') return 'mov';
    if (brand.startsWith('M4V')) return 'm4v';
    return MP4_BRANDS.some((prefix) => brand.startsWith(prefix)) ? 'mp4' : null;
  }
  if (head.length >= 8 && QUICKTIME_BOXES.has(ascii(head, 4, 8))) return 'mov';
  return matroskaDocType(head);
}

export type VideoCheckResult =
  | { readonly ok: true; readonly format: VideoInputFormat }
  | { readonly ok: false; readonly code: 'file-too-large' | 'unsupported-type' };

/** Liest höchstens VIDEO_SNIFF_BYTES und prüft Größe und Signatur. */
export async function checkVideoFile(file: File, maxFileBytes: number): Promise<VideoCheckResult> {
  if (file.size > maxFileBytes) return { ok: false, code: 'file-too-large' };
  const format = sniffVideo(new Uint8Array(await file.slice(0, VIDEO_SNIFF_BYTES).arrayBuffer()));
  return format ? { ok: true, format } : { ok: false, code: 'unsupported-type' };
}

export interface VideoSettings {
  readonly format: VideoFormat;
  /** Qualität in Prozent (0–100), wirkt nur bei MP3. */
  readonly quality: number;
}

export const DEFAULT_VIDEO_QUALITY = 0.8;
export const DEFAULT_VIDEO_QUALITY_FORMATS: readonly VideoFormat[] = ['mp3'];

/** Optionen für POST /jobs; quality nur, wo sie wirkt (gleicher Idempotenzschlüssel sonst). */
export function buildVideoOptions(settings: VideoSettings, qualityFormats: readonly VideoFormat[] = DEFAULT_VIDEO_QUALITY_FORMATS): VideoServerOptions {
  const options: VideoServerOptions = { tool: 'video-convert', format: settings.format };
  if (qualityFormats.includes(settings.format)) {
    const percent = Number.isFinite(settings.quality) ? Math.min(100, Math.max(0, Math.round(settings.quality))) : DEFAULT_VIDEO_QUALITY * 100;
    options.quality = percent / 100;
  }
  return options;
}

export interface VideoLimits {
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly maxDurationSeconds: number;
  readonly maxEdge: number;
  readonly maxOutputBytes: number;
  readonly outputFormats: readonly VideoFormat[];
  readonly qualityFormats: readonly VideoFormat[];
  readonly defaultQuality: number;
}

/** Startwerte laut Vertrag, bis der Server capabilities.video meldet. */
export const DEFAULT_VIDEO_LIMITS: VideoLimits = {
  maxFiles: 30,
  maxFileBytes: 524_288_000,
  maxDurationSeconds: 1800,
  maxEdge: 4096,
  maxOutputBytes: 1_073_741_824,
  outputFormats: VIDEO_FORMATS,
  qualityFormats: DEFAULT_VIDEO_QUALITY_FORMATS,
  defaultQuality: DEFAULT_VIDEO_QUALITY,
};

const numberDe = new Intl.NumberFormat('de-DE');

/** Deutsche Texte für Fehlercodes des Videowerkzeugs; null: allgemeine Meldung aus client.ts. */
export function videoErrorMessage(code: string, limits: VideoLimits): string | null {
  switch (code) {
    case 'no-audio-stream':
      return 'Das Video enthält keine Tonspur. MP3 oder WAV lassen sich daraus nicht erzeugen; wählen Sie MP4.';
    case 'unsupported-video':
      return 'Die Datei enthält kein verwertbares Video. Für reine Tondateien wählen Sie MP3 oder WAV oder nutzen „Audio konvertieren“.';
    case 'duration-too-long':
      return `Das Video ist zu lang. Erlaubt sind höchstens ${formatDurationLimit(limits.maxDurationSeconds)} Spieldauer.`;
    case 'dimensions-too-large':
      return `Das Video ist zu groß. Erlaubt sind höchstens ${numberDe.format(limits.maxEdge)} Pixel je Kante (bis 4K).`;
    case 'result-too-large':
      return `Das Ergebnis wäre größer als erlaubt (höchstens ${formatBytes(limits.maxOutputBytes)}). Wählen Sie MP3 oder verwenden Sie ein kürzeres Video.`;
    case 'decode-failed':
      return 'Das Video konnte nicht gelesen werden. Es ist möglicherweise beschädigt oder unvollständig.';
    case 'encode-failed':
      return 'Das Ergebnis konnte nicht erzeugt werden. Bitte versuchen Sie es erneut oder wählen Sie ein anderes Zielformat.';
    case 'timeout':
      return 'Die Umwandlung hat das Zeitlimit überschritten. Versuchen Sie es mit einem kürzeren Video oder wählen Sie MP3.';
    case 'unsupported-type':
      return 'Diese Datei ist kein unterstütztes Video. Unterstützt werden MP4, MOV, M4V, WebM und MKV; erkannt wird das Format am Dateiinhalt, nicht an der Endung.';
    case 'file-too-large':
      return `Das Video ist zu groß. Erlaubt sind höchstens ${formatBytes(limits.maxFileBytes)} pro Datei.`;
    case 'service-unavailable':
      return 'Die Videoverarbeitung ist auf dem Server derzeit nicht verfügbar.';
    default:
      return null;
  }
}

/** Meldung zu einem Fehler beim Hochladen oder Umwandeln eines Videos. */
export function videoServerMessage(error: unknown, limits: VideoLimits): string {
  return (error instanceof ApiError ? videoErrorMessage(error.code, limits) : null) ?? apiMessage(error);
}
