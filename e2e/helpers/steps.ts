import { expect, type Locator, type Page } from '@playwright/test';

// Hilfen für die Schrittleiste der Werkzeuge (ToolWorkspace). Sie bedienen die echten Schrittknöpfe,
// wie es Nutzer tun; kein force-Klick, kein dispatchEvent. Diese Datei ist kein Test (Name ohne .spec).

export type Step = 1 | 2 | 3;

/** Die Schrittleiste „Arbeitsschritte“ der Werkzeugseite. */
export const stepNav = (page: Page): Locator => page.getByRole('navigation', { name: 'Arbeitsschritte' });

/** Der Schrittknopf „1. …“, „2. Einstellungen“ oder „3. …“. */
export const stepButton = (page: Page, step: Step): Locator =>
  stepNav(page).getByRole('button', { name: new RegExp(`^${step}\\.`) });

/** Wechselt über den Schrittknopf zum Schritt und wartet, bis er als aktuell markiert ist. */
export async function goToStep(page: Page, step: Step): Promise<void> {
  // Nach einem abgeschlossenen Durchlauf ist die Schrittkarte zugeklappt; „Einstellungen ändern“ öffnet sie wieder.
  const expand = page.getByRole('button', { name: 'Einstellungen ändern', exact: true });
  // Die Karte kann zwischen Sichtbarkeitsprüfung und Klick zuklappen (finished kippt kurz nach dem Ergebnis); daher wiederholen.
  await expect(async () => {
    if (await expand.isVisible()) await expand.click();
    await stepButton(page, step).click({ timeout: 1000 });
    await expect(stepButton(page, step)).toHaveAttribute('aria-current', 'step', { timeout: 1000 });
  }).toPass({ timeout: 15000 });
}

export const toSelection = (page: Page) => goToStep(page, 1);
export const toSettings = (page: Page) => goToStep(page, 2);
export const toAction = (page: Page) => goToStep(page, 3);

/** „Weiter“ im sichtbaren Schrittpanel. */
export async function weiter(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Weiter', exact: true }).click();
}

/** Der Startknopf eines Werkzeugs: Schritt 3 öffnen, dann den Knopf liefern. */
export async function startButton(page: Page, name: string | RegExp): Promise<Locator> {
  await toAction(page);
  return page.getByRole('button', { name, exact: typeof name === 'string' });
}
