package jobs_test

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"testing"
	"time"

	"miconverter/server/internal/jobs"
	"miconverter/server/internal/store"
)

func newDocxPdfJob(t *testing.T, e env, name string) ([16]byte, [16]byte, store.LoadedJob) {
	t.Helper()
	owner := e.session(t)
	r, err := e.svc.Admit(e.ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	data := []byte("PK\x03\x04document")
	e.spool(t, r, data)
	upload := jobs.Upload{Tool: "docx-pdf", Options: json.RawMessage(`{"tool":"docx-pdf"}`), OriginalName: name,
		Size: int64(len(data)), SHA256: sha256.Sum256(data), InputFormat: "docx"}
	a, err := e.svc.Finalize(e.ctx, owner, r, upload, "")
	if err != nil {
		t.Fatal(err)
	}
	return owner, a.Job.Job.ID, a.Job
}

func TestDocxPdfAcceptanceCreatesOnePdfResult(t *testing.T) {
	e := newEnv(t, defaultLimits())
	_, _, job := newDocxPdfJob(t, e, "Vertrag 2026.docx")
	if len(job.Results) != 1 || job.Results[0].DownloadName != "Vertrag 2026.pdf" || job.Results[0].MIME != "application/pdf" || job.Results[0].Level != nil {
		t.Fatalf("Ergebnis: %+v", job.Results)
	}
	if job.Job.InputFormat != "docx" {
		t.Fatalf("Eingabeformat: %q", job.Job.InputFormat)
	}
	_, _, fallback := newDocxPdfJob(t, e, "")
	if len(fallback.Results) != 1 || fallback.Results[0].DownloadName != "dokument.pdf" {
		t.Fatalf("Fallback: %+v", fallback.Results)
	}
}

func TestDocxPdfWorkerPublishesWithinDocxBudget(t *testing.T) {
	e := newEnv(t, defaultLimits())
	owner, id, _ := newDocxPdfJob(t, e, "Vertrag.docx")
	rt := jobs.NewRuntime(e.pool, jobs.RuntimeConfig{ImageMaxOutputBytes: 10, DocxMaxOutputBytes: 5_000_000})
	task, _, err := rt.ClaimNext(e.ctx)
	if err != nil || task == nil {
		t.Fatal(err)
	}
	if task.OutputBudget != 5_000_000 || task.Tool != "docx-pdf" || len(task.Results) != 1 {
		t.Fatalf("%+v", task)
	}
	output := []byte("%PDF-1.7\n%%EOF\n")
	processor := processorFunc(func(ctx context.Context, task jobs.Task, emit func(jobs.Event) error) (jobs.Outcome, error) {
		if err := os.WriteFile(task.Results[0].Path, output, 0o600); err != nil {
			return jobs.Outcome{}, err
		}
		return jobs.Outcome{}, emit(jobs.Event{Kind: jobs.EventResult, ResultID: task.Results[0].ID, Details: json.RawMessage(`{"pageCount":3}`)})
	})
	jobs.NewWorker(rt, e.st, processor, jobs.WorkerConfig{}).Process(e.ctx, task)
	j, err := store.LoadJob(e.ctx, e.pool, id, owner)
	if err != nil {
		t.Fatal(err)
	}
	if j.Job.State != "succeeded" || j.Job.InputWidth != nil || j.Job.InputHeight != nil || *j.Results[0].Size != int64(len(output)) ||
		string(j.Results[0].Details) != `{"pageCount": 3}` {
		t.Fatalf("%+v %+v details=%s", j.Job, j.Results, j.Results[0].Details)
	}
}

func TestDocxPdfWorkerUsesDocxTimeout(t *testing.T) {
	e := newEnv(t, defaultLimits())
	owner, id, _ := newDocxPdfJob(t, e, "Vertrag.docx")
	rt := jobs.NewRuntime(e.pool, jobs.RuntimeConfig{ImageTimeout: time.Hour, DocxTimeout: 20 * time.Millisecond})
	task, _, err := rt.ClaimNext(e.ctx)
	if err != nil || task == nil {
		t.Fatal(err)
	}
	processor := processorFunc(func(ctx context.Context, task jobs.Task, emit func(jobs.Event) error) (jobs.Outcome, error) {
		<-ctx.Done()
		return jobs.Outcome{}, ctx.Err()
	})
	jobs.NewWorker(rt, e.st, processor, jobs.WorkerConfig{}).Process(e.ctx, task)
	j, err := store.LoadJob(e.ctx, e.pool, id, owner)
	if err != nil {
		t.Fatal(err)
	}
	if j.Job.State != "failed" || j.Job.ErrorCode == nil || *j.Job.ErrorCode != "timeout" {
		t.Fatalf("%+v", j.Job)
	}
}
