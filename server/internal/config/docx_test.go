package config

import (
	"testing"
	"time"
)

func TestDocxLimitsDefaultsAndOverride(t *testing.T) {
	c := mustLoad(t, map[string]string{"CONVERTER_ENVIRONMENT": "test"})
	got := []int64{c.DocxMaxInputBytes, c.DocxMaxUncompressedBytes, c.DocxMaxOutputBytes, c.DocxMaxPages, c.DocxMemoryBytes}
	want := []int64{20_971_520, 209_715_200, 52_428_800, 500, 2_147_483_648}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("Standardwerte = %v, erwartet %v", got, want)
		}
	}
	if c.DocxTimeout != 180*time.Second {
		t.Fatalf("DocxTimeout = %v", c.DocxTimeout)
	}
	c = mustLoad(t, map[string]string{"CONVERTER_ENVIRONMENT": "test", "CONVERTER_DOCX_MAX_PAGES": "7", "CONVERTER_DOCX_TIMEOUT_SECONDS": "60"})
	if c.DocxMaxPages != 7 || c.DocxTimeout != time.Minute {
		t.Fatalf("Überschreibung: %d %v", c.DocxMaxPages, c.DocxTimeout)
	}
}

func TestDocxLimitsMustBePositive(t *testing.T) {
	for _, name := range []string{"DOCX_MAX_INPUT_BYTES", "DOCX_MAX_UNCOMPRESSED_BYTES", "DOCX_MAX_OUTPUT_BYTES", "DOCX_MAX_PAGES", "DOCX_MEMORY_BYTES", "DOCX_TIMEOUT_SECONDS"} {
		for _, value := range []string{"0", "-1", "x"} {
			if _, err := Load(env(map[string]string{"CONVERTER_ENVIRONMENT": "test", "CONVERTER_" + name: value})); err == nil {
				t.Errorf("%s=%q muss abgelehnt werden", name, value)
			}
		}
	}
}
