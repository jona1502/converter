package endpoints

import (
	"math"
	"path/filepath"
	"slices"
	"time"

	"miconverter/server/internal/apitypes"
	"miconverter/server/internal/converter"
	"miconverter/server/internal/httpapi"
	"miconverter/server/internal/jobs"
)

// parseVideoOptions prüft video-convert und liefert das kanonische JSON mit
// Standardwerten. quality ist auch bei MP4/WAV zulässig, wirkt aber nur bei MP3.
func parseVideoOptions(video *apitypes.VideoOptions) (options, error) {
	if !slices.Contains(apitypes.VideoFormats(), video.Format) {
		return options{}, invalidOptions()
	}
	quality := video.Quality.Or(apitypes.VideoDefaultQuality)
	if math.IsNaN(quality) || math.IsInf(quality, 0) || quality < 0 || quality > 1 {
		return options{}, invalidOptions()
	}
	target := string(video.Format)
	canonical, err := jobs.CanonicalJSON(map[string]any{"tool": "video-convert", "format": target, "quality": quality})
	return options{tool: "video-convert", canonical: canonical, format: target}, err
}

// videoCapabilities: Grenzen aus der Konfiguration, Verfügbarkeit aus der Probe.
func (a *API) videoCapabilities(report converter.Report) apitypes.VideoCapabilities {
	return apitypes.VideoCapabilities{Available: report.Video.Available,
		InputFormats: apitypes.VideoInputFormats(), OutputFormats: apitypes.VideoFormats(),
		QualityFormats: []apitypes.VideoFormat{apitypes.VideoMP3}, DefaultQuality: apitypes.VideoDefaultQuality,
		MaxFileBytes: a.cfg.VideoMaxInputBytes, MaxDurationSeconds: a.cfg.VideoMaxDurationSeconds,
		MaxEdge: a.cfg.VideoMaxEdge, MaxOutputBytes: a.cfg.VideoMaxOutputBytes}
}

// requireVideo liefert 503, solange die Konverter-Probe ffmpeg nicht bestätigt.
func (a *API) requireVideo() error {
	report, err := converter.LoadReport(filepath.Join(a.cfg.StorageDir, converter.ReportFile), time.Now().UTC(), 15*time.Minute)
	if err != nil || !report.Video.Available {
		return httpapi.NewError(503, apitypes.CodeServiceUnavailable, "Videoverarbeitung ist nicht verfügbar.")
	}
	return nil
}
