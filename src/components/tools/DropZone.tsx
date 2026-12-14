import { useEffect, useId, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode, type Ref } from 'react';

export interface DropZoneProps {
  /** Wert für das accept-Attribut des Dateifelds. */
  readonly accept: string;
  /** Mehrfachauswahl (Standard: true). */
  readonly multiple?: boolean;
  /** Deaktiviert Auswahl und Drop (z. B. vor der Hydrierung oder ohne Serververfügbarkeit). */
  readonly disabled?: boolean;
  /** Erhält die gewählten bzw. abgelegten Dateien. */
  readonly onFiles: (files: File[]) => void;
  /** Überschrift im Ablagebereich. */
  readonly title?: string;
  /** Beschriftung des Auswahl-Buttons. */
  readonly buttonLabel?: string;
  /** Hinweise zu Formaten und Grenzwerten (wird mit dem Button per aria-describedby verknüpft). */
  readonly children?: ReactNode;
  /** Ref auf den Auswahl-Button, z. B. um nach „Alle entfernen“ den Fokus dorthin zu setzen. */
  readonly buttonRef?: Ref<HTMLButtonElement>;
  /**
   * `hero`: große, zentrierte Fläche der Startseite. `default`: untereinander gestapelte Fläche (Dateiliste der
   * Startseite). `compact` (Standard): Auswahlschritt eines Werkzeugs, Titel und Button in einer Zeile.
   */
  readonly variant?: 'default' | 'hero' | 'compact';
}

function hasFiles(event: DragEvent | ReactDragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

/**
 * Ablagebereich mit echtem, beschriftetem Dateifeld. Das Feld selbst ist visuell versteckt;
 * der Button „Dateien auswählen“ öffnet den Dateidialog und ist per Tastatur erreichbar.
 */
export function DropZone({
  accept,
  multiple = true,
  disabled = false,
  onFiles,
  title = 'Dateien hierher ziehen',
  buttonLabel = 'Dateien auswählen',
  children,
  buttonRef,
  variant = 'compact',
}: DropZoneProps) {
  const inputId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const depthRef = useRef(0);
  const hero = variant === 'hero';
  const compact = variant === 'compact';

  // Verhindert, dass der Browser eine knapp neben dem Ablagebereich abgelegte Datei öffnet
  // und damit die Seite samt Auswahl verlässt.
  useEffect(() => {
    const prevent = (event: DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  const deliver = (list: FileList | null | undefined) => {
    if (!list || list.length === 0) return;
    const files = Array.from(list);
    onFiles(multiple ? files : files.slice(0, 1));
  };

  return (
    <div
      className={hero ? 'drop-zone min-w-0 gap-5 py-14 sm:py-20' : compact ? 'drop-zone drop-zone-compact min-w-0' : 'drop-zone min-w-0 items-stretch gap-4 py-6 text-left sm:py-6'}
      data-dragging={dragging ? 'true' : undefined}
      data-disabled={disabled ? 'true' : undefined}
      onDragEnter={(event) => {
        if (disabled || !hasFiles(event)) return;
        event.preventDefault();
        depthRef.current++;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if (disabled || !hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={() => {
        if (disabled) return;
        depthRef.current = Math.max(0, depthRef.current - 1);
        if (depthRef.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        depthRef.current = 0;
        setDragging(false);
        if (!disabled) deliver(event.dataTransfer.files);
      }}
    >
      <div className={hero ? 'flex min-w-0 flex-col items-center gap-4' : compact ? 'drop-zone-head' : 'flex min-w-0 items-center gap-3'}>
        <svg className={hero ? 'size-10 shrink-0 text-ink' : 'size-6 shrink-0 text-muted'} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M12 16V4m0 0-4 4m4-4 4 4M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
        </svg>
        <p className={hero ? 'text-xl font-semibold tracking-tight sm:text-2xl' : 'text-base font-semibold tracking-tight'}>{dragging ? 'Zum Hinzufügen loslassen' : title}</p>
      </div>
      <label htmlFor={inputId} className="sr-only">
        {buttonLabel} (Dateifeld)
      </label>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        className="sr-only"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        tabIndex={-1}
        aria-describedby={children ? hintId : undefined}
        onChange={(event) => {
          deliver(event.currentTarget.files);
          // Zurücksetzen, damit dieselbe Datei erneut gewählt werden kann.
          event.currentTarget.value = '';
        }}
      />
      <button
        ref={buttonRef}
        type="button"
        className={hero ? 'btn btn-primary btn-lg' : compact ? 'btn btn-secondary drop-zone-action' : 'btn btn-secondary self-start'}
        disabled={disabled}
        aria-describedby={children ? hintId : undefined}
        onClick={() => inputRef.current?.click()}
      >
        {buttonLabel}
      </button>
      {children && (
        <div id={hintId} className={hero ? 'hint flex max-w-prose flex-col gap-1' : compact ? 'hint drop-zone-hint flex flex-col gap-0.5' : 'hint flex max-w-prose flex-col gap-1 border-t border-border pt-3'}>
          {children}
        </div>
      )}
    </div>
  );
}
