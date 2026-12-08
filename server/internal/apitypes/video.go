package apitypes

import "miconverter/server/internal/validation"

// Werkzeug video-convert (docs/superpowers/specs/2026-12-08-video-convert-design.md).
const ToolVideoConvert Tool = "video-convert"

// Fehlercodes von video-convert: Video ohne Tonspur bei Ziel MP3/WAV bzw.
// keine verwertbare Videospur bei Ziel MP4.
const (
	ProcNoAudioStream    ProcessingErrorCode = "no-audio-stream"
	ProcUnsupportedVideo ProcessingErrorCode = "unsupported-video"
)

// Eingabeformate von video-convert (per Magic Bytes erkannt).
const (
	InputMP4  InputFormat = "mp4"
	InputMOV  InputFormat = "mov"
	InputM4V  InputFormat = "m4v"
	InputWebM InputFormat = "webm"
	InputMKV  InputFormat = "mkv"
)

// VideoInputFormats: Eingabeformate von video-convert in Vertragsreihenfolge.
func VideoInputFormats() []InputFormat {
	return []InputFormat{InputMP4, InputMOV, InputM4V, InputWebM, InputMKV}
}

// VideoFormat: Feld format der video-convert-Optionen (Inline-Enum).
type VideoFormat string

const (
	VideoMP4 VideoFormat = "mp4"
	VideoMP3 VideoFormat = "mp3"
	VideoWAV VideoFormat = "wav"
)

func VideoFormats() []VideoFormat { return []VideoFormat{VideoMP4, VideoMP3, VideoWAV} }

// VideoDefaultQuality: wie Audio, 0,8 entspricht LAME V2.
const VideoDefaultQuality = 0.8

// VideoOptions: Optionen von video-convert. quality wirkt nur bei mp3.
type VideoOptions struct {
	Tool    Tool                         `json:"tool"`
	Format  VideoFormat                  `json:"format"`
	Quality validation.Optional[float64] `json:"quality,omitzero" strict:"notnull"`
}

// VideoCapabilities: capabilities.video (Verfügbarkeit per echter ffmpeg-Probe).
type VideoCapabilities struct {
	Available          bool          `json:"available"`
	InputFormats       []InputFormat `json:"inputFormats"`
	OutputFormats      []VideoFormat `json:"outputFormats"`
	QualityFormats     []VideoFormat `json:"qualityFormats"`
	DefaultQuality     float64       `json:"defaultQuality"`
	MaxFileBytes       int64         `json:"maxFileBytes"`
	MaxDurationSeconds int64         `json:"maxDurationSeconds"`
	MaxEdge            int64         `json:"maxEdge"`
	MaxOutputBytes     int64         `json:"maxOutputBytes"`
}

// VideoDetails: details eines video-convert-Ergebnisses. remuxed ist true,
// wenn MP4 ohne Neukodierung umverpackt wurde.
type VideoDetails struct {
	Format          VideoFormat `json:"format"`
	DurationSeconds float64     `json:"durationSeconds"`
	Remuxed         bool        `json:"remuxed"`
}

// Video liefert die video-convert-Optionen, falls gesetzt.
func (o JobOptions) Video() (*VideoOptions, bool) {
	v, ok := o.Value.(*VideoOptions)
	return v, ok
}
