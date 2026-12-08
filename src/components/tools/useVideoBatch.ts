/**
 * Stapelverwaltung für „Video konvertieren“: Dateiliste, Vorprüfung ohne Dekodierung (nur
 * Kopfbytes), Verarbeitung auf dem Server mit begrenzter Parallelität, Abbruch und Löschanforderungen.
 *
 * Ablauf, Zustände und Idempotenzregeln wie useAudioBatch. Dateien werden erst mit processAll
 * hochgeladen. Keine Speicherung in Web Storage, IndexedDB oder Cache und keine Konsolenausgaben.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, batchZipUrl, capabilities, createJob, deleteJob, pollJob } from '../../lib/api/client';
import { jobProgress } from '../../lib/api/progress';
import { buildFileName, makeUniqueFileNames } from '../../lib/image/filename';
import {
  DEFAULT_VIDEO_LIMITS,
  VIDEO_FORMATS,
  VIDEO_FORMAT_INFO,
  buildVideoOptions,
  checkVideoFile,
  isVideoFormat,
  isVideoInputFormat,
  videoErrorMessage,
  videoServerMessage,
  type VideoFormat,
  type VideoInputFormat,
  type VideoLimits,
  type VideoSettings,
} from '../../lib/video';
import type { FileEntry } from './FileList';
import { isProcessable, type AddFilesOutcome, type BatchCounts, type RunProgress, type RunSummary } from './useImageBatch';

export interface VideoResult {
  readonly format: VideoFormat;
  readonly size: number;
  readonly mime: string;
  readonly durationSeconds?: number;
  /** MP4 ohne Neukodierung umverpackt. */
  readonly remuxed: boolean;
}

export interface VideoEntry extends FileEntry {
  readonly file: File;
  readonly inputFormat?: VideoInputFormat;
  readonly result?: VideoResult;
  readonly jobId?: string;
}

export type VideoSupportState =
  | { readonly status: 'checking' }
  | { readonly status: 'ready' }
  /** apis: Server nicht erreichbar; encoder: Server bietet video-convert nicht an (kein ffmpeg). */
  | { readonly status: 'unsupported'; readonly reason: 'apis' | 'encoder' };

const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export function useVideoBatch() {
  const [entries, setEntries] = useState<readonly VideoEntry[]>([]);
  const [support, setSupport] = useState<VideoSupportState>({ status: 'checking' });
  const [limits, setLimits] = useState<VideoLimits>(DEFAULT_VIDEO_LIMITS);
  const [isProcessing, setIsProcessing] = useState(false);
  const [runIds, setRunIds] = useState<readonly string[] | null>(null);
  const entriesRef = useRef<readonly VideoEntry[]>([]);
  const limitsRef = useRef<VideoLimits>(DEFAULT_VIDEO_LIMITS);
  const controllersRef = useRef(new Map<string, AbortController>());
  const jobsRef = useRef(new Map<string, string>());
  const keysRef = useRef(new Map<string, { options: string; key: string }>());
  const checkChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const processingRef = useRef(false);
  const mountedRef = useRef(false);
  const nextIdRef = useRef(1);
  const concurrencyRef = useRef(1);

  const update = useCallback((fn: (prev: readonly VideoEntry[]) => readonly VideoEntry[]) => {
    entriesRef.current = fn(entriesRef.current);
    if (mountedRef.current) setEntries(entriesRef.current);
  }, []);
  const patch = useCallback((id: string, changes: Partial<VideoEntry>) => {
    update((prev) => prev.map((entry) => (entry.id === id ? { ...entry, ...changes } : entry)));
  }, [update]);
  const exists = useCallback((id: string) => entriesRef.current.some((entry) => entry.id === id), []);
  const discardJob = useCallback((id: string) => {
    const job = jobsRef.current.get(id);
    if (job) { jobsRef.current.delete(id); void deleteJob(job).catch(() => {}); }
  }, []);
  const abortEntry = useCallback((id: string) => {
    keysRef.current.delete(id);
    controllersRef.current.get(id)?.abort();
    controllersRef.current.delete(id);
    discardJob(id);
  }, [discardJob]);
  const releaseAll = useCallback(() => {
    keysRef.current.clear();
    for (const controller of controllersRef.current.values()) controller.abort();
    controllersRef.current.clear();
    for (const id of [...jobsRef.current.keys()]) discardJob(id);
  }, [discardJob]);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    capabilities(controller.signal).then((value) => {
      if (!mountedRef.current) return;
      const video = value.video;
      const outputFormats = (video?.outputFormats ?? []).filter(isVideoFormat);
      if (!video || !video.available || (value.tools && !value.tools.includes('video-convert')) || outputFormats.length === 0) {
        setSupport({ status: 'unsupported', reason: 'encoder' });
        return;
      }
      // Große Dateien: höchstens zwei gleichzeitige Uploads, wie beim Audiowerkzeug.
      concurrencyRef.current = Math.max(1, Math.min(2, value.jobs.maxActivePerSession));
      const next: VideoLimits = {
        maxFiles: value.jobs.maxBatchFiles,
        maxFileBytes: video.maxFileBytes,
        maxDurationSeconds: video.maxDurationSeconds,
        maxEdge: video.maxEdge,
        maxOutputBytes: video.maxOutputBytes,
        outputFormats: VIDEO_FORMATS.filter((format) => outputFormats.includes(format)),
        qualityFormats: video.qualityFormats.filter(isVideoFormat),
        defaultQuality: video.defaultQuality,
      };
      limitsRef.current = next;
      setLimits(next);
      setSupport({ status: 'ready' });
    }).catch(() => { if (!controller.signal.aborted) setSupport({ status: 'unsupported', reason: 'apis' }); });
    return () => { controller.abort(); mountedRef.current = false; releaseAll(); };
  }, [releaseAll]);

  // Abgelaufene Ergebnisse verlieren ihren Download.
  useEffect(() => {
    const expiry = entries.filter((entry) => entry.status === 'done' && entry.expiresAt).map((entry) => Date.parse(entry.expiresAt!));
    if (!expiry.length) return;
    const timer = setTimeout(() => update((previous) => previous.map((entry) =>
      entry.status === 'done' && entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now()
        ? { ...entry, status: 'error', resultUrl: undefined, serverError: 'Der Auftrag ist abgelaufen. Bitte verarbeiten Sie die Datei erneut.' }
        : entry)), Math.max(0, Math.min(...expiry) - Date.now()));
    return () => clearTimeout(timer);
  }, [entries, update]);

  const addFiles = useCallback((input: FileList | readonly File[]): AddFilesOutcome => {
    const files = Array.from(input);
    const current = limitsRef.current;
    const capacity = Math.max(0, current.maxFiles - entriesRef.current.length);
    const accepted = files.slice(0, capacity);
    const rejected = files.slice(capacity);
    const created: VideoEntry[] = accepted.map((file) => ({
      id: `video-${nextIdRef.current++}`, file, name: file.name, size: file.size, status: 'checking',
    }));
    if (created.length > 0) update((prev) => [...prev, ...created]);

    const checked = new Promise<{ ready: number; invalid: number }>((resolve) => {
      checkChainRef.current = checkChainRef.current.then(async () => {
        let ready = 0;
        let invalid = 0;
        for (const entry of created) {
          if (!mountedRef.current) break;
          if (!exists(entry.id)) continue;
          try {
            const outcome = await checkVideoFile(entry.file, current.maxFileBytes);
            if (!exists(entry.id)) continue;
            if (outcome.ok) { patch(entry.id, { status: 'ready', inputFormat: outcome.format }); ready++; }
            else { patch(entry.id, { status: 'invalid', serverError: videoErrorMessage(outcome.code, current) ?? undefined }); invalid++; }
          } catch {
            if (!exists(entry.id)) continue;
            patch(entry.id, { status: 'invalid', serverError: 'Die Datei konnte nicht gelesen werden.' });
            invalid++;
          }
        }
        resolve({ ready, invalid });
      });
    });
    return { added: created.length, rejected, checked };
  }, [exists, patch, update]);

  const remove = useCallback((id: string) => {
    abortEntry(id);
    update((prev) => prev.filter((entry) => entry.id !== id));
  }, [abortEntry, update]);

  const reset = useCallback(() => {
    releaseAll();
    update(() => []);
    setRunIds(null);
  }, [releaseAll, update]);

  /** Verarbeitet alle verarbeitbaren Einträge; „-konvertiert“ nur bei MP4 zu MP4. */
  const processAll = useCallback(async (settings: VideoSettings): Promise<RunSummary> => {
    const targets = entriesRef.current.filter(isProcessable);
    if (support.status !== 'ready' || processingRef.current || !targets.length) return { total: 0, done: 0, failed: 0 };
    const current = limitsRef.current;
    const serverOptions = buildVideoOptions(settings, current.qualityFormats);
    const serialized = JSON.stringify(serverOptions);
    const names = makeUniqueFileNames(targets.map((entry) =>
      buildFileName(entry.name, VIDEO_FORMAT_INFO[settings.format].extension, entry.inputFormat === settings.format ? 'konvertiert' : '', 'video')));
    processingRef.current = true;
    setIsProcessing(true);
    setRunIds(targets.map((entry) => entry.id));
    for (const entry of targets) discardJob(entry.id);
    const ids = new Set(targets.map((entry) => entry.id));
    update((prev) => prev.map((entry) => ids.has(entry.id)
      ? { ...entry, status: 'queued', result: undefined, resultUrl: undefined, serverError: undefined, error: undefined }
      : entry));
    const queue = targets.map((entry, index) => ({ entry, index }));
    let done = 0;
    let failed = 0;
    const run = async () => {
      while (queue.length && mountedRef.current) {
        const { entry, index } = queue.shift()!;
        if (!exists(entry.id)) continue;
        const controller = new AbortController();
        controllersRef.current.set(entry.id, controller);
        try {
          patch(entry.id, { status: 'uploading' });
          const previous = keysRef.current.get(entry.id);
          const key = previous?.options === serialized ? previous.key : crypto.randomUUID();
          keysRef.current.set(entry.id, { options: serialized, key });
          const job = await createJob(entry.file, serverOptions, key, controller.signal, (waiting) => {
            if (!controller.signal.aborted && exists(entry.id)) patch(entry.id, { status: waiting ? 'queued' : 'uploading' });
          });
          keysRef.current.delete(entry.id);
          if (controller.signal.aborted || !exists(entry.id)) { void deleteJob(job.id).catch(() => {}); continue; }
          jobsRef.current.set(entry.id, job.id);
          const finished = await pollJob(job, controller.signal, (status) => {
            if (exists(entry.id) && !controller.signal.aborted) {
              patch(entry.id, { status: status.state === 'queued' ? 'queued' : 'processing', jobId: job.id, expiresAt: status.expiresAt, jobProgress: jobProgress(status) });
            }
          });
          if (controller.signal.aborted || !exists(entry.id)) continue;
          const result = finished.results[0];
          if (finished.state !== 'succeeded' || !result?.downloadUrl || result.size === null) {
            throw new ApiError(finished.error?.code ?? result?.error?.code ?? finished.state);
          }
          const details = result.details ?? {};
          const serverInput = finished.input?.format;
          patch(entry.id, {
            status: 'done',
            inputFormat: isVideoInputFormat(serverInput) ? serverInput : entry.inputFormat,
            result: {
              format: isVideoFormat(details.format) ? details.format : settings.format,
              size: result.size,
              mime: result.mime,
              durationSeconds: number(details.durationSeconds),
              remuxed: details.remuxed === true,
            },
            resultUrl: result.downloadUrl,
            outputName: names[index],
          });
          done++;
        } catch (error) {
          if (controller.signal.aborted || !exists(entry.id)) continue;
          patch(entry.id, { status: 'error', serverError: videoServerMessage(error, current) });
          failed++;
        } finally {
          controllersRef.current.delete(entry.id);
        }
      }
    };
    try { await Promise.all(Array.from({ length: concurrencyRef.current }, run)); }
    finally { processingRef.current = false; if (mountedRef.current) setIsProcessing(false); }
    return { total: targets.length, done, failed };
  }, [discardJob, exists, patch, support, update]);

  const counts = useMemo<BatchCounts>(() => {
    let checking = 0;
    let invalid = 0;
    let processable = 0;
    let done = 0;
    let failed = 0;
    for (const entry of entries) {
      if (entry.status === 'checking') checking++;
      if (entry.status === 'invalid') invalid++;
      if (isProcessable(entry)) processable++;
      if (entry.status === 'done') done++;
      if (entry.status === 'error') failed++;
    }
    return { total: entries.length, checking, invalid, processable, done, failed };
  }, [entries]);

  const progress = useMemo<RunProgress | null>(() => {
    if (!runIds) return null;
    const ids = new Set(runIds);
    let total = 0;
    let done = 0;
    let failed = 0;
    for (const entry of entries) {
      if (!ids.has(entry.id)) continue;
      total++;
      if (entry.status === 'done') done++;
      if (entry.status === 'error') failed++;
    }
    return total === 0 ? null : { total, done, failed, finished: done + failed };
  }, [entries, runIds]);

  const zipUrl = useMemo(
    () => batchZipUrl(entries.flatMap((entry) => entry.status === 'done' ? [entry.jobId] : []), isProcessing),
    [entries, isProcessing],
  );

  return { entries, support, limits, isProcessing, counts, progress, zipUrl, addFiles, remove, reset, processAll };
}

export type VideoBatch = ReturnType<typeof useVideoBatch>;
