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

func newVideoJob(t *testing.T, e env, output string) ([16]byte, [16]byte) {
	t.Helper()
	owner := e.session(t)
	r, err := e.svc.Admit(e.ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	data := append([]byte{0, 0, 0, 0x14}, []byte("ftypqt  \x00\x00\x02\x00qt  ")...)
	e.spool(t, r, data)
	upload := jobs.Upload{Tool: "video-convert", Options: json.RawMessage(`{"format":"` + output + `","quality":0.8,"tool":"video-convert"}`),
		OriginalName: "Urlaub.mov", Size: int64(len(data)), SHA256: sha256.Sum256(data), InputFormat: "mov", OutputFormat: output}
	acc, err := e.svc.Finalize(e.ctx, owner, r, upload, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(acc.Job.Results) != 1 || acc.Job.Results[0].DownloadName != "Urlaub."+output {
		t.Fatalf("Ergebnisse = %+v", acc.Job.Results)
	}
	return owner, acc.Job.Job.ID
}

func TestRuntimeDefaultsForVideo(t *testing.T) {
	d := jobs.DefaultRuntimeConfig()
	if d.VideoMaxOutputBytes != 1_073_741_824 || d.VideoTimeout != 600*time.Second {
		t.Fatalf("Standard = %+v", d)
	}
}

func TestWorkerVideoReservesVideoOutputBudget(t *testing.T) {
	e := newEnv(t, defaultLimits())
	owner, id := newVideoJob(t, e, "mp4")
	rt := jobs.NewRuntime(e.pool, jobs.RuntimeConfig{ImageMaxOutputBytes: 100, VideoMaxOutputBytes: 5000})
	task, _, err := rt.ClaimNext(e.ctx)
	if err != nil || task == nil || task.Tool != "video-convert" || task.OutputBudget != 5000 {
		t.Fatalf("Claim = %+v, %v", task, err)
	}
	output := make([]byte, 2000)
	processor := processorFunc(func(ctx context.Context, task jobs.Task, emit func(jobs.Event) error) (jobs.Outcome, error) {
		if err := os.WriteFile(task.Results[0].Path, output, 0600); err != nil {
			return jobs.Outcome{}, err
		}
		details := json.RawMessage(`{"format":"mp4","durationSeconds":2,"remuxed":true}`)
		return jobs.Outcome{}, emit(jobs.Event{Kind: jobs.EventResult, ResultID: task.Results[0].ID, Details: details})
	})
	jobs.NewWorker(rt, e.st, processor, jobs.WorkerConfig{}).Process(e.ctx, task)
	loaded, err := store.LoadJob(e.ctx, e.pool, id, owner)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Job.State != "succeeded" || *loaded.Results[0].Size != int64(len(output)) ||
		loaded.Job.InputWidth != nil || loaded.Job.InputHeight != nil {
		t.Fatalf("job=%+v results=%+v", loaded.Job, loaded.Results)
	}
}

func TestWorkerVideoUsesVideoTimeout(t *testing.T) {
	e := newEnv(t, defaultLimits())
	owner, id := newVideoJob(t, e, "mp3")
	rt := jobs.NewRuntime(e.pool, jobs.RuntimeConfig{ImageTimeout: time.Hour, VideoTimeout: 20 * time.Millisecond})
	task, _, err := rt.ClaimNext(e.ctx)
	if err != nil || task == nil {
		t.Fatal(err)
	}
	processor := processorFunc(func(ctx context.Context, task jobs.Task, emit func(jobs.Event) error) (jobs.Outcome, error) {
		<-ctx.Done()
		return jobs.Outcome{}, ctx.Err()
	})
	jobs.NewWorker(rt, e.st, processor, jobs.WorkerConfig{}).Process(e.ctx, task)
	loaded, err := store.LoadJob(e.ctx, e.pool, id, owner)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Job.State != "failed" || loaded.Job.ErrorCode == nil || *loaded.Job.ErrorCode != "timeout" {
		t.Fatalf("job=%+v", loaded.Job)
	}
}
