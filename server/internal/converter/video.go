package converter

import (
	"encoding/json"
	"errors"

	"miconverter/server/internal/apitypes"
)

// isVideo: options.tool ist video-convert (Optionen sind bereits geprüft).
func (r Request) isVideo() bool {
	var head struct {
		Tool string `json:"tool"`
	}
	return json.Unmarshal(r.Options, &head) == nil && head.Tool == "video-convert"
}

var videoFormats = map[string]bool{"mp4": true, "mp3": true, "wav": true}

// ValidateVideoDetails prüft details des einzigen video-convert-Ergebnisses:
// bekanntes Zielformat, Dauer bis zur Höchstdauer, remuxed nur bei MP4.
func ValidateVideoDetails(raw []byte, limits Limits) (json.RawMessage, error) {
	if len(raw) > MaxDetailsBytes {
		return nil, detailsErr(errors.New("zu groß"))
	}
	o, err := parseObject(raw, []string{"format", "durationSeconds", "remuxed"}, nil)
	if err != nil {
		return nil, detailsErr(err)
	}
	var d apitypes.VideoDetails
	format, err := o.str("format", 8)
	if err != nil || !videoFormats[format] {
		return nil, detailsErr(errors.New("format"))
	}
	d.Format = apitypes.VideoFormat(format)
	if d.DurationSeconds, err = o.number("durationSeconds", 0, float64(limits.VideoMaxDurationSeconds)); err != nil {
		return nil, detailsErr(err)
	}
	if d.Remuxed, err = o.boolean("remuxed"); err != nil {
		return nil, detailsErr(err)
	}
	if d.Remuxed && d.Format != apitypes.VideoMP4 {
		return nil, detailsErr(errors.New("remuxed nur bei mp4"))
	}
	return json.Marshal(d)
}

// VideoReport ist durch eine echte ffmpeg-Rundreise bestätigt. Fehlt der
// Abschnitt (älterer Bericht oder Image ohne ffmpeg), gilt das Werkzeug als
// nicht verfügbar.
type VideoReport struct {
	Available bool `json:"available"`
}

func decodeVideo(o object) (VideoReport, error) {
	raw, present := o["video"]
	if !present {
		return VideoReport{}, nil
	}
	m, err := parseObject(raw, []string{"available"}, nil)
	if err != nil {
		return VideoReport{}, err
	}
	available, err := m.boolean("available")
	return VideoReport{Available: available}, err
}
