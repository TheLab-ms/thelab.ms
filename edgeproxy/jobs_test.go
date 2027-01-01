package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newJobTestEdge(t *testing.T, start time.Time) (*edge, chan string) {
	t.Helper()
	e := testEdge(t)
	e.tracker.close() // Run the deadline check explicitly in these tests.
	e.tracker.now = func() time.Time { return start }
	stopped := make(chan string, 8)
	e.tracker.stop = func(serial string) error {
		stopped <- serial
		return nil
	}
	return e, stopped
}

func jobSnapshot(serial, state string, bed, target float64, file string) printerStatus {
	return printerStatus{State: state, BedTemper: bed, BedTarget: target, File: file}
}

func waitStoppedJob(t *testing.T, stopped chan string) string {
	t.Helper()
	select {
	case serial := <-stopped:
		return serial
	case <-time.After(time.Second):
		t.Fatal("stop command was not issued")
		return ""
	}
}

func TestPreheatStopsOnlyOneExtraJobOnce(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, stopped := newJobTestEdge(t, now)
	e.tracker.observe("a", "A", jobSnapshot("a", "IDLE", 25, 0, ""))
	e.tracker.observe("b", "B", jobSnapshot("b", "IDLE", 25, 0, ""))
	e.tracker.observe("c", "C", jobSnapshot("c", "IDLE", 25, 0, ""))

	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "a.gcode"))
	e.tracker.observe("b", "B", jobSnapshot("b", "RUNNING", 25, 60, "b.gcode"))
	if got := waitStoppedJob(t, stopped); got != "b" {
		t.Fatalf("first stopped job = %q, want b", got)
	}
	// Repeated reports from the same job must not issue another stop.
	e.tracker.observe("b", "B", jobSnapshot("b", "RUNNING", 30, 60, "b.gcode"))
	select {
	case got := <-stopped:
		t.Fatalf("duplicate stop for %q", got)
	case <-time.After(50 * time.Millisecond):
	}

	e.tracker.observe("c", "C", jobSnapshot("c", "RUNNING", 25, 60, "c.gcode"))
	if got := waitStoppedJob(t, stopped); got != "c" {
		t.Fatalf("second stopped job = %q, want c", got)
	}
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 59, 60, "a.gcode"))
	// After A completes, a new job may claim the slot.
	e.tracker.observe("d", "D", jobSnapshot("d", "IDLE", 25, 0, ""))
	e.tracker.observe("d", "D", jobSnapshot("d", "RUNNING", 25, 60, "d.gcode"))
	// A later target change on the completed holder must not request the slot.
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 55, 80, "a.gcode"))
	select {
	case got := <-stopped:
		t.Fatalf("later reheating stopped %q", got)
	case <-time.After(50 * time.Millisecond):
	}

	jobs, err := e.tracker.recent(10)
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 4 {
		t.Fatalf("jobs = %d, want 3", len(jobs))
	}
	byName := map[string]printJob{}
	for _, job := range jobs {
		byName[job.PrinterName] = job
	}
	if byName["A"].Preheat != preheatComplete {
		t.Fatalf("A preheat = %q", byName["A"].Preheat)
	}
	if byName["B"].StopReason != stopReason || byName["B"].Status != jobStatusPrinting {
		t.Fatalf("B job = %+v", byName["B"])
	}
	if byName["D"].Preheat != preheatHeating {
		t.Fatalf("D preheat = %q", byName["D"].Preheat)
	}
}

func TestStopFailureIsRetried(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, _ := newJobTestEdge(t, now)
	var attempts atomic.Int32
	firstAttempt := make(chan struct{}, 1)
	stopped := make(chan string, 1)
	e.tracker.stop = func(serial string) error {
		if attempts.Add(1) == 1 {
			firstAttempt <- struct{}{}
			return errors.New("printer offline")
		}
		stopped <- serial
		return nil
	}
	e.tracker.observe("a", "A", jobSnapshot("a", "IDLE", 25, 0, ""))
	e.tracker.observe("b", "B", jobSnapshot("b", "IDLE", 25, 0, ""))
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "a.gcode"))
	e.tracker.observe("b", "B", jobSnapshot("b", "RUNNING", 25, 60, "b.gcode"))
	select {
	case <-firstAttempt:
	case <-time.After(time.Second):
		t.Fatal("initial stop attempt was not issued")
	}
	select {
	case got := <-stopped:
		if got != "b" {
			t.Fatalf("retried stop = %q, want b", got)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("failed stop was not retried")
	}
	if got := attempts.Load(); got < 2 {
		t.Fatalf("stop attempts = %d, want at least 2", got)
	}
}

func TestPreheatTimeoutReleasesSlotAndPersists(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, stopped := newJobTestEdge(t, now)
	for _, serial := range []string{"a", "b", "c", "d"} {
		e.tracker.observe(serial, strings.ToUpper(serial), jobSnapshot(serial, "IDLE", 25, 0, ""))
	}
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "a.gcode"))
	e.tracker.observe("b", "B", jobSnapshot("b", "RUNNING", 25, 60, "b.gcode"))
	waitStoppedJob(t, stopped)

	e.tracker.now = func() time.Time { return now.Add(4*time.Minute + 59*time.Second) }
	e.tracker.expire()
	e.tracker.observe("c", "C", jobSnapshot("c", "RUNNING", 25, 60, "c.gcode"))
	if got := waitStoppedJob(t, stopped); got != "c" {
		t.Fatalf("before timeout stopped %q, want c", got)
	}

	e.tracker.now = func() time.Time { return now.Add(5 * time.Minute) }
	// Reopening the tracker models a restart: the deadline itself is persisted.
	restarted := newPrintJobTracker(e.db, e.tracker.stop)
	restarted.now = func() time.Time { return now.Add(5 * time.Minute) }
	restarted.expire()
	restarted.seen["d"] = true
	restarted.observe("d", "D", jobSnapshot("d", "RUNNING", 25, 60, "d.gcode"))

	jobs, err := restarted.recent(10)
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]printJob{}
	for _, job := range jobs {
		byName[job.PrinterName] = job
	}
	if byName["A"].Preheat != preheatTimedOut || byName["D"].Preheat != preheatHeating {
		t.Fatalf("preheat states: A=%q D=%q", byName["A"].Preheat, byName["D"].Preheat)
	}
}

func TestJobsAreIgnoredUntilAStartIsObserved(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, stopped := newJobTestEdge(t, now)
	// Existing job when the process starts: no idle transition was observed.
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "a.gcode"))
	e.tracker.observe("b", "B", jobSnapshot("b", "RUNNING", 25, 60, "b.gcode"))
	select {
	case got := <-stopped:
		t.Fatalf("untracked job was stopped: %q", got)
	case <-time.After(50 * time.Millisecond):
	}
	jobs, _ := e.tracker.recent(10)
	for _, job := range jobs {
		if job.Preheat != preheatUntracked {
			t.Fatalf("existing job = %+v", job)
		}
	}

	e.tracker.observe("a", "A", jobSnapshot("a", "FINISH", 30, 0, "a.gcode"))
	e.tracker.observe("a", "A", jobSnapshot("a", "PREPARE", 25, 60, "next.gcode"))
	e.tracker.observe("b", "B", jobSnapshot("b", "RUNNING", 25, 60, "b.gcode"))
	select {
	case got := <-stopped:
		t.Fatalf("untracked job was stopped after a different printer started: %q", got)
	default:
	}
	e.tracker.observe("c", "C", jobSnapshot("c", "IDLE", 25, 0, ""))
	e.tracker.observe("c", "C", jobSnapshot("c", "RUNNING", 25, 60, "c.gcode"))
	if got := waitStoppedJob(t, stopped); got != "c" {
		t.Fatalf("new second job = %q, want c", got)
	}
}

func TestJobEndAndFileChangeCloseRecords(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, _ := newJobTestEdge(t, now)
	e.tracker.observe("a", "A", jobSnapshot("a", "IDLE", 25, 0, ""))
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "one.gcode"))
	e.tracker.now = func() time.Time { return now.Add(time.Minute) }
	e.tracker.observe("a", "A", jobSnapshot("a", "FINISH", 30, 0, "one.gcode"))
	e.tracker.observe("a", "A", jobSnapshot("a", "IDLE", 25, 0, "one.gcode"))
	e.tracker.now = func() time.Time { return now.Add(2 * time.Minute) }
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "two.gcode"))
	// A new filename while still active means a new job started while we were away.
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "three.gcode"))
	jobs, _ := e.tracker.recent(10)
	if len(jobs) != 3 || jobs[2].Status != jobStatusCompleted || jobs[0].Preheat != preheatUntracked || jobs[1].Status != jobStatusInterrupted {
		t.Fatalf("jobs = %+v", jobs)
	}
	if jobs[2].EndedAt == nil || !jobs[2].EndedAt.Equal(now.Add(time.Minute)) {
		t.Fatalf("completed job end time = %v", jobs[2].EndedAt)
	}
}

func TestPrintJobsAPIAuthorizationAndOrder(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, _ := newJobTestEdge(t, now)
	e.tracker.seen["a"] = true
	e.tracker.observe("a", "Alpha", jobSnapshot("a", "RUNNING", 25, 60, "one.gcode"))
	e.tracker.now = func() time.Time { return now.Add(time.Minute) }
	e.tracker.observe("a", "Alpha", jobSnapshot("a", "FINISH", 25, 0, "one.gcode"))
	e.tracker.observe("a", "Alpha", jobSnapshot("a", "RUNNING", 25, 60, "two.gcode"))

	_, tunnel := e.routes()
	w := request(tunnel, "GET", "/api/print-jobs", "", "Authorization", "Bearer "+workerTestToken(printerClaims()))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	var jobs []printJob
	if err := json.Unmarshal(w.Body.Bytes(), &jobs); err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 2 || jobs[0].FileName != "two.gcode" || jobs[1].Status != jobStatusCompleted {
		t.Fatalf("jobs = %+v", jobs)
	}
	if w := request(tunnel, "GET", "/api/print-jobs", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized status = %d", w.Code)
	}
}

func TestPrinterReportDrivesJobTracking(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, stopped := newJobTestEdge(t, now)
	mkPrinter := func(serial, name string) *printer {
		p := &printer{config: printerConfig{SerialNumber: serial, Name: name, AccessCode: "secret"}}
		p.observe = e.tracker.observe
		return p
	}
	a, b := mkPrinter("a", "A"), mkPrinter("b", "B")
	for _, p := range []*printer{a, b} {
		p.report([]byte(`{"print":{"gcode_state":"IDLE"}}`))
	}
	a.report([]byte(`{"print":{"gcode_state":"RUNNING","bed_temper":25,"bed_target_temper":60,"gcode_file":"a.gcode"}}`))
	b.report([]byte(`{"print":{"gcode_state":"RUNNING","bed_temper":25,"bed_target_temper":60,"gcode_file":"b.gcode"}}`))
	if got := waitStoppedJob(t, stopped); got != "b" {
		t.Fatalf("stopped serial = %q, want b", got)
	}
	jobs, err := e.tracker.recent(10)
	if err != nil || len(jobs) != 2 || jobs[0].PrinterName != "B" || jobs[0].StopReason != stopReason {
		t.Fatalf("jobs = %+v, err = %v", jobs, err)
	}
}

func TestCancelPrintJobStopsAndRecordsActor(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, stopped := newJobTestEdge(t, now)
	e.tracker.seen["a"] = true
	e.tracker.observe("a", "Alpha", jobSnapshot("a", "RUNNING", 25, 60, "part.gcode"))
	jobs, err := e.tracker.recent(1)
	if err != nil || len(jobs) != 1 {
		t.Fatalf("jobs = %+v, err = %v", jobs, err)
	}
	job := jobs[0]
	_, tunnel := e.routes()
	token := workerTestToken(printerClaims())
	cancel := func(reason string) *httptest.ResponseRecorder {
		return request(tunnel, "POST", "/api/print-jobs/"+strconv.FormatInt(job.ID, 10)+"/cancel",
			`{"reason":`+reason+`}`, "Authorization", "Bearer "+token, "Content-Type", "application/json")
	}

	if w := cancel(`"  nozzle clogged\n"`); w.Code != http.StatusAccepted {
		t.Fatalf("cancel status = %d: %s", w.Code, w.Body.String())
	}
	if got := waitStoppedJob(t, stopped); got != "a" {
		t.Fatalf("stopped serial = %q, want a", got)
	}
	jobs, err = e.tracker.recent(1)
	if err != nil {
		t.Fatal(err)
	}
	if jobs[0].StopReason != "nozzle clogged" || jobs[0].CancelledByID != strings.Repeat("a", 32) ||
		jobs[0].CancelledByDiscord != "maker" || jobs[0].Status != jobStatusPrinting {
		t.Fatalf("cancelled job = %+v", jobs[0])
	}

	if w := cancel(`"again"`); w.Code != http.StatusConflict {
		t.Fatalf("duplicate cancel status = %d", w.Code)
	}
	select {
	case got := <-stopped:
		t.Fatalf("duplicate cancel stopped %q", got)
	case <-time.After(50 * time.Millisecond):
	}

	w := request(tunnel, "GET", "/api/print-jobs", "", "Authorization", "Bearer "+token)
	var exposed []printJob
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &exposed) != nil || len(exposed) != 1 ||
		exposed[0].CancelledByDiscord != "maker" || exposed[0].StopReason != "nozzle clogged" {
		t.Fatalf("print jobs response = %d %s", w.Code, w.Body.String())
	}

	e.tracker.observe("a", "Alpha", jobSnapshot("a", "IDLE", 25, 0, "part.gcode"))
	jobs, err = e.tracker.recent(1)
	if err != nil {
		t.Fatal(err)
	}
	if jobs[0].Status != jobStatusStopped || jobs[0].EndedAt == nil || jobs[0].CancelledByDiscord != "maker" {
		t.Fatalf("finished cancelled job = %+v", jobs[0])
	}
}

func TestCancelPrintJobRejectsInvalidRequests(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, stopped := newJobTestEdge(t, now)
	e.tracker.seen["a"] = true
	e.tracker.observe("a", "Alpha", jobSnapshot("a", "RUNNING", 25, 60, "part.gcode"))
	jobs, err := e.tracker.recent(1)
	if err != nil || len(jobs) != 1 {
		t.Fatalf("jobs = %+v, err = %v", jobs, err)
	}
	job := jobs[0]
	_, tunnel := e.routes()
	path := "/api/print-jobs/" + strconv.FormatInt(job.ID, 10) + "/cancel"
	token := workerTestToken(printerClaims())
	send := func(path, body, token string) *httptest.ResponseRecorder {
		headers := []string{"Content-Type", "application/json"}
		if token != "" {
			headers = append(headers, "Authorization", "Bearer "+token)
		}
		return request(tunnel, "POST", path, body, headers...)
	}

	for _, tc := range []struct {
		name, path, body, token string
		want                    int
	}{
		{"missing discord", path, `{"reason":"ok"}`, func() string {
			claims := printerClaims()
			delete(claims, "discord_username")
			return workerTestToken(claims)
		}(), http.StatusUnauthorized},
		{"missing member", path, `{"reason":"ok"}`, func() string {
			claims := printerClaims()
			claims["sub"] = ""
			return workerTestToken(claims)
		}(), http.StatusUnauthorized},
		{"invalid id", "/api/print-jobs/abc/cancel", `{"reason":"ok"}`, token, http.StatusBadRequest},
		{"zero id", "/api/print-jobs/0/cancel", `{"reason":"ok"}`, token, http.StatusBadRequest},
		{"unknown job", "/api/print-jobs/999/cancel", `{"reason":"ok"}`, token, http.StatusNotFound},
		{"invalid json", path, `{`, token, http.StatusBadRequest},
		{"unknown field", path, `{"reason":"ok","extra":1}`, token, http.StatusBadRequest},
		{"missing reason", path, `{}`, token, http.StatusBadRequest},
		{"blank reason", path, `{"reason":"   "}`, token, http.StatusBadRequest},
		{"overlong reason", path, `{"reason":"` + strings.Repeat("x", 501) + `"}`, token, http.StatusBadRequest},
		{"nul reason", path, `{"reason":"bad\u0000"}`, token, http.StatusBadRequest},
	} {
		if w := send(tc.path, tc.body, tc.token); w.Code != tc.want {
			t.Fatalf("%s: status = %d, want %d: %s", tc.name, w.Code, tc.want, w.Body.String())
		}
	}
	select {
	case got := <-stopped:
		t.Fatalf("invalid cancellation stopped %q", got)
	case <-time.After(50 * time.Millisecond):
	}
	jobs, err = e.tracker.recent(1)
	if err != nil || jobs[0].StopReason != "" || jobs[0].CancelledByID != "" || jobs[0].CancelledByDiscord != "" {
		t.Fatalf("job changed after invalid requests: %+v, err = %v", jobs, err)
	}

	e.tracker.observe("a", "Alpha", jobSnapshot("a", "FINISH", 25, 0, "part.gcode"))
	if w := send(path, `{"reason":"too late"}`, token); w.Code != http.StatusConflict {
		t.Fatalf("ended job cancel status = %d", w.Code)
	}
	select {
	case got := <-stopped:
		t.Fatalf("ended job stopped %q", got)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestJobsActiveAtStartupAndPausedJobsAreNotStopped(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	e, stopped := newJobTestEdge(t, now)
	e.tracker.observe("a", "A", jobSnapshot("a", "IDLE", 25, 0, ""))
	e.tracker.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "a.gcode"))

	restarted := newPrintJobTracker(e.db, e.tracker.stop)
	restarted.now = func() time.Time { return now }
	restarted.resetOpenPreheat()
	restarted.observe("a", "A", jobSnapshot("a", "RUNNING", 25, 60, "a.gcode"))
	restarted.seen["b"], restarted.seen["c"] = true, true
	restarted.observe("b", "B", jobSnapshot("b", "RUNNING", 25, 60, "b.gcode"))
	select {
	case got := <-stopped:
		t.Fatalf("startup job blocked a new job: stopped %q", got)
	default:
	}

	restarted.observe("c", "C", jobSnapshot("c", "PAUSE", 25, 60, "c.gcode"))
	// B holds the slot, so C may only be stopped once it is actually running
	// its warm-up again, not while it is paused.
	select {
	case got := <-stopped:
		t.Fatalf("paused job stopped: %q", got)
	case <-time.After(50 * time.Millisecond):
	}
	restarted.observe("c", "C", jobSnapshot("c", "RUNNING", 25, 60, "c.gcode"))
	if got := waitStoppedJob(t, stopped); got != "c" {
		t.Fatalf("stopped %q, want c", got)
	}
}
