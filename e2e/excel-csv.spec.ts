import { Buffer } from 'node:buffer';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { toAction } from './helpers/steps';

// Die Server-API wird nachgestellt: Geprüft werden Bedienung, Optionen, lokale Prüfung, Fehler und Löschung.
const capabilities = {
  image: { inputFormats: ['png'], outputFormats: ['png'], maxFileBytes: 52428800, maxPixels: 40000000, maxEdge: 16384 },
  pdf: { maxFileBytes: 100000000 },
  jobs: { ttlSeconds: 3600, maxActivePerSession: 3, maxBatchFiles: 30 },
  tools: ['excel-csv'],
  spreadsheet: {
    available: true, inputExtensions: ['xlsx', 'xlsm'], delimiters: [';', ','], encodings: ['utf-8-sig', 'utf-8'],
    maxFileBytes: 20971520, maxUncompressedBytes: 209715200, maxCells: 1000000, maxSheets: 100, maxOutputBytes: 104857600,
  },
};

/** Nur Signatur und Endung zählen lokal; den Inhalt prüft der (hier nachgestellte) Server. */
const workbook = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]), Buffer.alloc(200)]);
const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(200)]);
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function open(page: Page, caps: object = capabilities, ready = true) {
  await page.route('**/api/v1/capabilities', route => route.fulfill({ json: caps }));
  await page.route('**/api/v1/session', route => route.fulfill({ json: { csrfToken: 'test-token' } }));
  await page.goto('/daten/excel-csv');
  await expect(page.getByRole('heading', { name: 'Excel zu CSV', exact: true })).toBeVisible();
  if (ready) await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeEnabled();
}

function job(result: object, extra: object = {}) {
  return { id: 'job-one', state: 'succeeded', expiresAt: new Date(Date.now() + 60_000).toISOString(), input: { size: 208 }, results: [result], ...extra };
}
const csv = { state: 'succeeded', size: 1024, mime: 'text/csv', downloadName: 'Umsatz.csv', downloadUrl: '/api/v1/jobs/job-one/results/r1', details: { sheetCount: 1, sourceSheetCount: 3, rowCount: 42, archive: false } };
const archive = { state: 'succeeded', size: 4096, mime: 'application/zip', downloadName: 'Umsatz-csv.zip', downloadUrl: '/api/v1/jobs/job-one/results/r1', details: { sheetCount: 3, sourceSheetCount: 3, rowCount: 1200, archive: true } };
const optionsOf = (body: string) => /name="options"\r\n\r\n(.*)\r\n/.exec(body)?.[1] ?? '';

test('Auswahl bleibt lokal; Start sendet Standardoptionen vor der Datei; Entfernen löscht den Auftrag', async ({ page }) => {
  await open(page);
  const bodies: string[] = [];
  const deletions: string[] = [];
  await page.route('**/api/v1/jobs', route => {
    bodies.push(route.request().postData() ?? '');
    return route.fulfill({ status: 202, json: job(csv) });
  });
  await page.route('**/api/v1/jobs/job-one', route => route.request().method() === 'DELETE' ? (deletions.push('x'), route.fulfill({ status: 204 })) : route.fulfill({ json: job(csv) }));
  await page.locator('input[type=file]').setInputFiles({ name: 'Umsatz.xlsx', mimeType: XLSX, buffer: workbook });
  const row = page.locator('.file-row');
  await expect(row).toContainText('Excel-Arbeitsmappe');
  // Die verwendbare Mappe führt zu den Einstellungen; der Start liegt in Schritt 3.
  await expect(page.getByText('Ergebnis: eine CSV-Datei mit dem ersten Tabellenblatt.')).toBeVisible();
  await expect(page.getByRole('radio', { name: /Semikolon/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /UTF-8 mit BOM/ })).toBeChecked();
  await toAction(page);
  const action = page.getByRole('button', { name: 'CSV erstellen', exact: true });
  await expect(action).toBeEnabled();
  expect(bodies).toHaveLength(0);
  await action.click();
  const link = row.getByRole('link', { name: /Herunterladen/ });
  await expect(link).toHaveAttribute('download', 'Umsatz.csv');
  expect(bodies).toHaveLength(1);
  const body = bodies[0]!;
  expect(body.indexOf('name="options"')).toBeLessThan(body.indexOf('name="file"'));
  expect(optionsOf(body)).toBe('{"tool":"excel-csv","sheets":"first","delimiter":";","encoding":"utf-8-sig"}');
  const result = row.getByRole('group', { name: 'Ergebnis', exact: true });
  await expect(result).toContainText('CSV-Datei');
  await expect(result).toContainText('1 von 3');
  await expect(result).toContainText('Semikolon');
  expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);
  const deletion = page.waitForResponse(response => response.request().method() === 'DELETE');
  await row.getByRole('button', { name: /entfernen/i }).click();
  expect((await deletion).ok()).toBe(true);
  await expect(row).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeFocused();
});

test('Alle Tabellenblätter mit Komma und ohne BOM ergeben ein ZIP', async ({ page }) => {
  await open(page);
  const options: string[] = [];
  await page.route('**/api/v1/jobs', route => {
    options.push(optionsOf(route.request().postData() ?? ''));
    return route.fulfill({ status: 202, json: job(archive) });
  });
  await page.locator('input[type=file]').setInputFiles({ name: 'Umsatz.xlsm', mimeType: 'application/vnd.ms-excel.sheet.macroEnabled.12', buffer: workbook });
  await page.getByRole('radio', { name: /Alle Tabellenblätter/ }).check();
  await page.getByRole('radio', { name: /Komma/ }).check();
  await page.getByRole('radio', { name: /UTF-8 ohne BOM/ }).check();
  await expect(page.getByText('Ergebnis: ein ZIP-Archiv mit einer CSV-Datei je Tabellenblatt.')).toBeVisible();
  await toAction(page);
  await page.getByRole('button', { name: 'CSV erstellen', exact: true }).click();
  const row = page.locator('.file-row');
  await expect(row.getByRole('link', { name: /Herunterladen/ })).toHaveAttribute('download', 'Umsatz-csv.zip');
  await expect(row.getByRole('group', { name: 'Ergebnis', exact: true })).toContainText('ZIP mit 3 CSV-Dateien');
  expect(options).toEqual(['{"tool":"excel-csv","sheets":"all","delimiter":",","encoding":"utf-8"}']);
});

test('Altes .xls, geschützte Mappen und fremde Dateien verhindern jeden Upload', async ({ page }) => {
  await open(page);
  const creates: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/v1/jobs')) creates.push(request.url()); });
  const button = page.getByRole('button', { name: 'CSV erstellen', exact: true });
  for (const [name, buffer, text] of [
    ['alt.xls', ole, 'alte Excel-Format (.xls)'],
    ['geheim.xlsx', ole, 'passwortgeschützt'],
    ['daten.xlsx', Buffer.from('Name;Wert\nA;1\n'), 'keine Excel-Arbeitsmappe'],
  ] as const) {
    await page.locator('input[type=file]').setInputFiles({ name, mimeType: XLSX, buffer });
    await expect(page.locator('.field-error')).toContainText(text);
    await toAction(page);
    await expect(button).toBeDisabled();
    await page.getByRole('button', { name: 'Alle entfernen', exact: true }).click();
  }
  expect(creates).toHaveLength(0);
});

test('Serverfehler erscheinen deutsch und ohne Download', async ({ page }) => {
  await open(page);
  await page.route('**/api/v1/jobs', route => route.fulfill({ status: 202, json: job({ state: 'failed', size: null, mime: 'text/csv', downloadName: 'x.csv', downloadUrl: null, details: null, error: { code: 'result-too-large' } }, { state: 'failed', error: { code: 'result-too-large' } }) }));
  await page.locator('input[type=file]').setInputFiles({ name: 'Riesig.xlsx', mimeType: XLSX, buffer: workbook });
  await toAction(page);
  await page.getByRole('button', { name: 'CSV erstellen', exact: true }).click();
  await expect(page.locator('.file-row[data-status="error"] .field-error')).toContainText('1.000.000 Zellen');
  await expect(page.locator('a[download]')).toHaveCount(0);
});

test('Ohne bestätigte Probe bleibt das Werkzeug gesperrt', async ({ page }) => {
  await open(page, { ...capabilities, tools: [], spreadsheet: { ...capabilities.spreadsheet, available: false } }, false);
  await expect(page.getByRole('button', { name: 'Dateien auswählen', exact: true })).toBeDisabled();
  await toAction(page);
  await expect(page.getByRole('button', { name: 'CSV erstellen', exact: true })).toBeDisabled();
});
