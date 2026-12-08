/** Eine Excel-Arbeitsmappe: lokale Prüfung, ausdrücklicher Upload, Polling, CSV oder ZIP und frühere Löschung. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, capabilities, createJob, deleteJob, pollJob } from '../../lib/api/client';
import { jobProgress } from '../../lib/api/progress';
import {
  buildExcelCsvOptions,
  checkWorkbookFile,
  EXCEL_CSV_LIMITS,
  excelCsvMessage,
  workbookCheckMessage,
  type ExcelCsvLimits,
  type ExcelCsvSettings,
} from '../../lib/excel-csv';
import type { FileEntry } from './FileList';
import type { BatchCounts, RunProgress } from './useImageBatch';

export interface ExcelCsvResult {
  readonly size: number;
  /** Exportierte Tabellenblätter. */
  readonly sheetCount: number;
  /** Arbeitsblätter der Mappe. */
  readonly sourceSheetCount: number;
  /** Geschriebene Zeilen über alle Blätter. */
  readonly rowCount: number;
  /** true: ZIP mit einer CSV je Blatt, sonst eine CSV. */
  readonly archive: boolean;
  readonly settings: ExcelCsvSettings;
}

export interface ExcelCsvEntry extends FileEntry {
  readonly file: File;
  readonly result?: ExcelCsvResult;
}
type Support = { status: 'checking' | 'ready' } | { status: 'unsupported'; reason: 'apis' | 'encoder' };

const isCount = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

export function useExcelCsvBatch() {
  const [entry, setEntry] = useState<ExcelCsvEntry | null>(null);
  const entryRef = useRef<ExcelCsvEntry | null>(null);
  const [support, setSupport] = useState<Support>({ status: 'checking' });
  const [limits, setLimits] = useState<ExcelCsvLimits>(EXCEL_CSV_LIMITS);
  const [isProcessing, setIsProcessing] = useState(false);
  const mounted = useRef(false);
  const nextId = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const jobId = useRef<string | null>(null);
  const key = useRef<string | null>(null);
  const keyFor = useRef('');
  const running = useRef(false);
  const generation = useRef(0);
  const update = useCallback((value: ExcelCsvEntry | null) => {
    entryRef.current = value;
    if (mounted.current) setEntry(value);
  }, []);
  const patch = useCallback((id: string, changes: Partial<ExcelCsvEntry>) => {
    if (entryRef.current?.id === id) update({ ...entryRef.current, ...changes });
  }, [update]);
  const discardJob = useCallback(() => {
    if (jobId.current) { void deleteJob(jobId.current).catch(() => {}); jobId.current = null; }
  }, []);
  const reset = useCallback(() => {
    generation.current++;
    controller.current?.abort();
    controller.current = null;
    discardJob();
    key.current = null;
    running.current = false;
    update(null);
    if (mounted.current) setIsProcessing(false);
  }, [discardJob, update]);

  useEffect(() => {
    mounted.current = true;
    const check = new AbortController();
    capabilities(check.signal).then(value => {
      if (check.signal.aborted) return;
      const spreadsheet = value.spreadsheet;
      if (!spreadsheet?.available || !value.tools?.includes('excel-csv')) {
        setSupport({ status: 'unsupported', reason: 'encoder' });
        return;
      }
      setLimits({ maxFileBytes: spreadsheet.maxFileBytes, maxUncompressedBytes: spreadsheet.maxUncompressedBytes,
        maxCells: spreadsheet.maxCells, maxSheets: spreadsheet.maxSheets, maxOutputBytes: spreadsheet.maxOutputBytes });
      setSupport({ status: 'ready' });
    }).catch(() => { if (!check.signal.aborted) setSupport({ status: 'unsupported', reason: 'apis' }); });
    return () => { check.abort(); mounted.current = false; reset(); };
  }, [reset]);

  useEffect(() => {
    if (entry?.status !== 'done' || !entry.expiresAt) return;
    const expiry = Date.parse(entry.expiresAt);
    const timer = setTimeout(() => patch(entry.id, { status: 'error', resultUrl: undefined,
      serverError: 'Der Auftrag ist abgelaufen. Bitte erstellen Sie die CSV erneut.' }), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [entry, patch]);

  const addFiles = useCallback((files: File[]): boolean => {
    if (entryRef.current || !files.length || support.status !== 'ready') return false;
    const file = files[0]!;
    const id = `excel-csv-${++nextId.current}`;
    update({ id, file, name: file.name, size: file.size, status: 'checking' });
    void checkWorkbookFile(file, limits.maxFileBytes).then(result => {
      if (!mounted.current || entryRef.current?.id !== id) return;
      patch(id, result.ok ? { status: 'ready' } : { status: 'invalid', serverError: workbookCheckMessage(result.code, limits) });
    }).catch(() => patch(id, { status: 'invalid', serverError: 'Die Datei konnte nicht gelesen werden.' }));
    return true;
  }, [limits, patch, support.status, update]);

  const process = useCallback(async (settings: ExcelCsvSettings) => {
    const target = entryRef.current;
    if (!target || !['ready', 'error', 'done'].includes(target.status) || running.current || support.status !== 'ready') return;
    const currentGeneration = generation.current;
    const active = () => mounted.current && generation.current === currentGeneration && entryRef.current?.id === target.id;
    const abort = new AbortController();
    controller.current = abort;
    running.current = true;
    setIsProcessing(true);
    discardJob();
    patch(target.id, { status: 'uploading', serverError: undefined, result: undefined, resultUrl: undefined, expiresAt: undefined });
    try {
      const options = buildExcelCsvOptions(settings);
      // Gleiche Einstellungen, gleicher Schlüssel: eine Wiederholung nach Netzfehler erzeugt keinen zweiten Auftrag.
      const signature = JSON.stringify(options);
      if (keyFor.current !== signature) key.current = null;
      keyFor.current = signature;
      key.current ??= crypto.randomUUID();
      const job = await createJob(target.file, options, key.current, abort.signal, waiting => {
        if (active()) patch(target.id, { status: waiting ? 'queued' : 'uploading' });
      });
      if (!active() || abort.signal.aborted) { void deleteJob(job.id).catch(() => {}); return; }
      key.current = null;
      jobId.current = job.id;
      const finished = await pollJob(job, abort.signal, status => {
        if (active()) patch(target.id, { status: status.state === 'queued' ? 'queued' : 'processing', expiresAt: status.expiresAt, jobProgress: jobProgress(status) });
      });
      if (!active() || abort.signal.aborted) return;
      const result = finished.results[0];
      if (finished.state !== 'succeeded' || finished.results.length !== 1 || !result?.downloadUrl || result.size === null) {
        throw new ApiError(finished.error?.code ?? result?.error?.code ?? finished.state);
      }
      const { sheetCount, sourceSheetCount, rowCount, archive } = (result.details ?? {}) as Record<string, unknown>;
      const expectArchive = settings.sheets === 'all';
      const valid = isCount(sheetCount, 1, limits.maxSheets) && isCount(sourceSheetCount, sheetCount, limits.maxSheets)
        && isCount(rowCount, 0, limits.maxCells) && archive === expectArchive
        && (archive ? result.mime === 'application/zip' : result.mime.startsWith('text/csv') && sheetCount === 1)
        && result.size <= limits.maxOutputBytes;
      if (!valid) throw new ApiError('encode-failed');
      patch(target.id, { status: 'done', result: { size: result.size, sheetCount, sourceSheetCount, rowCount, archive, settings },
        resultUrl: result.downloadUrl, outputName: result.downloadName, expiresAt: finished.expiresAt });
    } catch (error) {
      if (active() && !abort.signal.aborted) patch(target.id, { status: 'error', serverError: excelCsvMessage(error, limits) });
    } finally {
      if (generation.current === currentGeneration) {
        running.current = false;
        controller.current = null;
        if (mounted.current) setIsProcessing(false);
      }
    }
  }, [discardJob, limits, patch, support.status]);

  const processable = entry && ['ready', 'error', 'done'].includes(entry.status) ? 1 : 0;
  const counts: BatchCounts = { total: entry ? 1 : 0, checking: entry?.status === 'checking' ? 1 : 0,
    invalid: entry?.status === 'invalid' ? 1 : 0, processable, done: entry?.status === 'done' ? 1 : 0, failed: entry?.status === 'error' ? 1 : 0 };
  const progress: RunProgress | null = entry && (isProcessing || ['done', 'error'].includes(entry.status))
    ? { total: 1, done: counts.done, failed: counts.failed, finished: counts.done + counts.failed } : null;
  return { entry, entries: entry ? [entry] : [], support, limits, isProcessing, counts, progress, addFiles, process, reset, remove: reset };
}
