package jobs

import "errors"

// VideoFallbackBase ist der Downloadname ohne verwertbaren Originalnamen.
const VideoFallbackBase = "video"

// VideoExtensions und VideoMIME je Zielformat von video-convert.
var (
	VideoExtensions = map[string]string{"mp4": "mp4", "mp3": "mp3", "wav": "wav"}
	VideoMIME       = map[string]string{"mp4": "video/mp4", "mp3": "audio/mpeg", "wav": "audio/wav"}
)

// VideoDownloadName wie Audio: Suffix "konvertiert" nur, wenn sich das
// Format nicht ändert (MP4 zu MP4). output muss ein Video-Zielformat sein.
func VideoDownloadName(originalName, inputFormat, outputFormat string) string {
	name := CleanBase(originalName, VideoFallbackBase)
	if inputFormat == outputFormat {
		name += "-konvertiert"
	}
	return name + "." + VideoExtensions[outputFormat]
}

func (u Upload) videoRow(originalName string) ([]resultRow, error) {
	mime, ok := VideoMIME[u.OutputFormat]
	if !ok {
		return nil, errors.New("jobs: Video-Zielformat nicht erzeugbar")
	}
	return []resultRow{{ordinal: 0, mime: mime,
		name: VideoDownloadName(originalName, u.InputFormat, u.OutputFormat)}}, nil
}
