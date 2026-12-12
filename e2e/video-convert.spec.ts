import { Buffer } from 'node:buffer';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { toAction, toSettings } from './helpers/steps';

// Die Server-API wird nachgestellt: Geprüft werden Auswahl, Optionen, Ergebnis, Fehler und Sperre
// ohne ffmpeg. Echte Umwandlungen prüfen die Python- und Go-Tests.
const capabilities = {
  image: { inputFormats: ['png'], outputFormats: ['png'], maxFileBytes: 52428800, maxPixels: 40000000, maxEdge: 16384 },
  pdf: { maxFileBytes: 100000000 },
  jobs: { ttlSeconds: 3600, maxActivePerSession: 3, maxBatchFiles: 30 },
  tools: ['video-convert'],
  video: {
    available: true, inputFormats: ['mp4', 'mov', 'm4v', 'webm', 'mkv'], outputFormats: ['mp4', 'mp3', 'wav'], qualityFormats: ['mp3'],
    defaultQuality: 0.8, maxFileBytes: 104857600, maxDurationSeconds: 1800, maxEdge: 4096, maxOutputBytes: 1073741824,
  },
};

const mov = (name = 'Urlaub.mov') => ({
  name,
  mimeType: 'video/quicktime',
  buffer: Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  \x00\x00\x02\x00qt  ', 'latin1'), Buffer.alloc(256)]),
});
const mp4 = (name = 'Clip.mp4') => ({
  name,
  mimeType: 'video/mp4',
  buffer: Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1'), Buffer.alloc(256)]),
});

async function open(page: Page, caps: object = capabilities, ready = true) {
  await page.route('**/api/v1/capabilities', route => route.fulfill({ json: caps }));
  await page.route('**/api/v1/session', route => route.fulfill({ json: { csrfToken: 'test-token' } }));
  await page.goto('/video/konvertieren');
  await expect(page.getByRole('heading', { name: 'Video konvertieren', exact: true })).toBeVisible();
  if (ready) await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeEnabled();
}

function job(result: object, extra: object = {}) {
  return { id: 'job-one', state: 'succeeded', expiresAt: new Date(Date.now() + 60_000).toISOString(), input: { size: 300, format: 'mov' }, results: [result], ...extra };
}
const mp4Result = { state: 'succeeded', size: 4096, mime: 'video/mp4', downloadName: 'Urlaub.mp4', downloadUrl: '/api/v1/jobs/job-one/results/r1', details: { format: 'mp4', durationSeconds: 12.4, remuxed: true } };
const mp3Result = { state: 'succeeded', size: 2048, mime: 'audio/mpeg', downloadName: 'Clip.mp3', downloadUrl: '/api/v1/jobs/job-one/results/r1', details: { format: 'mp3', durationSeconds: 61, remuxed: false } };

test('MOV zu MP4: Auswahl bleibt lokal, Start sendet Optionen vor der Datei, Entfernen löscht den Auftrag', async ({ page }) => {
  await open(page);
  const bodies: string[] = [];
  await page.route('**/api/v1/jobs', route => {
    bodies.push(route.request().postData() ?? '');
    return route.fulfill({ status: 202, json: job(mp4Result) });
  });
  await page.route('**/api/v1/jobs/job-one', route => route.request().method() === 'DELETE' ? route.fulfill({ status: 204 }) : route.fulfill({ json: job(mp4Result) }));
  await page.locator('input[type=file]').setInputFiles(mov());
  const row = page.locator('.file-row');
  await expect(row).toContainText('MOV');
  // Das verwendbare Video führt zu den Einstellungen; der Start liegt in Schritt 3.
  await expect(page.getByRole('radio', { name: 'MP4 (Video)' })).toBeChecked();
  await expect(page.getByLabel('MP3-Qualität')).toHaveCount(0);
  await toAction(page);
  const action = page.getByRole('button', { name: 'Konvertieren', exact: true });
  await expect(action).toBeEnabled();
  expect(bodies).toHaveLength(0);
  await action.click();
  const link = row.getByRole('link', { name: /Herunterladen/ });
  await expect(link).toHaveAttribute('download', 'Urlaub.mp4');
  expect(bodies).toHaveLength(1);
  const body = bodies[0]!;
  expect(body.indexOf('name="options"')).toBeLessThan(body.indexOf('name="file"'));
  expect(body).toContain('{"tool":"video-convert","format":"mp4"}');
  const result = row.getByRole('group', { name: 'Ergebnis', exact: true });
  await expect(result).toContainText('Umverpackt, ohne Neukodierung');
  await expect(result).toContainText('00:12');
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  const deletion = page.waitForResponse(response => response.request().method() === 'DELETE');
  await row.getByRole('button', { name: /entfernen/i }).click();
  expect((await deletion).ok()).toBe(true);
  await expect(row).toHaveCount(0);
});

test('MP4 zu MP3 sendet die Qualität, WAV nicht', async ({ page }) => {
  await open(page);
  const options: string[] = [];
  await page.route('**/api/v1/jobs', route => {
    options.push(/name="options"\r\n\r\n(.*)\r\n/.exec(route.request().postData() ?? '')?.[1] ?? '');
    return route.fulfill({ status: 202, json: job(mp3Result, { input: { size: 300, format: 'mp4' } }) });
  });
  await page.locator('input[type=file]').setInputFiles(mp4());
  await page.getByRole('radio', { name: 'MP3 (nur Ton)' }).check();
  const slider = page.getByLabel('MP3-Qualität');
  await expect(slider).toHaveValue('80');
  await slider.fill('60');
  await toAction(page);
  await page.getByRole('button', { name: 'Konvertieren', exact: true }).click();
  const row = page.locator('.file-row');
  await expect(row.getByRole('link', { name: /Herunterladen/ })).toHaveAttribute('download', 'Clip.mp3');
  expect(options).toEqual(['{"tool":"video-convert","format":"mp3","quality":0.6}']);
  await toSettings(page);
  await page.getByRole('radio', { name: 'WAV (nur Ton)' }).check();
  await expect(page.getByText('Die Einstellungen wurden geändert.')).toBeVisible();
  await toAction(page);
  await page.getByRole('button', { name: 'Konvertieren', exact: true }).click();
  await expect.poll(() => options.length).toBe(2);
  expect(options[1]).toBe('{"tool":"video-convert","format":"wav"}');
});

test('Video ohne Tonspur meldet den Fehler deutsch und ohne Download', async ({ page }) => {
  await open(page);
  await page.route('**/api/v1/jobs', route => route.fulfill({ status: 202, json: job(
    { state: 'failed', size: null, mime: 'audio/mpeg', downloadName: 'Clip.mp3', downloadUrl: null, details: null, error: { code: 'no-audio-stream' } },
    { state: 'failed', error: { code: 'no-audio-stream' } },
  ) }));
  await page.locator('input[type=file]').setInputFiles(mp4());
  await page.getByRole('radio', { name: 'MP3 (nur Ton)' }).check();
  await toAction(page);
  await page.getByRole('button', { name: 'Konvertieren', exact: true }).click();
  await expect(page.locator('.file-row[data-status="error"]')).toContainText('Das Video enthält keine Tonspur.');
  await expect(page.locator('a[download]')).toHaveCount(0);
});

test('Fremde Dateien werden vor dem Upload abgelehnt', async ({ page }) => {
  await open(page);
  const creates: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/v1/jobs')) creates.push(request.url()); });
  await page.locator('input[type=file]').setInputFiles({ name: 'liste.mp4', mimeType: 'video/mp4', buffer: Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n') });
  await expect(page.locator('.file-row[data-status="invalid"]')).toContainText('kein unterstütztes Video');
  await toAction(page);
  await expect(page.getByRole('button', { name: 'Konvertieren', exact: true })).toBeDisabled();
  expect(creates).toHaveLength(0);
});

test('Ohne ffmpeg auf dem Server bleibt das Werkzeug gesperrt', async ({ page }) => {
  await open(page, { ...capabilities, tools: [], video: { ...capabilities.video, available: false } }, false);
  await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeDisabled();
  await toAction(page);
  await expect(page.getByRole('button', { name: 'Konvertieren', exact: true })).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('Der Verarbeitungsserver ist nicht verfügbar.');
});
