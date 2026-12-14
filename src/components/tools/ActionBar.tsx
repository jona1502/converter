import { useId, type Ref } from 'react';
import type { BatchCounts, RunProgress } from './useImageBatch';

/** Durchlauf abgeschlossen und mindestens eine Datei fertig: Die Werkzeugoberfläche zeigt dann nur noch die Ergebnisse. */
export const runFinished = (progress: RunProgress | null, isProcessing: boolean): boolean =>
  !isProcessing && progress !== null && progress.done > 0 && progress.finished === progress.total;

export interface BatchSummaryProps {
  readonly progress: RunProgress | null;
  readonly isProcessing: boolean;
}

/** Stand des aktuellen bzw. letzten Durchlaufs – nur gezählte Dateien, keine geschätzten Prozente. */
export function BatchSummary({ progress, isProcessing }: BatchSummaryProps) {
  if (!progress) return null;
  const { total, done, failed, finished } = progress;
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4" data-testid="batch-summary">
      <p className="text-sm font-medium tabular-nums">
        {isProcessing ? 'Verarbeitung läuft: ' : ''}
        {done} von {total} fertig
        {failed > 0 && <span className="text-danger">, {failed} mit Fehler</span>}
      </p>
      <progress className="progress" max={total} value={finished} aria-label="Fortschritt des Stapels">
        {finished} von {total}
      </progress>
    </div>
  );
}

export interface ActionBarProps {
  /** Beschriftung der Hauptaktion, z. B. „Konvertieren“. */
  readonly processLabel: string;
  readonly onProcess: () => void;
  readonly counts: BatchCounts;
  readonly isProcessing: boolean;
  readonly progress: RunProgress | null;
  /** Grund, warum die Hauptaktion nicht möglich ist; null = möglich. */
  readonly disabledReason: string | null;
  readonly processButtonRef?: Ref<HTMLButtonElement>;
}

export function ActionBar({
  processLabel,
  onProcess,
  counts,
  isProcessing,
  progress,
  disabledReason,
  processButtonRef,
}: ActionBarProps) {
  const reasonId = useId();
  const disabled = disabledReason !== null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="hint tabular-nums">
        {counts.total === 0
          ? 'Keine Dateien in der Liste.'
          : `${counts.total} ${counts.total === 1 ? 'Datei' : 'Dateien'} in der Liste, davon ${counts.processable} verarbeitbar${
              counts.invalid > 0 ? `, ${counts.invalid} nicht verwendbar` : ''
            }${counts.checking > 0 ? `, ${counts.checking} in Prüfung` : ''}.`}
      </p>
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
        <button
          ref={processButtonRef}
          type="button"
          className="btn btn-primary whitespace-nowrap sm:min-w-56"
          disabled={disabled}
          aria-describedby={disabled ? reasonId : undefined}
          onClick={onProcess}
        >
          {processLabel}
        </button>
        {disabled && (
          <p id={reasonId} className="hint min-w-0 flex-1">
            {disabledReason}
          </p>
        )}
      </div>
      <BatchSummary progress={progress} isProcessing={isProcessing} />
    </div>
  );
}

export interface ResultsActionsProps {
  readonly onReset: () => void;
  /** Anzahl der gelisteten Dateien; bei 0 ist „Alle entfernen“ deaktiviert. */
  readonly total: number;
  /** ZIP-Download aller fertigen Ergebnisse; null = nicht verfügbar. */
  readonly zipHref?: string | null;
}

/** Aktionen in der Kopfzeile von „Dateien und Ergebnisse“: alle entfernen, alle als ZIP speichern. */
export function ResultsActions({ onReset, total, zipHref }: ResultsActionsProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="btn btn-secondary btn-sm" disabled={total === 0} onClick={onReset}>
        Alle entfernen
      </button>
      {zipHref && (
        <a className="btn btn-secondary btn-sm" href={zipHref} download="ergebnisse.zip">
          Alle als ZIP speichern
        </a>
      )}
    </div>
  );
}
