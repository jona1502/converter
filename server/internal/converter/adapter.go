package converter

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"miconverter/server/internal/config"
	"miconverter/server/internal/jobs"
	"miconverter/server/internal/storage"
)

// Processor verbindet die Auftragssteuerung mit dem privaten Prozessprotokoll.
// Keine Dateipfade oder IDs aus dem Kindprozess werden als Autorität übernommen.
type Processor struct {
	runner *Runner
	cfg    *config.Config
}

func NewProcessor(runner *Runner, cfg *config.Config) *Processor {
	if runner == nil {
		runner = NewRunner()
	}
	return &Processor{runner: runner, cfg: cfg}
}

func (p *Processor) request(task jobs.Task) (Request, error) {
	c := p.cfg
	limits := Limits{
		MarkdownMaxInputBytes: c.MarkdownMaxInputBytes, MarkdownMaxOutputBytes: c.MarkdownMaxOutputBytes, MarkdownMaxPages: c.MarkdownMaxPages,
		ImagePdfMaxImages: c.ImagePdfMaxImages, ImagePdfMaxInputBytes: c.ImagePdfMaxInputBytes,
		ImageMaxInputBytes: c.ImageMaxInputBytes, ImageMaxPixels: c.ImageMaxPixels,
		ImageMaxEdge: int64(c.ImageMaxEdge), ImageMaxOutputBytes: c.ImageMaxOutputBytes,
		PdfMaxInputBytes: c.PdfMaxInputBytes, PdfMaxResultsTotalBytes: c.PdfMaxResultsTotalBytes,
		PdfImageMaxPixels: c.PdfImageMaxPixels, PdfRenderMaxPages: c.PdfRenderMaxPages,
		AudioMaxInputBytes: c.AudioMaxInputBytes, AudioMaxDurationSeconds: c.AudioMaxDurationSeconds,
		AudioMaxChannels: c.AudioMaxChannels, AudioMaxSampleRate: c.AudioMaxSampleRate,
		AudioMaxOutputBytes:      c.AudioMaxOutputBytes,
		SpreadsheetMaxInputBytes: c.SpreadsheetMaxInputBytes, SpreadsheetMaxUncompressedBytes: c.SpreadsheetMaxUncompressedBytes,
		SpreadsheetMaxCells: c.SpreadsheetMaxCells, SpreadsheetMaxSheets: c.SpreadsheetMaxSheets,
		SpreadsheetMaxOutputBytes: c.SpreadsheetMaxOutputBytes,
		VideoMaxInputBytes:        c.VideoMaxInputBytes, VideoMaxDurationSeconds: c.VideoMaxDurationSeconds,
		VideoMaxEdge: c.VideoMaxEdge, VideoMaxOutputBytes: c.VideoMaxOutputBytes,
		DocxMaxInputBytes: c.DocxMaxInputBytes, DocxMaxUncompressedBytes: c.DocxMaxUncompressedBytes,
		DocxMaxOutputBytes: c.DocxMaxOutputBytes, DocxMaxPages: c.DocxMaxPages,
	}
	if limits.VideoMaxInputBytes == 0 {
		defaults := DefaultLimits()
		limits.VideoMaxInputBytes, limits.VideoMaxDurationSeconds = defaults.VideoMaxInputBytes, defaults.VideoMaxDurationSeconds
		limits.VideoMaxEdge, limits.VideoMaxOutputBytes = defaults.VideoMaxEdge, defaults.VideoMaxOutputBytes
	}
	if limits.MarkdownMaxInputBytes == 0 {
		limits.MarkdownMaxInputBytes = 2_097_152
	}
	if limits.MarkdownMaxOutputBytes == 0 {
		limits.MarkdownMaxOutputBytes = 20_971_520
	}
	if limits.ImagePdfMaxImages == 0 {
		limits.ImagePdfMaxImages = 30
	}
	if limits.ImagePdfMaxInputBytes == 0 {
		limits.ImagePdfMaxInputBytes = 104_857_600
	}
	if limits.MarkdownMaxPages == 0 {
		limits.MarkdownMaxPages = 300
	}
	if limits.PdfRenderMaxPages == 0 {
		limits.PdfRenderMaxPages = 100
	}
	defaultSpreadsheetLimits(&limits)
	defaultDocxLimits(&limits)
	req := Request{Source: task.InputPath, Options: task.Options, Limits: limits,
		MemoryBytes: 1 << 30, Timeout: c.ImageTimeout, OutputLimit: c.ImageMaxOutputBytes}
	for _, target := range task.Results {
		req.Results = append(req.Results, ResultTarget{ID: storage.FormatUUID(target.ID), Level: target.Level, Path: target.Path})
	}
	if task.Tool == "markdown-pdf" {
		req.Timeout = c.MarkdownTimeout
		req.OutputLimit = limits.MarkdownMaxOutputBytes
	}
	if task.Tool == "pdf-rotate" {
		// Ausgabe ≈ Eingabe: gleiche Grenzen und Zeit wie PDF-Verarbeitung.
		req.Timeout = c.PdfTimeout
		req.OutputLimit = c.PdfMaxResultsTotalBytes
		if task.OutputBudget > 0 {
			req.OutputLimit = min(req.OutputLimit, task.OutputBudget)
			req.Limits.PdfMaxResultsTotalBytes = req.OutputLimit
		}
	}
	if task.Tool == "pdf-split" {
		// Ein Ergebnis (PDF oder ZIP) im Rahmen des PDF-Gesamtbudgets.
		if task.OutputBudget <= 0 {
			return Request{}, invalid("PDF-Arbeitsbudget fehlt")
		}
		req.Limits.PdfMaxResultsTotalBytes = min(c.PdfMaxResultsTotalBytes, task.OutputBudget)
		req.Timeout = c.PdfTimeout
		req.OutputLimit = req.Limits.PdfMaxResultsTotalBytes
	}
	if task.Tool == "pdf-merge" {
		// Eingaben sind höchstens PdfMaxInputBytes; das Ergebnis erhält dieselbe Grenze.
		req.Timeout = c.PdfTimeout
		req.OutputLimit = c.PdfMaxInputBytes
	}
	if task.Tool == "image-pdf" {
		// Ein Bündel dekodiert bis zu ImagePdfMaxImages Bilder nacheinander.
		req.Timeout = c.PdfTimeout
	}
	if task.Tool == "pdf-to-image" {
		// Ein Ergebnis (Bild oder ZIP) im PDF-Gesamtbudget dieses Versuchs.
		budget := c.PdfMaxResultsTotalBytes
		if task.OutputBudget > 0 {
			budget = min(budget, task.OutputBudget)
		}
		req.Limits.PdfMaxResultsTotalBytes = budget
		req.Timeout = c.PdfTimeout
		req.OutputLimit = budget
	}
	if task.Tool == "excel-csv" {
		// Ein Ergebnis (CSV oder ZIP); Laufzeit wie Bilder (Standard).
		req.OutputLimit = limits.SpreadsheetMaxOutputBytes
	}
	if task.Tool == "docx-pdf" {
		// soffice.bin erbt RLIMIT_AS/CPU/FSIZE des Konverters; eigene Zeit und
		// mehr Adressraum als die übrigen Parser (Design: Sicherheit, Prozess).
		req.Timeout = c.DocxTimeout
		req.OutputLimit = limits.DocxMaxOutputBytes
		req.MemoryBytes = c.DocxMemoryBytes
		if req.Timeout <= 0 {
			req.Timeout = 180 * time.Second
		}
		if req.MemoryBytes <= 0 {
			req.MemoryBytes = 2 << 30
		}
	}
	if task.Tool == "audio-convert" {
		req.Timeout = c.AudioTimeout
		req.OutputLimit = c.AudioMaxOutputBytes
	}
	if task.Tool == "video-convert" {
		// ffmpeg erbt RLIMIT_AS/CPU/FSIZE des Konverters (Design: Sandbox und ffmpeg).
		req.Timeout = c.VideoTimeout
		req.OutputLimit = limits.VideoMaxOutputBytes
		req.MemoryBytes = c.VideoMemoryBytes
		if req.Timeout <= 0 {
			req.Timeout = 600 * time.Second
		}
		if req.MemoryBytes <= 0 {
			req.MemoryBytes = 2 << 30
		}
	}
	if task.Tool == "pdf-compress" {
		if task.OutputBudget <= 0 {
			return Request{}, invalid("PDF-Arbeitsbudget fehlt")
		}
		req.Limits.PdfMaxResultsTotalBytes = min(c.PdfMaxResultsTotalBytes, task.OutputBudget)
		req.Timeout = c.PdfTimeout
		// Recoveries retain already published variants; the isolated process only
		// receives the still-pending levels, in their original order.
		var options map[string]json.RawMessage
		if err := json.Unmarshal(task.Options, &options); err != nil {
			return Request{}, fmt.Errorf("converter: task options: %w", err)
		}
		levels := make([]string, 0, len(task.Results))
		for _, result := range task.Results {
			levels = append(levels, result.Level)
		}
		encoded, err := json.Marshal(levels)
		if err != nil {
			return Request{}, err
		}
		options["levels"] = encoded
		req.Options, err = json.Marshal(options)
		if err != nil {
			return Request{}, err
		}
		req.OutputLimit = req.Limits.PdfMaxResultsTotalBytes
	}
	return req, nil
}

func (p *Processor) Process(ctx context.Context, task jobs.Task, emit func(jobs.Event) error) (jobs.Outcome, error) {
	req, err := p.request(task)
	if err != nil {
		return jobs.Outcome{}, err
	}
	ids := map[string][16]byte{}
	for _, target := range task.Results {
		ids[storage.FormatUUID(target.ID)] = target.ID
	}
	out, err := p.runner.Run(ctx, req, func(event Event) error {
		next := jobs.Event{Kind: string(event.Kind), Phase: event.Phase, Analysis: event.Analysis, Details: event.Details, Code: event.Code}
		if event.ResultID != "" {
			next.ResultID = ids[event.ResultID]
		}
		if event.Progress != nil {
			var marshalErr error
			next.Progress, marshalErr = json.Marshal(event.Progress)
			if marshalErr != nil {
				return marshalErr
			}
		}
		return emit(next)
	})
	return jobs.Outcome{ErrorCode: out.ErrorCode}, err
}

// PublishLoop refreshes capabilities independently of conversion slots. The
// first successful probe enables API readiness; failure never fabricates formats.
func PublishLoop(ctx context.Context, runner *Runner, path string, logger *slog.Logger) {
	if runner == nil {
		runner = NewRunner()
	}
	if logger == nil {
		logger = slog.Default()
	}
	for {
		report, err := runner.Probe(ctx)
		if err == nil {
			err = WriteReport(path, report)
		}
		if err != nil && ctx.Err() == nil {
			logger.Error("converter capabilities unavailable", "errorType", fmt.Sprintf("%T", err))
		}
		wait := 5 * time.Minute
		if err != nil {
			wait = 5 * time.Second
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
