/**
 * Werkzeug „Video konvertieren“: MP4, MOV, M4V, WebM und MKV in MP4 (H.264/AAC) umwandeln oder die
 * Tonspur als MP3 bzw. WAV ausgeben. Ablauf wie beim Audiowerkzeug: auswählen, prüfen, ausdrücklich
 * starten, Ergebnis herunterladen. Umgewandelt wird auf dem Server.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatBytes } from '../../lib/format';
import { formatDuration, formatDurationLimit } from '../../lib/audio/display';
import {
  VIDEO_FORMATS,
  VIDEO_FORMAT_INFO,
  VIDEO_INPUT_INFO,
  buildVideoOptions,
  videoAcceptAttribute,
  type VideoFormat,
  type VideoSettings,
} from '../../lib/video';
import { ActionBar, ResultsActions, runFinished } from './ActionBar';
import { DropZone } from './DropZone';
import { EntryList, MetadataGroup, ResultSummary } from './FileList';
import { BrowserSupportNotice } from './notices';
import { ToolWorkspace } from './ToolWorkspace';
import { useVideoBatch, type VideoEntry } from './useVideoBatch';
import { useInitialFiles, type ToolProps } from './useInitialFiles';

/** Häufigster Wunsch: MOV/WebM überall abspielbar machen. */
const PREFERRED_FORMAT: VideoFormat = 'mp4';

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function VideoFormatChoice({ value, onChange, available, disabled }: {
  value: VideoFormat | null;
  onChange: (format: VideoFormat) => void;
  available: readonly VideoFormat[] | null;
  disabled: boolean;
}) {
  const hintId = useId();
  const name = useId();
  return (
    <fieldset className="fieldset" aria-describedby={hintId}>
      <legend className="legend">Zielformat</legend>
      <div className="choice-group">
        {VIDEO_FORMATS.map((format) => {
          const offered = !available || available.includes(format);
          return (
            <label key={format}>
              <input
                type="radio"
                name={name}
                value={format}
                checked={value === format}
                disabled={disabled || !available || !offered}
                onChange={() => onChange(format)}
              />
              {VIDEO_FORMAT_INFO[format].label}{offered ? '' : ' – nicht verfügbar'}
            </label>
          );
        })}
      </div>
      <p id={hintId} className="hint">
        MP4 nutzt H.264 und AAC und spielt auf fast allen Geräten. Passen die Spuren schon, wird ohne Qualitätsverlust
        nur umverpackt. MP3 und WAV enthalten nur die Tonspur.
      </p>
    </fieldset>
  );
}

function Mp3Quality({ value, onChange }: { value: number; onChange: (percent: number) => void }) {
  const id = useId();
  const hintId = useId();
  return (
    <div className="field">
      <div className="flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="label">MP3-Qualität</label>
        <output htmlFor={id} className="rounded-control border border-border bg-surface-muted px-2 py-1 font-mono text-[0.8125rem] tabular-nums">
          {value} %
        </output>
      </div>
      <input
        id={id}
        type="range"
        className="range"
        min={0}
        max={100}
        step={1}
        value={value}
        aria-valuetext={`${value} %`}
        aria-describedby={hintId}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
      <p id={hintId} className="hint">Höhere Werte klingen besser und ergeben größere Dateien.</p>
    </div>
  );
}

function originalPrefix(entry: VideoEntry): string {
  return entry.inputFormat ? `${VIDEO_INPUT_INFO[entry.inputFormat].label} · ` : '';
}

function renderResult(entry: VideoEntry) {
  const { result } = entry;
  if (!result) return null;
  return (
    <ResultSummary
      entry={entry}
      resultSize={result.size}
      original={
        <MetadataGroup label="Original">
          {entry.inputFormat && <div><dt>Format</dt><dd>{VIDEO_INPUT_INFO[entry.inputFormat].label}</dd></div>}
          <div><dt>Größe</dt><dd className="font-mono tabular-nums">{formatBytes(entry.size)}</dd></div>
        </MetadataGroup>
      }
      result={
        <MetadataGroup label="Ergebnis">
          <div><dt>Format</dt><dd>{VIDEO_FORMAT_INFO[result.format].label}</dd></div>
          {result.durationSeconds !== undefined && result.durationSeconds >= 0 && <div><dt>Dauer</dt><dd className="font-mono tabular-nums">{formatDuration(result.durationSeconds)}</dd></div>}
          {result.format === 'mp4' && <div><dt>Verfahren</dt><dd>{result.remuxed ? 'Umverpackt, ohne Neukodierung' : 'Neu kodiert'}</dd></div>}
          <div><dt>Größe</dt><dd className="font-mono tabular-nums">{formatBytes(result.size)}</dd></div>
        </MetadataGroup>
      }
    />
  );
}

function VideoProcessingNotice({ maxFileBytes, maxDurationSeconds }: { maxFileBytes: number; maxDurationSeconds: number }) {
  return (
    <div className="notice notice-info text-sm">
      <p className="notice-title">Metadaten und Grenzen</p>
      <p className="mt-1">
        Metadaten wie Aufnahmeort, Kapitel und Untertitel werden nicht übernommen. Videos werden weder gekürzt noch
        verkleinert; größer als 4K wird abgelehnt. Je Datei sind höchstens {formatDurationLimit(maxDurationSeconds)}{' '}
        Spieldauer und {formatBytes(maxFileBytes)} erlaubt. Links zu Videoportalen werden nicht unterstützt.{' '}
        <a href="/lokale-verarbeitung" className="link">
          Mehr zur Dateiverarbeitung
        </a>
      </p>
    </div>
  );
}

export default function VideoConverter({ initialFiles }: ToolProps) {
  const batch = useVideoBatch();
  const { support, counts, isProcessing, limits } = batch;
  const ready = support.status === 'ready';

  const [hydrated, setHydrated] = useState(false);
  const [format, setFormat] = useState<VideoFormat | null>(null);
  const [quality, setQuality] = useState(Math.round(limits.defaultQuality * 100));
  const [announcement, setAnnouncement] = useState('');
  const [limitMessage, setLimitMessage] = useState<string | null>(null);
  const [processedKey, setProcessedKey] = useState<string | null>(null);
  const fileButtonRef = useRef<HTMLButtonElement>(null);
  const generationRef = useRef(0);
  const announcementFrameRef = useRef<number | null>(null);
  const listHeadingId = useId();

  useEffect(() => setHydrated(true), []);
  useEffect(() => () => {
    generationRef.current++;
    if (announcementFrameRef.current !== null) cancelAnimationFrame(announcementFrameRef.current);
  }, []);

  useEffect(() => {
    if (!ready) return;
    setFormat((current) => {
      if (current && limits.outputFormats.includes(current)) return current;
      return limits.outputFormats.includes(PREFERRED_FORMAT) ? PREFERRED_FORMAT : limits.outputFormats[0] ?? null;
    });
    setQuality(Math.round(limits.defaultQuality * 100));
  }, [ready, limits]);

  const settings = useMemo<VideoSettings | null>(() => (format ? { format, quality } : null), [format, quality]);
  const optionsKey = settings ? JSON.stringify(buildVideoOptions(settings, limits.qualityFormats)) : null;
  const settingsChanged = processedKey !== null && optionsKey !== processedKey && counts.done > 0 && !isProcessing;

  const announce = useCallback((message: string) => {
    setAnnouncement('');
    if (announcementFrameRef.current !== null) cancelAnimationFrame(announcementFrameRef.current);
    const generation = generationRef.current;
    announcementFrameRef.current = requestAnimationFrame(() => {
      announcementFrameRef.current = null;
      if (generation === generationRef.current) setAnnouncement(message);
    });
  }, []);

  const handleFiles = useCallback((files: File[]) => {
    const generation = generationRef.current;
    const outcome = batch.addFiles(files);
    if (outcome.rejected.length > 0) {
      const names = outcome.rejected.slice(0, 5).map((file) => file.name);
      const more = outcome.rejected.length - names.length;
      setLimitMessage(
        `Es können höchstens ${limits.maxFiles} Dateien gleichzeitig in der Liste sein. ${
          outcome.rejected.length === 1 ? '1 Datei wurde' : `${outcome.rejected.length} Dateien wurden`
        } nicht hinzugefügt: ${names.join(', ')}${more > 0 ? ` und ${more} weitere` : ''}.`,
      );
    } else {
      setLimitMessage(null);
    }
    if (outcome.added === 0) {
      if (outcome.rejected.length > 0) announce('Keine Datei hinzugefügt – die Höchstzahl ist erreicht.');
      return;
    }
    announce(`${plural(outcome.added, 'Datei', 'Dateien')} hinzugefügt, Prüfung läuft.`);
    void outcome.checked.then(({ ready: readyCount, invalid }) => {
      if (generation !== generationRef.current) return;
      announce(
        `Prüfung abgeschlossen: ${plural(readyCount, 'Datei', 'Dateien')} bereit${
          invalid > 0 ? `, ${plural(invalid, 'Datei', 'Dateien')} nicht verwendbar` : ''
        }.`,
      );
    });
  }, [announce, batch, limits.maxFiles]);

  useInitialFiles(ready, initialFiles, handleFiles);

  const handleProcess = useCallback(async () => {
    if (!settings || !optionsKey) return;
    const generation = generationRef.current;
    setProcessedKey(optionsKey);
    announce('Konvertierung gestartet.');
    const summary = await batch.processAll(settings);
    if (generation !== generationRef.current) return;
    if (summary.total === 0) return;
    announce(
      `Konvertierung abgeschlossen: ${summary.done} von ${summary.total} fertig${
        summary.failed > 0 ? `, ${summary.failed} mit Fehler` : ''
      }.`,
    );
  }, [announce, batch, optionsKey, settings]);

  const handleRemove = useCallback((id: string) => {
    generationRef.current++;
    const entry = batch.entries.find((item) => item.id === id);
    batch.remove(id);
    if (entry) announce(`Datei ${entry.name} entfernt.`);
  }, [announce, batch]);

  const handleReset = useCallback(() => {
    generationRef.current++;
    batch.reset();
    setLimitMessage(null);
    setProcessedKey(null);
    announce('Alle Dateien entfernt.');
    fileButtonRef.current?.focus();
  }, [announce, batch]);

  const focusFileButton = useCallback(() => fileButtonRef.current?.focus(), []);

  let disabledReason: string | null = null;
  if (!hydrated) disabledReason = 'Die Seite wird geladen …';
  else if (support.status === 'unsupported') disabledReason = 'Der Server unterstützt dieses Werkzeug nicht.';
  else if (!ready || !format) disabledReason = 'Es wird geprüft, welche Formate der Server erzeugen kann.';
  else if (isProcessing) disabledReason = 'Die Konvertierung läuft.';
  else if (counts.checking > 0) disabledReason = 'Die Dateien werden noch geprüft.';
  else if (counts.processable === 0) disabledReason = 'Fügen Sie zuerst mindestens ein verwendbares Video hinzu.';
  else if (!limits.outputFormats.includes(format)) disabledReason = 'Das gewählte Format kann der Server nicht erzeugen.';

  const dropDisabled = !hydrated || support.status === 'unsupported';

  return (
    <div className="flex flex-col gap-8">
      <BrowserSupportNotice support={support} />

      <ToolWorkspace finished={runFinished(batch.progress, batch.isProcessing)}
        selectionTitle="Videos auswählen"
        fileCount={counts.total}
        ready={counts.checking === 0 && counts.processable > 0}
        selectionButtonRef={fileButtonRef}
        resultsActions={<ResultsActions onReset={handleReset} total={counts.total} zipHref={batch.zipUrl} />}
        selection={<>
          <DropZone
            accept={videoAcceptAttribute()}
            disabled={dropDisabled}
            onFiles={handleFiles}
            buttonRef={fileButtonRef}
            title="Videos hierher ziehen"
          >
            <p>Formate: MP4, MOV, M4V, WebM und MKV.</p>
            <p>
              Höchstens {limits.maxFiles} Dateien, je bis {formatBytes(limits.maxFileBytes)} und{' '}
              {formatDurationLimit(limits.maxDurationSeconds)} Spieldauer.
            </p>
          </DropZone>
        </>}
        settings={<>
          <VideoFormatChoice value={format} onChange={setFormat} available={ready ? limits.outputFormats : null} disabled={dropDisabled} />
          {format && limits.qualityFormats.includes(format) && <Mp3Quality value={quality} onChange={setQuality} />}
        </>}
        actionTitle="Konvertieren"
        action={<ActionBar
          processLabel="Konvertieren"
          onProcess={() => void handleProcess()}
          counts={counts}
          isProcessing={isProcessing}
          progress={batch.progress}
          disabledReason={disabledReason}
        />}
        resultsHeadingId={listHeadingId}
        resultNotice={<>
          {limitMessage && (
            <p className="notice notice-error" role="alert">
              {limitMessage}
            </p>
          )}
          {settingsChanged && (
            <p className="notice notice-warn text-sm">
              Die Einstellungen wurden geändert. Diese Ergebnisse stammen aus den vorherigen Einstellungen.
              Konvertieren Sie erneut, damit die Ergebnisse sie übernehmen.
            </p>
          )}
        </>}
        resultsHint="Nach dem Konvertieren erscheint bei jeder Datei ein Link zum Herunterladen."
        results={<EntryList
          entries={batch.entries}
          onRemove={handleRemove}
          onEmptied={focusFileButton}
          labelledBy={listHeadingId}
          originalPrefix={originalPrefix}
          renderResult={renderResult}
        />}
      />

      <VideoProcessingNotice maxFileBytes={limits.maxFileBytes} maxDurationSeconds={limits.maxDurationSeconds} />

      <div aria-live="polite" className="sr-only" data-testid="live-region">
        {announcement}
      </div>
    </div>
  );
}
