import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

interface ToolWorkspaceProps {
  readonly selection: ReactNode;
  readonly selectionTitle?: string;
  readonly settings: ReactNode;
  readonly action: ReactNode;
  readonly actionTitle: string;
  readonly results: ReactNode;
  readonly resultsHeadingId: string;
  readonly resultNotice?: ReactNode;
  readonly resultsHint?: string;
  /** Anzahl der gelisteten Dateien, auch nicht verwendbarer (0 oder 1 bei Werkzeugen für eine Datei). */
  readonly fileCount: number;
  /** Die Auswahl ist für dieses Werkzeug verwendbar; der Wechsel false → true führt von Schritt 1 zu Schritt 2. */
  readonly ready: boolean;
  /** Auswahl-Button in Schritt 1; erhält nach dem Leeren der Liste den Fokus. */
  readonly selectionButtonRef: RefObject<HTMLButtonElement | null>;
  /** Aktionen in der Kopfzeile der Ergebnisse, z. B. „Alle entfernen“ (siehe ResultsActions). */
  readonly resultsActions?: ReactNode;
  /** Der letzte Durchlauf ist abgeschlossen: Die Schrittkarte klappt zu, nur „Dateien und Ergebnisse“ bleibt sichtbar. */
  readonly finished?: boolean;
}

type FocusJob = { readonly kind: 'panel'; readonly preventScroll: boolean } | { readonly kind: 'picker' } | null;

/**
 * Zwei sichtbare Bereiche: das Schrittpanel (Auswahl, Einstellungen, Start) und „Dateien und Ergebnisse“.
 * Alle drei Panels bleiben montiert (Zustand und Fokusziele der Werkzeuge), nur eines ist sichtbar.
 * Die Schrittleiste ist immer bedienbar, damit Einstellungen schon vor der Dateiwahl erreichbar sind.
 */
export function ToolWorkspace({
  selection,
  selectionTitle = 'Bilder auswählen',
  settings,
  action,
  actionTitle,
  results,
  resultsHeadingId,
  resultNotice,
  resultsHint,
  fileCount,
  ready,
  selectionButtonRef,
  resultsActions,
  finished = false,
}: ToolWorkspaceProps) {
  const id = useId();
  const [step, setStep] = useState(0);
  const stepRef = useRef(0);
  stepRef.current = step;
  const panels = useRef<Array<HTMLElement | null>>([null, null, null]);
  const pending = useRef<FocusJob>(null);
  const prevReady = useRef(false);
  const prevCount = useRef(fileCount);
  const [collapsed, setCollapsed] = useState(false);
  const prevFinished = useRef(finished);
  const card = useRef<HTMLDivElement | null>(null);
  const resultsHeading = useRef<HTMLHeadingElement | null>(null);

  const flush = () => {
    const job = pending.current;
    pending.current = null;
    if (!job) return;
    if (job.kind === 'panel') {
      panels.current[stepRef.current]?.focus({ preventScroll: job.preventScroll });
      return;
    }
    // Ein verstecktes oder deaktiviertes Ziel bekommt keinen Fokus.
    const button = selectionButtonRef.current;
    if (button && !button.disabled && button.getClientRects().length > 0) button.focus();
  };
  const go = (next: number, job: FocusJob) => {
    pending.current = job;
    if (next === stepRef.current) flush();
    else setStep(next);
  };
  // Nach dem Umschalten ist das neue Panel sichtbar; erst dann lässt sich der Fokus setzen. Layout-Effekt, weil ein
  // späterer Fokuswechsel einem gerade angeklickten Feld im neuen Panel Fokus und Eingabe wegnehmen könnte.
  useLayoutEffect(flush);

  // Schritt 1 → 2, sobald die Auswahl verwendbar wird (auch bei Dateien der Startseite). Nie von anderen Schritten aus.
  useEffect(() => {
    if (!prevReady.current && ready && stepRef.current === 0) {
      const active = document.activeElement;
      const own = panels.current[0];
      // Fokus nur nachziehen, wenn er im ausgeblendeten Panel lag oder nirgends war.
      const follow = !active || active === document.body || Boolean(own?.contains(active));
      go(1, follow ? { kind: 'panel', preventScroll: true } : null);
    }
    prevReady.current = ready;
  }, [ready]);

  // Fertig: Schrittkarte zuklappen, aber nur, wenn der Nutzer noch im Aktionsschritt ist (Index 2). Ist er seit dem Start
  // zu einem anderen Schritt gewechselt, bleibt die Karte offen. Lag der Fokus darin (z. B. auf dem Startknopf), wandert er zur Ergebnisüberschrift.
  useLayoutEffect(() => {
    if (!prevFinished.current && finished) {
      const active = document.activeElement;
      const inside = Boolean(active && card.current?.contains(active));
      if (stepRef.current === 2) setCollapsed(true);
      if (inside && stepRef.current === 2) requestAnimationFrame(() => resultsHeading.current?.focus({ preventScroll: true }));
    } else if (!finished) {
      setCollapsed(false);
    }
    prevFinished.current = finished;
  }, [finished]);

  // Leere Liste: zurück zu Schritt 1 mit dem Fokus auf dem Auswahl-Button (dessen Panel war evtl. versteckt).
  // Geänderte Liste: Schrittkarte wieder aufklappen.
  useEffect(() => {
    if (prevCount.current !== fileCount) setCollapsed(false);
    if (prevCount.current > 0 && fileCount === 0) go(0, { kind: 'picker' });
    prevCount.current = fileCount;
  }, [fileCount]);

  const expand = () => {
    setCollapsed(false);
    go(1, { kind: 'panel', preventScroll: false });
  };

  const titles = [`1. ${selectionTitle}`, '2. Einstellungen', `3. ${actionTitle}`];
  const bodies = [selection, settings, action];
  const next = (from: number) => (
    <div className="step-footer">
      <button type="button" className="btn btn-primary" onClick={() => go(from + 1, { kind: 'panel', preventScroll: false })}>
        Weiter
      </button>
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="step-card" ref={card} hidden={collapsed}>
        <nav aria-label="Arbeitsschritte" className="step-nav">
          <ol>
            {titles.map((title, index) => (
              <li key={title}>
                <button
                  type="button"
                  className="step-tab"
                  id={`${id}-tab-${index}`}
                  aria-current={step === index ? 'step' : undefined}
                  aria-controls={`${id}-panel-${index}`}
                  onClick={() => setStep(index)}
                >
                  <span className="step-num font-mono tabular-nums">{index + 1}.</span>{' '}
                  <span className="step-label">{title.slice(3)}</span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
        {titles.map((title, index) => (
          <section
            key={title}
            id={`${id}-panel-${index}`}
            ref={(element) => { panels.current[index] = element; }}
            aria-labelledby={`${id}-heading-${index}`}
            tabIndex={-1}
            hidden={step !== index}
            className="step-panel"
          >
            <h2 id={`${id}-heading-${index}`} className="sr-only">{title}</h2>
            {index === 1 ? <div className="settings-grid">{bodies[index]}</div> : bodies[index]}
            {index === 0 ? (fileCount > 0 && next(0)) : index === 1 ? next(1) : null}
          </section>
        ))}
      </div>

      <section aria-labelledby={resultsHeadingId} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 id={resultsHeadingId} ref={resultsHeading} tabIndex={-1} className="section-title step-title focus:outline-none">Dateien und Ergebnisse</h2>
          <div className="flex flex-wrap items-center gap-2">
            {collapsed && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={expand}>
                Einstellungen ändern
              </button>
            )}
            {resultsActions}
          </div>
        </div>
        {resultNotice}
        {resultsHint && fileCount === 0 && <p className="hint">{resultsHint}</p>}
        {results}
      </section>
    </div>
  );
}
