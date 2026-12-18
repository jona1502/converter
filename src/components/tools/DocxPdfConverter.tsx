import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { formatBytes } from '../../lib/format';
import { DOCX_PDF_ACCEPT, pageCountLabel } from '../../lib/docx-pdf';
import { ActionBar, ResultsActions, runFinished } from './ActionBar';
import { DropZone } from './DropZone';
import { EntryList, MetadataGroup } from './FileList';
import { BrowserSupportNotice } from './notices';
import { ToolWorkspace } from './ToolWorkspace';
import { useDocxPdfBatch, type DocxPdfEntry } from './useDocxPdfBatch';
import { useInitialFiles, type ToolProps } from './useInitialFiles';

const UNAVAILABLE = 'Word zu PDF ist derzeit nicht verfügbar.';

function renderResult(entry: DocxPdfEntry) {
  const { result } = entry;
  if (!result || !entry.resultUrl) return null;
  return <div className="file-result">
    <MetadataGroup label="Ergebnis">
      <div><dt>Format</dt><dd>PDF</dd></div>
      <div><dt>Seiten</dt><dd className="font-mono tabular-nums">{pageCountLabel(result.pageCount)}</dd></div>
      <div><dt>Größe</dt><dd className="font-mono tabular-nums">{formatBytes(result.size)}</dd></div>
      <div><dt>Dateiname</dt><dd className="break-all">{entry.outputName}</dd></div>
    </MetadataGroup>
    <a className="btn btn-primary max-w-full whitespace-normal break-all" href={entry.resultUrl} download={entry.outputName}>
      Herunterladen<span className="sr-only">: {entry.outputName}</span>
    </a>
    {entry.expiresAt && <p className="hint">Verfügbar bis <time dateTime={entry.expiresAt}>{new Date(entry.expiresAt).toLocaleString('de-DE')}</time>.</p>}
  </div>;
}

export default function DocxPdfConverter({ initialFiles }: ToolProps) {
  const batch = useDocxPdfBatch();
  const { support, limits, counts, isProcessing } = batch;
  const [hydrated, setHydrated] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const heading = useId();
  useEffect(() => setHydrated(true), []);
  const handleFiles = useCallback((files: File[]) => {
    const added = batch.addFiles(files);
    setMessage(!added || files.length > 1 ? 'Es kann jeweils ein Word-Dokument verarbeitet werden. Entfernen Sie die ausgewählte Datei, bevor Sie eine andere hinzufügen.' : null);
    if (added) setAnnouncement('Word-Dokument hinzugefügt. Die Prüfung läuft lokal; es wurde nichts hochgeladen.');
  }, [batch.addFiles]);
  useInitialFiles(support.status === 'ready', initialFiles, handleFiles);
  const reset = () => { batch.reset(); setMessage(null); setAnnouncement('Datei entfernt.'); button.current?.focus(); };
  const focus = () => button.current?.focus();
  let disabledReason: string | null = null;
  if (!hydrated || support.status === 'checking') disabledReason = 'Die Verfügbarkeit wird geprüft …';
  else if (support.status === 'unsupported') disabledReason = UNAVAILABLE;
  else if (isProcessing) disabledReason = 'Die PDF wird erstellt.';
  else if (counts.checking) disabledReason = 'Die Datei wird geprüft.';
  else if (!counts.processable) disabledReason = 'Wählen Sie zuerst ein verwendbares Word-Dokument aus.';
  return <div className="flex flex-col gap-8">
    <BrowserSupportNotice support={support} unavailable={UNAVAILABLE} />
    <ToolWorkspace finished={runFinished(batch.progress, isProcessing)} selectionTitle="Word-Dokument auswählen" fileCount={counts.total} ready={counts.checking === 0 && counts.processable > 0} selectionButtonRef={button}
      resultsActions={<ResultsActions onReset={reset} total={counts.total} />}
      resultNotice={message && <p className="notice notice-error" role="alert">{message}</p>}
      selection={<>
      <DropZone accept={DOCX_PDF_ACCEPT} multiple={false} disabled={!hydrated || support.status !== 'ready'} onFiles={handleFiles} buttonRef={button} title="Word-Dokument hierher ziehen">
        <p>Ein Word-Dokument (.docx), höchstens {formatBytes(limits.maxFileBytes)}. Das alte Format .doc und passwortgeschützte Dokumente werden nicht unterstützt. Die Datei wird erst nach Ihrem ausdrücklichen Start hochgeladen.</p>
      </DropZone>
    </>} settings={<>
      <p className="hint">Keine Einstellungen nötig: Seitengröße, Ränder und Ausrichtung stammen aus dem Dokument. Ergebnis: eine PDF mit höchstens {pageCountLabel(limits.maxPages)} und {formatBytes(limits.maxOutputBytes)}.</p>
      <p className="hint">Das Layout kann leicht von Microsoft Word abweichen, etwa bei Zeilen- und Seitenumbrüchen. Fehlende Schriften werden durch ähnliche ersetzt. Verknüpfte Dateien und Makros werden nicht geladen.</p>
    </>} actionTitle="PDF erstellen" action={<ActionBar processLabel="PDF erstellen" onProcess={() => { setAnnouncement('PDF-Erstellung gestartet.'); void batch.process().then(() => setAnnouncement('Verarbeitung beendet. Ergebnis oder Fehler steht in der Dateiliste.')); }} counts={counts} isProcessing={isProcessing} progress={batch.progress} disabledReason={disabledReason} />}
      resultsHeadingId={heading} resultsHint="Nach dem ausdrücklichen Start erscheint hier Ihre PDF zum Herunterladen."
      results={<EntryList entries={batch.entries} onRemove={() => { batch.remove(); setMessage(null); setAnnouncement('Datei entfernt.'); }} onEmptied={focus} labelledBy={heading}
        originalPrefix={() => 'Word-Dokument · '} renderResult={renderResult} />} />
    <div aria-live="polite" className="sr-only" data-testid="live-region">{announcement}</div>
  </div>;
}
