package config

import "testing"

func TestSpreadsheetLimitsDefaultsAndOverride(t *testing.T) {
	c := mustLoad(t, map[string]string{"CONVERTER_ENVIRONMENT": "test"})
	got := []int64{c.SpreadsheetMaxInputBytes, c.SpreadsheetMaxUncompressedBytes, c.SpreadsheetMaxCells, c.SpreadsheetMaxSheets, c.SpreadsheetMaxOutputBytes}
	want := []int64{20_971_520, 209_715_200, 1_000_000, 100, 104_857_600}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("Standardwerte = %v, erwartet %v", got, want)
		}
	}
	c = mustLoad(t, map[string]string{"CONVERTER_ENVIRONMENT": "test", "CONVERTER_SPREADSHEET_MAX_CELLS": "500", "CONVERTER_SPREADSHEET_MAX_SHEETS": "3"})
	if c.SpreadsheetMaxCells != 500 || c.SpreadsheetMaxSheets != 3 {
		t.Fatalf("Überschreibung: %d %d", c.SpreadsheetMaxCells, c.SpreadsheetMaxSheets)
	}
}

func TestSpreadsheetLimitsMustBePositive(t *testing.T) {
	for _, name := range []string{"SPREADSHEET_MAX_INPUT_BYTES", "SPREADSHEET_MAX_UNCOMPRESSED_BYTES", "SPREADSHEET_MAX_CELLS", "SPREADSHEET_MAX_SHEETS", "SPREADSHEET_MAX_OUTPUT_BYTES"} {
		for _, value := range []string{"0", "-1", "x"} {
			if _, err := Load(env(map[string]string{"CONVERTER_ENVIRONMENT": "test", "CONVERTER_" + name: value})); err == nil {
				t.Errorf("%s=%q muss abgelehnt werden", name, value)
			}
		}
	}
}
