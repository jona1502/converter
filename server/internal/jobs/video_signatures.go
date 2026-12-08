package jobs

import (
	"bytes"
	"strings"
)

// Formaterkennung für video-convert anhand der ersten Dateibytes. Sie
// entscheidet nur über die Annahme (415 unsupported-type); Spuren, Codecs,
// Dauer und Abmessungen prüft der Konverter (ffprobe) im Worker.

// quickTimeBoxes: erste Box einer QuickTime-Datei ohne ftyp (ältere MOV).
var quickTimeBoxes = [][]byte{[]byte("moov"), []byte("mdat"), []byte("wide"), []byte("free"), []byte("skip")}

// mp4Brands: Präfixe gängiger ISO-BMFF-Hauptmarken mit Video.
var mp4Brands = []string{"iso", "mp4", "avc1", "MSNV", "dash", "XAVC", "mmp4", "3gp", "3g2", "f4v "}

// DetectVideoFormat liefert mp4, mov, m4v, webm, mkv oder "".
func DetectVideoFormat(head []byte) string {
	if len(head) >= 12 && bytes.Equal(head[4:8], []byte("ftyp")) {
		brand := string(head[8:12])
		switch {
		case brand == "qt  ":
			return "mov"
		case strings.HasPrefix(brand, "M4V"):
			return "m4v"
		}
		for _, prefix := range mp4Brands {
			if strings.HasPrefix(brand, prefix) {
				return "mp4"
			}
		}
		return ""
	}
	if len(head) >= 8 {
		for _, box := range quickTimeBoxes {
			if bytes.Equal(head[4:8], box) {
				return "mov"
			}
		}
	}
	return matroskaDocType(head)
}

// matroskaDocType liest das DocType-Element (0x4282) aus dem EBML-Kopf.
func matroskaDocType(head []byte) string {
	if len(head) < 8 || !bytes.Equal(head[:4], []byte{0x1a, 0x45, 0xdf, 0xa3}) {
		return ""
	}
	window := head[:min(len(head), 64)]
	i := bytes.Index(window, []byte{0x42, 0x82})
	// Größe als 1-Byte-VINT (0x80 | n); DocType ist kurz.
	if i < 0 || i+3 > len(window) || window[i+2]&0x80 == 0 {
		return ""
	}
	n := int(window[i+2] & 0x7f)
	if i+3+n > len(window) {
		return ""
	}
	switch string(window[i+3 : i+3+n]) {
	case "webm":
		return "webm"
	case "matroska":
		return "mkv"
	}
	return ""
}
