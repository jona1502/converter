import { Buffer } from 'node:buffer';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { toAction } from './helpers/steps';

// Die Server-API wird nachgestellt: Geprüft werden Bedienung, Optionen, lokale Prüfung, Fehler und Löschung.
const capabilities = {
  image: { inputFormats: ['png'], outputFormats: ['png'], maxFileBytes: 52428800, maxPixels: 40000000, maxEdge: 16384 },
  pdf: { maxFileBytes: 100000000 },
  jobs: { ttlSeconds: 3600, maxActivePerSession: 3, maxBatchFiles: 30 },
  tools: ['docx-pdf'],
  docxPdf: { available: true, inputExtensions: ['docx'], maxFileBytes: 20971520, maxUncompressedBytes: 209715200, maxOutputBytes: 52428800, maxPages: 500 },
};

/** Nur Signatur und Endung zählen lokal; den Inhalt prüft der (hier nachgestellte) Server. */
const docx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]), Buffer.alloc(200)]);
const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(200)]);
/** Passwortgeschützte DOCX: OLE2-Container mit dem Datenstrom EncryptionInfo (Name in UTF-16LE). */
const protectedDocx = Buffer.concat([ole, Buffer.from('EncryptionInfo', 'utf16le'), Buffer.alloc(64)]);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

async function open(page: Page, caps: object = capabilities, ready = true) {
  await page.route('**/api/v1/capabilities', route => route.fulfill({ json: caps }));
  await page.route('**/api/v1/session', route => route.fulfill({ json: { csrfToken: 'test-token' } }));
  await page.goto('/pdf/aus-word');
  await expect(page.getByRole('heading', { name: 'Word zu PDF', exact: true })).toBeVisible();
  if (ready) await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeEnabled();
}

function job(result: object, extra: object = {}) {
  return { id: 'job-one', state: 'succeeded', expiresAt: new Date(Date.now() + 60_000).toISOString(), input: { size: 208 }, results: [result], ...extra };
}
const pdf = (pageCount: number) => ({ state: 'succeeded', size: 2048, mime: 'application/pdf', downloadName: 'Bericht.pdf', downloadUrl: '/api/v1/jobs/job-one/results/r1', details: { pageCount } });
const failed = (code: string) => job({ state: 'failed', size: null, mime: 'application/pdf', downloadName: 'x.pdf', downloadUrl: null, details: null, error: { code } }, { state: 'failed', error: { code } });
const optionsOf = (body: string) => /name="options"\r\n\r\n(.*)\r\n/.exec(body)?.[1] ?? '';

test('Auswahl bleibt lokal; Start sendet nur das Werkzeug vor der Datei; Entfernen löscht den Auftrag', async ({ page }) => {
  await open(page);
  const bodies: string[] = [];
  await page.route('**/api/v1/jobs', route => {
    bodies.push(route.request().postData() ?? '');
    return route.fulfill({ status: 202, json: job(pdf(3)) });
  });
  await page.route('**/api/v1/jobs/job-one', route => route.request().method() === 'DELETE' ? route.fulfill({ status: 204 }) : route.fulfill({ json: job(pdf(3)) }));
  await page.locator('input[type=file]').setInputFiles({ name: 'Bericht.docx', mimeType: DOCX, buffer: docx });
  const row = page.locator('.file-row');
  await expect(row).toContainText('Word-Dokument');
  // Das verwendbare Dokument führt zu den Einstellungen: nur Hinweise, keine Auswahlfelder.
  await expect(page.getByText(/Das Layout kann leicht von Microsoft Word abweichen/)).toBeVisible();
  await expect(page.getByText(/Fehlende Schriften werden durch ähnliche ersetzt/)).toBeVisible();
  await expect(page.getByText(/Verknüpfte Dateien und Makros werden nicht geladen/)).toBeVisible();
  await toAction(page);
  const action = page.getByRole('button', { name: 'PDF erstellen', exact: true });
  await expect(action).toBeEnabled();
  expect(bodies).toHaveLength(0);
  await action.click();
  const link = row.getByRole('link', { name: /Herunterladen/ });
  await expect(link).toHaveAttribute('download', 'Bericht.pdf');
  expect(bodies).toHaveLength(1);
  const body = bodies[0]!;
  expect(body.indexOf('name="options"')).toBeLessThan(body.indexOf('name="file"'));
  expect(optionsOf(body)).toBe('{"tool":"docx-pdf"}');
  const result = row.getByRole('group', { name: 'Ergebnis', exact: true });
  await expect(result).toContainText('PDF');
  await expect(result).toContainText('3 Seiten');
  await expect(result).toContainText('Bericht.pdf');
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  const deletion = page.waitForResponse(response => response.request().method() === 'DELETE');
  await row.getByRole('button', { name: /entfernen/i }).click();
  expect((await deletion).ok()).toBe(true);
  await expect(row).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeFocused();
});

test('Eine Seite erscheint in der Einzahl', async ({ page }) => {
  await open(page);
  await page.route('**/api/v1/jobs', route => route.fulfill({ status: 202, json: job(pdf(1)) }));
  await page.locator('input[type=file]').setInputFiles({ name: 'Brief.docx', mimeType: DOCX, buffer: docx });
  await toAction(page);
  await page.getByRole('button', { name: 'PDF erstellen', exact: true }).click();
  await expect(page.locator('.file-row').getByRole('group', { name: 'Ergebnis', exact: true })).toContainText(/1 Seite(?!n)/);
});

test('Altes .doc, geschützte Dokumente und fremde Dateien verhindern jeden Upload', async ({ page }) => {
  await open(page);
  const creates: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/v1/jobs')) creates.push(request.url()); });
  const button = page.getByRole('button', { name: 'PDF erstellen', exact: true });
  for (const [name, buffer, text] of [
    ['alt.doc', ole, 'alte Word-Format (.doc)'],
    ['geheim.docx', protectedDocx, 'passwortgeschützt'],
    ['notiz.docx', Buffer.from('Hallo Welt'), 'kein Word-Dokument'],
  ] as const) {
    await page.locator('input[type=file]').setInputFiles({ name, mimeType: DOCX, buffer });
    await expect(page.locator('.field-error')).toContainText(text);
    await toAction(page);
    await expect(button).toBeDisabled();
    await page.getByRole('button', { name: 'Alle entfernen', exact: true }).click();
  }
  expect(creates).toHaveLength(0);
});

test('Serverfehler erscheinen deutsch und ohne Download', async ({ page }) => {
  await open(page);
  let code = 'result-too-large';
  await page.route('**/api/v1/jobs', route => route.fulfill({ status: 202, json: failed(code) }));
  await page.locator('input[type=file]').setInputFiles({ name: 'Riesig.docx', mimeType: DOCX, buffer: docx });
  await toAction(page);
  await page.getByRole('button', { name: 'PDF erstellen', exact: true }).click();
  const error = page.locator('.file-row[data-status="error"] .field-error');
  await expect(error).toContainText('500 Seiten');
  await expect(page.locator('a[download]')).toHaveCount(0);
  code = 'encode-failed';
  await toAction(page);
  await page.getByRole('button', { name: 'PDF erstellen', exact: true }).click();
  await expect(error).toContainText('LibreOffice konnte das Dokument nicht umwandeln.');
  code = 'parse-failed';
  await toAction(page);
  await page.getByRole('button', { name: 'PDF erstellen', exact: true }).click();
  await expect(error).toContainText('beschädigt oder keine Word-Datei');
  await expect(page.locator('a[download]')).toHaveCount(0);
});

test('Ohne bestätigte Probe bleibt das Werkzeug gesperrt', async ({ page }) => {
  await open(page, { ...capabilities, tools: [], docxPdf: { ...capabilities.docxPdf, available: false } }, false);
  await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeDisabled();
  await toAction(page);
  await expect(page.getByRole('button', { name: 'PDF erstellen', exact: true })).toBeDisabled();
});
