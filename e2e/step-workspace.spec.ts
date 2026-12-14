import { Buffer } from 'node:buffer';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { goToStep, stepButton, stepNav, toAction, toSelection, toSettings } from './helpers/steps';

// Schrittarbeitsbereich der Werkzeuge (ToolWorkspace) am Beispiel „Bilder konvertieren“.
// API-Doubles ersetzen den Server; geprüft werden Bedienung und Fokus, keine echte Kodierung.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const png = (name = 'bild.png') => ({ name, mimeType: 'image/png', buffer: PNG });
const broken = (name = 'kaputt.png') => ({ name, mimeType: 'image/png', buffer: Buffer.from('kein Bild') });

function job(id = 'step-job') {
  return {
    id, tool: 'image-convert', state: 'succeeded', phase: null, progress: null, analysis: null, error: null, cancelRequested: false,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
    input: { name: 'bild.png', format: 'png', size: PNG.length, width: 1, height: 1 },
    results: [{ id: `${id}-r`, level: null, state: 'succeeded', size: 70, mime: 'image/png', downloadName: 'bild.png',
      downloadUrl: `/api/v1/jobs/${id}/results/${id}-r`, details: { format: 'png', width: 1, height: 1 }, error: null }],
  };
}

/** Öffnet das Werkzeug mit API-Doubles; `uploads` zählt alles, was als Auftrag den Server erreichen würde. */
async function open(page: Page, { width = 1440 }: { width?: number } = {}) {
  const uploads: string[] = [];
  const deletes: string[] = [];
  await page.setViewportSize({ width, height: 900 });
  await page.route('**/api/v1/capabilities', route => route.fulfill({ json: {
    tools: ['image-convert'],
    image: { inputFormats: ['png'], outputFormats: ['jpeg', 'png', 'webp', 'bmp', 'ico'], maxFileBytes: 52428800, maxPixels: 40000000, maxEdge: 16384 },
    pdf: { maxFileBytes: 100000000 }, jobs: { ttlSeconds: 3600, maxActivePerSession: 3, maxBatchFiles: 30 },
  } }));
  await page.route('**/api/v1/session', route => route.fulfill({ json: { csrfToken: 'step-test' } }));
  await page.route('**/api/v1/jobs/*', route => {
    if (route.request().method() === 'DELETE') deletes.push(route.request().url());
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/v1/jobs', route => { uploads.push(route.request().url()); return route.fulfill({ status: 202, json: job() }); });
  await page.goto('/bilder/konvertieren');
  // Erst nach der Hydration Dateien setzen, sonst geht die Auswahl unter Last verloren.
  await expect(picker(page)).toBeEnabled();
  return { uploads, deletes };
}

const picker = (page: Page) => page.getByRole('button', { name: 'Dateien auswählen', exact: true });
const choose = (page: Page, files: Parameters<ReturnType<Page['locator']>['setInputFiles']>[0]) => page.locator('input[type=file]').setInputFiles(files);
const results = (page: Page) => page.getByRole('region', { name: 'Dateien und Ergebnisse', exact: true });
const panel = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const stepPanels = (page: Page) => page.getByRole('region', { name: /^[123]\. / });
const start = (page: Page) => page.getByRole('button', { name: 'Konvertieren', exact: true });
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('zeigt genau ein Schrittpanel und immer die Ergebnisse; die Schrittknöpfe wechseln es', async ({ page }) => {
  await open(page);
  await expect(stepNav(page).getByRole('button')).toHaveText([/^1\.\s*Bilder auswählen$/, /^2\.\s*Einstellungen$/, /^3\.\s*Konvertieren$/]);
  await expect(stepButton(page, 1)).toHaveAttribute('aria-current', 'step');
  await expect(stepPanels(page)).toHaveCount(1);
  await expect(panel(page, '1. Bilder auswählen')).toBeVisible();
  await expect(results(page)).toBeVisible();
  await expect(results(page).getByRole('heading', { name: 'Dateien und Ergebnisse', level: 2, exact: true })).toBeVisible();
  for (const [step, name] of [[2, '2. Einstellungen'], [3, '3. Konvertieren'], [1, '1. Bilder auswählen']] as const) {
    await goToStep(page, step);
    await expect(stepPanels(page)).toHaveCount(1);
    await expect(panel(page, name)).toBeVisible();
    await expect(stepNav(page).locator('[aria-current="step"]')).toHaveCount(1);
    await expect(results(page)).toBeVisible();
  }
});

test('eine gültige Auswahl führt automatisch zu den Einstellungen und setzt den Fokus auf das Panel', async ({ page }) => {
  const { uploads } = await open(page);
  await choose(page, png());
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  await expect(panel(page, '2. Einstellungen')).toBeVisible();
  await expect(panel(page, '2. Einstellungen')).toBeFocused();
  await expect(page.getByLabel('Zielformat', { exact: true })).toBeVisible();
  await expect(page.locator('.file-row')).toHaveCount(1);
  expect(uploads).toEqual([]);
});

test('Auto-Weiter nimmt keinem fremden Bedienelement den Fokus', async ({ page }) => {
  await open(page);
  const brand = page.getByRole('banner').getByRole('link', { name: 'MI converter' });
  await brand.focus();
  await expect(brand).toBeFocused();
  await choose(page, png());
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  await expect(brand).toBeFocused();
});

test('Auto-Weiter vom Auswahl-Button aus folgt dem Fokus ins neue Panel', async ({ page }) => {
  await open(page);
  await picker(page).focus();
  await choose(page, png());
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  await expect(panel(page, '2. Einstellungen')).toBeFocused();
});

test('keine Weiterleitung, solange die einzige Datei nicht verwendbar ist', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('button', { name: 'Weiter', exact: true })).toHaveCount(0);
  await choose(page, broken());
  await expect(page.locator('.file-row')).toHaveCount(1);
  await expect(page.locator('.file-row')).toContainText('Nicht verwendbar');
  await expect(stepButton(page, 1)).toHaveAttribute('aria-current', 'step');
  await expect(panel(page, '1. Bilder auswählen')).toBeVisible();
  // „Weiter“ erscheint, sobald Dateien gelistet sind; es führt ausdrücklich zu den Einstellungen.
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  await toSelection(page);
  // Eine zusätzliche gültige Datei macht die Auswahl verwendbar.
  await choose(page, png());
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
});

test('„Weiter“ fokussiert das neu gezeigte Panel; ein Schrittknopf behält den Fokus', async ({ page }) => {
  await open(page);
  await choose(page, png());
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  await expect(page.getByRole('button', { name: 'Weiter', exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();
  await expect(stepButton(page, 3)).toHaveAttribute('aria-current', 'step');
  await expect(panel(page, '3. Konvertieren')).toBeFocused();
  // Schritt 3 hat kein „Weiter“; zurück geht es über die Schrittknöpfe, per Tastatur ohne Fokusverlust.
  await expect(page.getByRole('button', { name: 'Weiter', exact: true })).toHaveCount(0);
  await stepButton(page, 1).focus();
  await page.keyboard.press('Enter');
  await expect(stepButton(page, 1)).toHaveAttribute('aria-current', 'step');
  await expect(stepButton(page, 1)).toBeFocused();
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  await expect(panel(page, '2. Einstellungen')).toBeFocused();
});

test('Einstellungen sind vor der Dateiwahl und nach einem Lauf erreichbar, ohne die Ergebnisse zu verlieren', async ({ page }) => {
  const { uploads } = await open(page);
  await toSettings(page);
  await expect(page.getByLabel('Zielformat', { exact: true })).toBeEnabled();
  await page.getByLabel('Zielformat', { exact: true }).selectOption('webp');
  // Auswahl im Schritt Einstellungen: kein automatischer Wechsel, auch nicht zum Start.
  await choose(page, png());
  await expect(page.locator('.file-row')).toHaveCount(1);
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  await toAction(page);
  await start(page).click();
  await expect(results(page).getByRole('link', { name: /Herunterladen/ })).toBeVisible();
  // Nach dem Lauf ist die Schrittkarte zugeklappt, nur die Ergebnisse bleiben sichtbar.
  await expect(stepNav(page)).toBeHidden();
  await expect(page.getByRole('button', { name: 'Einstellungen ändern', exact: true })).toBeVisible();
  expect(uploads).toHaveLength(1);
  await toSettings(page);
  await expect(page.getByLabel('Zielformat', { exact: true })).toHaveValue('webp');
  await page.getByLabel('Zielformat', { exact: true }).selectOption('png');
  await expect(results(page).getByText(/Die Einstellungen wurden geändert/)).toBeVisible();
  await expect(results(page).getByRole('link', { name: /Herunterladen/ })).toBeVisible();
  expect(uploads).toHaveLength(1);
});

test('Auswahlmeldung bleibt nach dem automatischen Wechsel sichtbar', async ({ page }) => {
  await open(page);
  await choose(page, Array.from({ length: 31 }, (_, index) => png(`bild-${index}.png`)));
  await expect(page.locator('.file-row')).toHaveCount(30);
  await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
  const alert = results(page).getByRole('alert');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('1 Datei wurde nicht hinzugefügt');
});

test('„Alle entfernen“ führt zu Schritt 1 zurück und fokussiert den Auswahl-Button', async ({ page }) => {
  const { uploads } = await open(page);
  await choose(page, png());
  await toAction(page);
  await start(page).click();
  await expect(results(page).getByRole('link', { name: /Herunterladen/ })).toBeVisible();
  await results(page).getByRole('button', { name: 'Alle entfernen', exact: true }).click();
  await expect(page.locator('.file-row')).toHaveCount(0);
  await expect(stepButton(page, 1)).toHaveAttribute('aria-current', 'step');
  await expect(panel(page, '1. Bilder auswählen')).toBeVisible();
  await expect(picker(page)).toBeFocused();
  await expect(results(page).getByRole('button', { name: 'Alle entfernen', exact: true })).toBeDisabled();
  expect(uploads).toHaveLength(1);
});

test('Entfernen der letzten Zeile führt zu Schritt 1 zurück und fokussiert den Auswahl-Button', async ({ page }) => {
  await open(page);
  await choose(page, [png('a.png'), png('b.png')]);
  await toAction(page);
  await page.getByRole('button', { name: 'Datei a.png entfernen', exact: true }).click();
  await expect(page.locator('.file-row')).toHaveCount(1);
  await expect(stepButton(page, 3)).toHaveAttribute('aria-current', 'step');
  await page.getByRole('button', { name: 'Datei b.png entfernen', exact: true }).click();
  await expect(page.locator('.file-row')).toHaveCount(0);
  await expect(stepButton(page, 1)).toHaveAttribute('aria-current', 'step');
  await expect(picker(page)).toBeFocused();
});

test('nichts wird hochgeladen, bevor der Start ausdrücklich gedrückt wird', async ({ page }) => {
  const { uploads } = await open(page);
  await choose(page, [png('a.png'), png('b.png')]);
  await page.getByLabel('Zielformat', { exact: true }).selectOption('jpeg');
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();
  await expect(start(page)).toBeEnabled();
  await toSettings(page);
  await toSelection(page);
  await toAction(page);
  expect(uploads).toEqual([]);
  await start(page).click();
  await expect(results(page).getByRole('link', { name: /Herunterladen/ })).toHaveCount(2);
  expect(uploads).toHaveLength(2);
});

for (const width of [320, 1440]) {
  test(`${width} px: kein Überlauf in keinem Schritt, Schrittknöpfe bleiben im Fenster`, async ({ page }) => {
    await open(page, { width });
    await choose(page, { ...png(), name: `${'langer-dateiname-'.repeat(8)}.png` });
    await expect(stepButton(page, 2)).toHaveAttribute('aria-current', 'step');
    for (const step of [1, 2, 3] as const) {
      await goToStep(page, step);
      expect(await overflow(page), `Schritt ${step}`).toBeLessThanOrEqual(0);
      for (const number of [1, 2, 3] as const) {
        const box = await stepButton(page, number).boundingBox();
        expect(box, `Schritt ${number} sichtbar`).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        expect(box!.height).toBeGreaterThanOrEqual(44);
      }
    }
    // Der Name jedes Schritts bleibt auch dort zugänglich, wo nur die Nummer sichtbar ist.
    await expect(stepButton(page, 1)).toHaveAccessibleName(/Bilder auswählen/);
    await expect(stepButton(page, 3)).toHaveAccessibleName(/Konvertieren/);
    await expect(page.locator('main [style]')).toHaveCount(0);
  });
}

test('jeder Schritt ist ohne axe-Verstöße', async ({ page }) => {
  await open(page, { width: 390 });
  await choose(page, png());
  for (const step of [1, 2, 3] as const) {
    await goToStep(page, step);
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(result.violations, `Schritt ${step}`).toEqual([]);
  }
});
