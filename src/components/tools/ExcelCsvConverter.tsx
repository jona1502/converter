import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { formatBytes } from '../../lib/format';
import {
  DEFAULT_EXCEL_CSV_SETTINGS,
  DELIMITERS,
  ENCODINGS,
  EXCEL_CSV_ACCEPT,
  resultKind,
  SHEET_MODES,
  type ExcelCsvSettings,
} from '../../lib/excel-csv';
import { ActionBar, ResultsActions, runFinished } from './ActionBar';
import { DropZone } from './DropZone';
import { EntryList, MetadataGroup } from './FileList';
import { BrowserSupportNotice } from './notices';
import { ToolWorkspace } from './ToolWorkspace';
import { useExcelCsvBatch, type ExcelCsvEntry } from './useExcelCsvBatch';
import { useInitialFiles, type ToolProps } from './useInitialFiles';

function Choice<T extends string>({ legend, options, value, onChange, disabled }: {
  legend: string; options: ReadonlyArray<{ value: T; label: string }>; value: T; onChange: (value: T) => void; disabled: boolean;
}) {
  const name = useId();
  return <fieldset className="fieldset">
    <legend className="legend">{legend}</legend>
    <div className="choice-group">
      {options.map(option => <label key={option.value}>
        <input type="radio" name={name} value={option.value} checked={value === option.value} disabled={disabled} onChange={() => onChange(option.value)} />
        {option.label}
      </label>)}
    </div>
  </fieldset>;
}

const sheetsLabel = (count: number) => `${count} ${count === 1 ? 'Tabellenblatt' : 'Tabellenblätter'}`;
const delimiterLabel = (value: string) => (value === ';' ? 'Semikolon' : 'Komma');

function renderResult(entry: ExcelCsvEntry) {
  const { result } = entry;
  if (!result || !entry.resultUrl) return null;
  return <div className="file-result">
    <MetadataGroup label="Ergebnis">
      <div><dt>Format</dt><dd>{result.archive ? `ZIP mit ${result.sheetCount} CSV-${result.sheetCount === 1 ? 'Datei' : 'Dateien'}` : 'CSV-Datei'}</dd></div>
      <div><dt>Tabellenblätter</dt><dd className="font-mono tabular-nums">{result.sheetCount} von {result.sourceSheetCount}</dd></div>
      <div><dt>Zeilen</dt><dd className="font-mono tabular-nums">{result.rowCount.toLocaleString('de-DE')}</dd></div>
      <div><dt>Trennzeichen</dt><dd>{delimiterLabel(result.settings.delimiter)}</dd></div>
      <div><dt>Kodierung</dt><dd>{result.settings.encoding === 'utf-8-sig' ? 'UTF-8 mit BOM' : 'UTF-8'}</dd></div>
      <div><dt>Größe</dt><dd className="font-mono tabular-nums">{formatBytes(result.size)}</dd></div>
      <div><dt>Dateiname</dt><dd className="break-all">{entry.outputName}</dd></div>
    </MetadataGroup>
    <a className="btn btn-primary max-w-full whitespace-normal break-all" href={entry.resultUrl} download={entry.outputName}>
      Herunterladen<span className="sr-only">: {entry.outputName}</span>
    </a>
    {entry.expiresAt && <p className="hint">Verfügbar bis <time dateTime={entry.expiresAt}>{new Date(entry.expiresAt).toLocaleString('de-DE')}</time>.</p>}
  </div>;
}

export default function ExcelCsvConverter({ initialFiles }: ToolProps) {
  const batch = useExcelCsvBatch();
  const { support, limits, counts, isProcessing } = batch;
  const [hydrated, setHydrated] = useState(false);
  const [settings, setSettings] = useState<ExcelCsvSettings>(DEFAULT_EXCEL_CSV_SETTINGS);
  const [message, setMessage] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const heading = useId();
  useEffect(() => setHydrated(true), []);
  const handleFiles = useCallback((files: File[]) => {
    const added = batch.addFiles(files);
    setMessage(!added || files.length > 1 ? 'Es kann jeweils eine Arbeitsmappe verarbeitet werden. Entfernen Sie die ausgewählte Datei, bevor Sie eine andere hinzufügen.' : null);
    if (added) setAnnouncement('Arbeitsmappe hinzugefügt. Die Prüfung läuft lokal; es wurde nichts hochgeladen.');
  }, [batch.addFiles]);
  useInitialFiles(support.status === 'ready', initialFiles, handleFiles);
  const reset = () => { batch.reset(); setMessage(null); setAnnouncement('Datei entfernt.'); button.current?.focus(); };
  const focus = () => button.current?.focus();
  let disabledReason: string | null = null;
  if (!hydrated || support.status === 'checking') disabledReason = 'Die Verfügbarkeit wird geprüft …';
  else if (support.status === 'unsupported') disabledReason = 'Excel zu CSV ist derzeit nicht verfügbar.';
  else if (isProcessing) disabledReason = 'Die CSV wird erstellt.';
  else if (counts.checking) disabledReason = 'Die Datei wird geprüft.';
  else if (!counts.processable) disabledReason = 'Wählen Sie zuerst eine verwendbare Arbeitsmappe aus.';
  const change = (changes: Partial<ExcelCsvSettings>) => setSettings(current => ({ ...current, ...changes }));
  return <div className="flex flex-col gap-8">
    <BrowserSupportNotice support={support} />
    <ToolWorkspace finished={runFinished(batch.progress, isProcessing)} selectionTitle="Arbeitsmappe auswählen" fileCount={counts.total} ready={counts.checking === 0 && counts.processable > 0} selectionButtonRef={button}
      resultsActions={<ResultsActions onReset={reset} total={counts.total} />}
      resultNotice={message && <p className="notice notice-error" role="alert">{message}</p>}
      selection={<>
      <DropZone accept={EXCEL_CSV_ACCEPT} multiple={false} disabled={!hydrated || support.status !== 'ready'} onFiles={handleFiles} buttonRef={button} title="Excel-Datei hierher ziehen">
        <p>Eine Excel-Arbeitsmappe (.xlsx oder .xlsm), höchstens {formatBytes(limits.maxFileBytes)}. Das alte Format .xls und passwortgeschützte Mappen werden nicht unterstützt. Die Datei wird erst nach Ihrem ausdrücklichen Start hochgeladen.</p>
      </DropZone>
    </>} settings={<>
      <Choice legend="Tabellenblätter" options={SHEET_MODES} value={settings.sheets} disabled={isProcessing} onChange={sheets => change({ sheets })} />
      <Choice legend="Trennzeichen" options={DELIMITERS} value={settings.delimiter} disabled={isProcessing} onChange={delimiter => change({ delimiter })} />
      <Choice legend="Kodierung" options={ENCODINGS} value={settings.encoding} disabled={isProcessing} onChange={encoding => change({ encoding })} />
      <p className="hint">{resultKind(settings) === 'archive' ? 'Ergebnis: ein ZIP-Archiv mit einer CSV-Datei je Tabellenblatt.' : 'Ergebnis: eine CSV-Datei mit dem ersten Tabellenblatt.'} Höchstens {sheetsLabel(limits.maxSheets)}, {limits.maxCells.toLocaleString('de-DE')} Zellen und {formatBytes(limits.maxOutputBytes)} CSV je Auftrag.</p>
      <p className="hint">Übernommen werden die in der Datei gespeicherten Werte: Formeln und Makros werden nie ausgeführt, Formeln ohne gespeichertes Ergebnis bleiben leer. Zahlen erscheinen mit Punkt als Dezimaltrennzeichen, Datumsangaben im ISO-Format (2026-12-08). Zellen, die mit =, +, - oder @ beginnen, werden unverändert übernommen; prüfen Sie fremde Daten, bevor Sie die CSV wieder in einer Tabellenkalkulation öffnen.</p>
    </>} actionTitle="CSV erstellen" action={<ActionBar processLabel="CSV erstellen" onProcess={() => { setAnnouncement('CSV-Erstellung gestartet.'); void batch.process(settings).then(() => setAnnouncement('Verarbeitung beendet. Ergebnis oder Fehler steht in der Dateiliste.')); }} counts={counts} isProcessing={isProcessing} progress={batch.progress} disabledReason={disabledReason} />}
      resultsHeadingId={heading} resultsHint="Nach dem ausdrücklichen Start erscheint hier Ihre CSV-Datei oder Ihr ZIP-Archiv zum Herunterladen."
      results={<EntryList entries={batch.entries} onRemove={() => { batch.remove(); setMessage(null); setAnnouncement('Datei entfernt.'); }} onEmptied={focus} labelledBy={heading}
        originalPrefix={() => 'Excel-Arbeitsmappe · '} renderResult={renderResult} />} />
    <div aria-live="polite" className="sr-only" data-testid="live-region">{announcement}</div>
  </div>;
}
