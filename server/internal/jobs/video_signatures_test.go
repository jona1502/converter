package jobs

import "testing"

func ebml(docType string) []byte {
	head := []byte{0x1a, 0x45, 0xdf, 0xa3, 0xa3, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, byte(0x80 | len(docType))}
	return append(head, docType...)
}

func box(kind string, brand string) []byte {
	return append([]byte{0, 0, 0, 0x20}, []byte(kind+brand+"\x00\x00\x02\x00")...)
}

func TestDetectVideoFormat(t *testing.T) {
	cases := []struct {
		name string
		head []byte
		want string
	}{
		{"mp4 isom", box("ftyp", "isom"), "mp4"},
		{"mp4 mp42", box("ftyp", "mp42"), "mp4"},
		{"3gp", box("ftyp", "3gp5"), "mp4"},
		{"mov ftyp", box("ftyp", "qt  "), "mov"},
		{"mov ohne ftyp", box("moov", "mvhd"), "mov"},
		{"m4v", box("ftyp", "M4V "), "m4v"},
		{"webm", ebml("webm"), "webm"},
		{"mkv", ebml("matroska"), "mkv"},
		{"m4a ist kein Video", box("ftyp", "M4A "), ""},
		{"heic ist kein Video", box("ftyp", "heic"), ""},
		{"avif ist kein Video", box("ftyp", "avif"), ""},
		{"unbekannter DocType", ebml("xyz"), ""},
		{"EBML abgeschnitten", []byte{0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x88, 'm', 'a'}, ""},
		{"HLS-Playlist", []byte("#EXTM3U\n#EXT-X-VERSION:3\n"), ""},
		{"concat-Liste", []byte("ffconcat version 1.0\nfile '/etc/passwd'\n"), ""},
		{"AVI", []byte("RIFF\x00\x00\x00\x00AVI LIST"), ""},
		{"zu kurz", []byte{0, 0, 0}, ""},
		{"leer", nil, ""},
	}
	for _, tc := range cases {
		if got := DetectVideoFormat(tc.head); got != tc.want {
			t.Errorf("%s: %q, erwartet %q", tc.name, got, tc.want)
		}
	}
}

func TestVideoDownloadName(t *testing.T) {
	cases := []struct{ name, in, out, want string }{
		{"urlaub.mov", "mov", "mp4", "urlaub.mp4"},
		{"clip.mp4", "mp4", "mp3", "clip.mp3"},
		{"clip.mp4", "mp4", "mp4", "clip-konvertiert.mp4"},
		{"", "mkv", "wav", "video.wav"},
	}
	for _, tc := range cases {
		if got := VideoDownloadName(tc.name, tc.in, tc.out); got != tc.want {
			t.Errorf("%q: %q, erwartet %q", tc.name, got, tc.want)
		}
	}
	if VideoMIME["mp4"] != "video/mp4" || VideoMIME["mp3"] != "audio/mpeg" || VideoMIME["wav"] != "audio/wav" {
		t.Fatal("MIME-Typen")
	}
}

func TestVideoResultRows(t *testing.T) {
	rows, err := Upload{Tool: "video-convert", InputFormat: "mov", OutputFormat: "mp4"}.resultRows("Ferien.MOV")
	if err != nil || len(rows) != 1 || rows[0].mime != "video/mp4" || rows[0].name != "Ferien.mp4" {
		t.Fatalf("%+v %v", rows, err)
	}
	if _, err := (Upload{Tool: "video-convert", InputFormat: "mov", OutputFormat: "gif"}).resultRows("x.mov"); err == nil {
		t.Fatal("unbekanntes Zielformat angenommen")
	}
}
