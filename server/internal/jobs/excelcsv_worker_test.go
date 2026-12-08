package jobs_test

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"testing"

	"miconverter/server/internal/jobs"
	"miconverter/server/internal/store"
)

func newExcelCsvJob(t *testing.T, e env, options string, format string) ([16]byte, [16]byte, store.LoadedJob) {
	t.Helper()
	owner := e.session(t)
	r, err := e.svc.Admit(e.ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("PK\x03\x04workbook")
	e.spool(t, r, data)
	upload := jobs.Upload{Tool: "excel-csv", Options: json.RawMessage(options), OriginalName: "Umsatz 2026." + format,
		Size: int64(len(data)), SHA256: sha256.Sum256(data), InputFormat: format}
	a, err := e.svc.Finalize(e.ctx, owner, r, upload, "")
	if err != nil {
		t.Fatal(err)
	}
	return owner, a.Job.Job.ID, a.Job
}

func TestExcelCsvAcceptanceCreatesOneNamedResult(t *testing.T) {
	e := newEnv(t, defaultLimits())
	_, _, csv := newExcelCsvJob(t, e, `{"delimiter":";","encoding":"utf-8-sig","sheets":"first","tool":"excel-csv"}`, "xlsx")
	if len(csv.Results) != 1 || csv.Results[0].DownloadName != "Umsatz 2026.csv" || csv.Results[0].MIME != "text/csv" || csv.Results[0].Level != nil {
		t.Fatalf("CSV: %+v", csv.Results)
	}
	_, _, archive := newExcelCsvJob(t, e, `{"delimiter":",","encoding":"utf-8","sheets":"all","tool":"excel-csv"}`, "xlsm")
	if len(archive.Results) != 1 || archive.Results[0].DownloadName != "Umsatz 2026-csv.zip" || archive.Results[0].MIME != "application/zip" {
		t.Fatalf("Archiv: %+v", archive.Results)
	}
	if archive.Job.InputFormat != "xlsm" {
		t.Fatalf("Eingabeformat: %q", archive.Job.InputFormat)
	}
}

func TestExcelCsvWorkerPublishesWithinSpreadsheetBudget(t *testing.T) {
	e := newEnv(t, defaultLimits())
	owner, id, _ := newExcelCsvJob(t, e, `{"delimiter":";","encoding":"utf-8-sig","sheets":"all","tool":"excel-csv"}`, "xlsx")
	rt := jobs.NewRuntime(e.pool, jobs.RuntimeConfig{ImageMaxOutputBytes: 10, SpreadsheetMaxOutputBytes: 5_000_000})
	task, _, err := rt.ClaimNext(e.ctx)
	if err != nil || task == nil {
		t.Fatal(err)
	}
	if task.OutputBudget != 5_000_000 || task.Tool != "excel-csv" || len(task.Results) != 1 {
		t.Fatalf("%+v", task)
	}
	processor := processorFunc(func(ctx context.Context, task jobs.Task, emit func(jobs.Event) error) (jobs.Outcome, error) {
		if err := os.WriteFile(task.Results[0].Path, []byte("PK\x03\x04zip"), 0o600); err != nil {
			return jobs.Outcome{}, err
		}
		return jobs.Outcome{}, emit(jobs.Event{Kind: jobs.EventResult, ResultID: task.Results[0].ID,
			Details: json.RawMessage(`{"sheetCount":2,"sourceSheetCount":2,"rowCount":7,"archive":true}`)})
	})
	jobs.NewWorker(rt, e.st, processor, jobs.WorkerConfig{}).Process(e.ctx, task)
	j, err := store.LoadJob(e.ctx, e.pool, id, owner)
	if err != nil {
		t.Fatal(err)
	}
	if j.Job.State != "succeeded" || j.Job.InputWidth != nil || j.Job.InputHeight != nil ||
		string(j.Results[0].Details) != `{"archive": true, "rowCount": 7, "sheetCount": 2, "sourceSheetCount": 2}` {
		t.Fatalf("%+v %+v details=%s", j.Job, j.Results, j.Results[0].Details)
	}
}
