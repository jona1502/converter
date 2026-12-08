import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/lib/api/client';
import {
  DEFAULT_VIDEO_LIMITS,
  buildVideoOptions,
  checkVideoFile,
  sniffVideo,
  videoAcceptAttribute,
  videoErrorMessage,
  videoServerMessage,
} from '../../src/lib/video';
import { formatBytes } from '../../src/lib/format';
import { ascii, concat } from './helpers/bytes';

const box = (kind: string, brand: string) => concat(Uint8Array.of(0, 0, 0, 0x20), ascii(`${kind}${brand}\x00\x00\x02\x00`));
const ebml = (docType: string) =>
  concat(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0xa3, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x80 | docType.length), ascii(docType));

describe('Videoerkennung an den Kopfbytes', () => {
  it('erkennt MP4, MOV, M4V, WebM und MKV wie der Server', () => {
    expect(sniffVideo(box('ftyp', 'isom'))).toBe('mp4');
    expect(sniffVideo(box('ftyp', 'mp42'))).toBe('mp4');
    expect(sniffVideo(box('ftyp', 'qt  '))).toBe('mov');
    expect(sniffVideo(box('moov', 'mvhd'))).toBe('mov');
    expect(sniffVideo(box('ftyp', 'M4V '))).toBe('m4v');
    expect(sniffVideo(ebml('webm'))).toBe('webm');
    expect(sniffVideo(ebml('matroska'))).toBe('mkv');
  });

  it('lehnt Bilder, Audio, Playlists und Unbekanntes ab', () => {
    for (const head of [box('ftyp', 'avif'), box('ftyp', 'heic'), box('ftyp', 'M4A '), ebml('xyz'), ascii('#EXTM3U\n'), ascii('RIFF\0\0\0\0AVI '), new Uint8Array(0)]) {
      expect(sniffVideo(head)).toBeNull();
    }
  });

  it('prüft Größe vor dem Lesen und Signatur danach', async () => {
    const mov = new File([box('ftyp', 'qt  ') as Uint8Array<ArrayBuffer>], 'clip.mov');
    expect(await checkVideoFile(mov, 1000)).toEqual({ ok: true, format: 'mov' });
    expect(await checkVideoFile(mov, 10)).toEqual({ ok: false, code: 'file-too-large' });
    expect(await checkVideoFile(new File(['hallo'], 'x.mp4'), 1000)).toEqual({ ok: false, code: 'unsupported-type' });
  });

  it('bietet Endungen und MIME-Typen im accept-Attribut an', () => {
    const accept = videoAcceptAttribute().split(',');
    expect(accept).toEqual(expect.arrayContaining(['.mp4', '.mov', '.m4v', '.webm', '.mkv', 'video/mp4', 'video/quicktime']));
  });
});

describe('Serveroptionen', () => {
  it('sendet quality nur bei MP3 und begrenzt sie auf 0–1', () => {
    expect(buildVideoOptions({ format: 'mp4', quality: 80 })).toEqual({ tool: 'video-convert', format: 'mp4' });
    expect(buildVideoOptions({ format: 'wav', quality: 10 })).toEqual({ tool: 'video-convert', format: 'wav' });
    expect(buildVideoOptions({ format: 'mp3', quality: 80 })).toEqual({ tool: 'video-convert', format: 'mp3', quality: 0.8 });
    expect(buildVideoOptions({ format: 'mp3', quality: 250 })).toEqual({ tool: 'video-convert', format: 'mp3', quality: 1 });
    expect(buildVideoOptions({ format: 'mp3', quality: Number.NaN })).toEqual({ tool: 'video-convert', format: 'mp3', quality: 0.8 });
  });
});

describe('Fehlertexte', () => {
  it('erklärt fehlende Tonspur und Grenzen auf Deutsch', () => {
    expect(videoErrorMessage('no-audio-stream', DEFAULT_VIDEO_LIMITS)).toBe(
      'Das Video enthält keine Tonspur. MP3 oder WAV lassen sich daraus nicht erzeugen; wählen Sie MP4.',
    );
    expect(videoErrorMessage('duration-too-long', DEFAULT_VIDEO_LIMITS)).toContain('30');
    expect(videoErrorMessage('dimensions-too-large', DEFAULT_VIDEO_LIMITS)).toContain('4.096');
    expect(videoErrorMessage('file-too-large', DEFAULT_VIDEO_LIMITS)).toContain(formatBytes(104_857_600));
    expect(videoErrorMessage('session-required', DEFAULT_VIDEO_LIMITS)).toBeNull();
  });

  it('fällt für unbekannte Codes auf die allgemeine Meldung zurück', () => {
    expect(videoServerMessage(new ApiError('no-audio-stream'), DEFAULT_VIDEO_LIMITS)).toMatch(/keine Tonspur/);
    expect(videoServerMessage(new ApiError('session-required'), DEFAULT_VIDEO_LIMITS)).toMatch(/Sitzung/);
    expect(videoServerMessage(new TypeError('offline'), DEFAULT_VIDEO_LIMITS)).toMatch(/nicht erreichbar/);
  });
});
