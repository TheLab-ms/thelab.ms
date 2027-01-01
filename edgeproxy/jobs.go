package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	jobStatusPrinting    = "printing"
	jobStatusCompleted   = "completed"
	jobStatusFailed      = "failed"
	jobStatusStopped     = "stopped"
	jobStatusInterrupted = "interrupted"

	preheatUntracked = "untracked"
	preheatPending   = "pending"
	preheatHeating   = "heating"
	preheatComplete  = "complete"
	preheatTimedOut  = "timed_out"
	preheatStopped   = "stopped"

	warmupGap       = 5.0 // °C below target before a bed is considered warming
	warmupReached   = 2.0 // °C from target that counts as reaching it
	preheatTimeout  = 5 * time.Minute
	jobReapEvery    = 15 * time.Second
	stopRetry       = 2 * time.Second
	stopRetryMax    = time.Minute
	stopReason      = "bed preheat limit"
	maxCancelReason = 500
)

type printJob struct {
	ID                 int64      `json:"id"`
	PrinterName        string     `json:"printer"`
	FileName           string     `json:"file"`
	Status             string     `json:"status"`
	Preheat            string     `json:"preheat"`
	StartedAt          time.Time  `json:"started_at"`
	EndedAt            *time.Time `json:"ended_at"`
	StopReason         string     `json:"stop_reason"`
	CancelledByID      string     `json:"cancelled_by_id"`
	CancelledByDiscord string     `json:"cancelled_by_discord"`
}

// printJobTracker owns the persisted job state and the single initial-warm-up
// slot. Decisions are serialized here and committed before any stop is sent.
type printJobTracker struct {
	db   *sql.DB
	stop func(string) error
	now  func() time.Time

	mu        sync.Mutex
	seen      map[string]bool // printers whose idle state has been observed
	closed    chan struct{}
	closeOnce sync.Once
	wg        sync.WaitGroup
}

func newPrintJobTracker(db *sql.DB, stop func(string) error) *printJobTracker {
	return &printJobTracker{db: db, stop: stop, now: time.Now, seen: make(map[string]bool), closed: make(chan struct{})}
}

// resetOpenPreheat drops control of jobs that were already active when this
// process started. They remain in the job history but are never stopped.
func (t *printJobTracker) resetOpenPreheat() {
	if _, err := t.db.Exec(`UPDATE print_jobs SET preheat_status = ?, preheat_started_at = NULL
		WHERE ended_at IS NULL AND preheat_status IN (?, ?)`, preheatUntracked, preheatPending, preheatHeating); err != nil {
		log.Printf("print jobs: reset open preheat state: %v", err)
	}
}

func (t *printJobTracker) start() {
	t.wg.Add(1)
	go func() {
		defer t.wg.Done()
		t.expire()
		ticker := time.NewTicker(jobReapEvery)
		defer ticker.Stop()
		for {
			select {
			case <-t.closed:
				return
			case <-ticker.C:
				t.expire()
			}
		}
	}()
}

func (t *printJobTracker) close() {
	t.closeOnce.Do(func() { close(t.closed) })
	t.wg.Wait()
}

func activeGcodeState(state string) bool {
	switch strings.ToUpper(strings.TrimSpace(state)) {
	case "PREPARE", "RUNNING", "PAUSE":
		return true
	default:
		return false
	}
}

func warming(status printerStatus) bool {
	return status.BedTarget > 0 && status.BedTarget-status.BedTemper > warmupGap
}

func reachedTarget(status printerStatus) bool {
	return status.BedTarget > 0 && status.BedTemper >= status.BedTarget-warmupReached
}

func expireHeating(tx *sql.Tx, now time.Time) (int64, error) {
	result, err := tx.Exec(`UPDATE print_jobs SET preheat_status = ?
		WHERE ended_at IS NULL AND preheat_status = ? AND preheat_started_at <= ?`,
		preheatTimedOut, preheatHeating, now.Add(-preheatTimeout).UnixNano())
	if err != nil {
		return 0, err
	}
	return result.RowsAffected()
}

func (t *printJobTracker) expire() {
	t.mu.Lock()
	defer t.mu.Unlock()
	tx, err := t.db.Begin()
	if err != nil {
		log.Printf("print jobs: begin timeout check: %v", err)
		return
	}
	defer tx.Rollback()
	changed, err := expireHeating(tx, t.now())
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		log.Printf("print jobs: timeout check: %v", err)
	} else if changed > 0 {
		log.Printf("print jobs: released %d preheat slot(s) after %s", changed, preheatTimeout)
	}
}

func (t *printJobTracker) observe(serial, name string, status printerStatus) {
	t.mu.Lock()
	now := t.now()
	tx, err := t.db.Begin()
	if err != nil {
		t.mu.Unlock()
		log.Printf("print jobs: begin report: %v", err)
		return
	}
	var stopSerial string
	var stopJob int64
	err = t.observeTxFull(tx, serial, name, status, now, &stopSerial, &stopJob)
	if err == nil {
		err = tx.Commit()
	}
	_ = tx.Rollback()
	t.mu.Unlock()
	if err != nil {
		log.Printf("print jobs: report for serial=%q: %v", serial, err)
		return
	}
	if stopSerial != "" {
		go t.sendStopJob(stopSerial, stopJob)
	}
}

type trackedJob struct {
	id             int64
	file           string
	preheat        string
	preheatStarted sql.NullInt64
	stopReason     string
}

func (t *printJobTracker) observeTx(tx *sql.Tx, serial, name string, status printerStatus, now time.Time, stopSerial *string) error {
	var stopJob int64
	return t.observeTxFull(tx, serial, name, status, now, stopSerial, &stopJob)
}

func (t *printJobTracker) observeTxFull(tx *sql.Tx, serial, name string, status printerStatus, now time.Time, stopSerial *string, stopJob *int64) error {
	if _, err := expireHeating(tx, now); err != nil {
		return err
	}
	var job trackedJob
	err := tx.QueryRow(`SELECT id, file_name, preheat_status, preheat_started_at, stop_reason
		FROM print_jobs WHERE printer_serial = ? AND ended_at IS NULL`, serial).
		Scan(&job.id, &job.file, &job.preheat, &job.preheatStarted, &job.stopReason)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	open := err == nil
	active := activeGcodeState(status.State)
	state := strings.ToUpper(strings.TrimSpace(status.State))
	if !open {
		if !active {
			t.seen[serial] = true
			return nil
		}
		preheat := preheatUntracked
		if t.seen[serial] {
			preheat = preheatPending
		}
		result, err := tx.Exec(`INSERT INTO print_jobs
			(printer_serial, printer_name, file_name, started_at, status, preheat_status)
			VALUES (?, ?, ?, ?, ?, ?)`, serial, name, status.File, now.UnixNano(), jobStatusPrinting, preheat)
		if err != nil {
			return err
		}
		job.id, _ = result.LastInsertId()
		job.file, job.preheat = status.File, preheat
		t.seen[serial] = true
		if preheat == preheatUntracked {
			return nil
		}
		return t.trackPreheatFull(tx, &job, serial, status, now, stopSerial, stopJob)
	}

	if !active {
		result := jobStatusInterrupted
		if state == "FINISH" {
			result = jobStatusCompleted
		} else if state == "FAILED" {
			result = jobStatusFailed
		} else if job.stopReason != "" {
			result = jobStatusStopped
		}
		preheat := job.preheat
		if preheat == preheatHeating {
			preheat = preheatStopped
		}
		if _, err := tx.Exec(`UPDATE print_jobs SET status = ?, ended_at = ?, preheat_status = ? WHERE id = ?`,
			result, now.UnixNano(), preheat, job.id); err != nil {
			return err
		}
		t.seen[serial] = true
		return nil
	}

	if job.file != "" && status.File != "" && job.file != status.File {
		// A new job began while we could not observe the transition.
		result := jobStatusInterrupted
		if job.stopReason != "" {
			result = jobStatusStopped
		}
		preheat := job.preheat
		if preheat == preheatHeating {
			preheat = preheatStopped
		}
		if _, err := tx.Exec(`UPDATE print_jobs SET status = ?, ended_at = ?, preheat_status = ? WHERE id = ?`,
			result, now.UnixNano(), preheat, job.id); err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO print_jobs
			(printer_serial, printer_name, file_name, started_at, status, preheat_status)
			VALUES (?, ?, ?, ?, ?, ?)`, serial, name, status.File, now.UnixNano(), jobStatusPrinting, preheatUntracked)
		if err != nil {
			return err
		}
		t.seen[serial] = true
		return nil
	}
	if job.file == "" && status.File != "" {
		if _, err := tx.Exec(`UPDATE print_jobs SET file_name = ? WHERE id = ?`, status.File, job.id); err != nil {
			return err
		}
		job.file = status.File
	}
	if job.preheat == preheatUntracked {
		return nil
	}
	return t.trackPreheatFull(tx, &job, serial, status, now, stopSerial, stopJob)
}

func (t *printJobTracker) trackPreheat(tx *sql.Tx, job *trackedJob, serial string, status printerStatus, now time.Time, stopSerial *string) error {
	var stopJob int64
	return t.trackPreheatFull(tx, job, serial, status, now, stopSerial, &stopJob)
}

func (t *printJobTracker) trackPreheatFull(tx *sql.Tx, job *trackedJob, serial string, status printerStatus, now time.Time, stopSerial *string, stopJob *int64) error {
	if job.preheat == preheatComplete || job.preheat == preheatTimedOut || job.preheat == preheatStopped {
		return nil
	}
	if reachedTarget(status) {
		if _, err := tx.Exec(`UPDATE print_jobs SET preheat_status = ? WHERE id = ?`, preheatComplete, job.id); err != nil {
			return err
		}
		job.preheat = preheatComplete
		return nil
	}
	// Only a job whose start we observed, and which is now physically warming
	// while preparing or running, can claim the slot or be stopped.
	if job.preheat == preheatHeating || !warming(status) ||
		!(strings.EqualFold(status.State, "PREPARE") || strings.EqualFold(status.State, "RUNNING")) {
		return nil
	}
	var holder int64
	err := tx.QueryRow(`SELECT id FROM print_jobs WHERE ended_at IS NULL AND preheat_status = ? AND id != ? LIMIT 1`,
		preheatHeating, job.id).Scan(&holder)
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := tx.Exec(`UPDATE print_jobs SET preheat_status = ?, preheat_started_at = ? WHERE id = ?`,
			preheatHeating, now.UnixNano(), job.id); err != nil {
			return err
		}
		job.preheat = preheatHeating
		log.Printf("print jobs: serial=%q job=%d holding preheat slot", serial, job.id)
		return nil
	}
	if err != nil {
		return err
	}
	if job.stopReason != "" {
		return nil
	}
	if _, err := tx.Exec(`UPDATE print_jobs SET stop_reason = ? WHERE id = ?`, stopReason, job.id); err != nil {
		return err
	}
	job.stopReason = stopReason
	*stopSerial = serial
	*stopJob = job.id
	log.Printf("print jobs: stopping serial=%q job=%d reason=%q", serial, job.id, stopReason)
	return nil
}

func (t *printJobTracker) sendStop(serial string) {
	if t.db != nil {
		var jobID int64
		if err := t.db.QueryRow(`SELECT id FROM print_jobs WHERE printer_serial = ? AND ended_at IS NULL AND stop_reason != '' ORDER BY id DESC LIMIT 1`, serial).Scan(&jobID); err == nil {
			t.sendStopJob(serial, jobID)
			return
		}
	}
	if err := t.stop(serial); err != nil {
		log.Printf("print jobs: stop serial=%q failed: %v", serial, err)
	} else {
		log.Printf("print jobs: stop serial=%q published", serial)
	}
}

func (t *printJobTracker) sendStopJob(serial string, jobID int64) {
	backoff := stopRetry
	for {
		// Never send a delayed stop after this job has ended (a new job may
		// already be using the printer).
		var active int
		err := t.db.QueryRow(`SELECT count(*) FROM print_jobs WHERE id = ? AND printer_serial = ? AND ended_at IS NULL AND stop_reason != ''`,
			jobID, serial).Scan(&active)
		if err != nil {
			log.Printf("print jobs: stop serial=%q job=%d check failed: %v", serial, jobID, err)
			return
		}
		if active == 0 {
			return
		}
		if err := t.stop(serial); err != nil {
			log.Printf("print jobs: stop serial=%q failed; retrying in %s: %v", serial, backoff, err)
			timer := time.NewTimer(backoff)
			<-timer.C
			backoff = nextBackoff(backoff, stopRetryMax)
			continue
		}
		log.Printf("print jobs: stop serial=%q published", serial)
		return
	}
}

var (
	errJobNotFound = errors.New("print job not found")
	errJobEnded    = errors.New("print job already ended")
	errJobStopping = errors.New("print job already stopping")
)

func (t *printJobTracker) cancel(jobID int64, reason, memberID, discord string) error {
	t.mu.Lock()
	tx, err := t.db.Begin()
	if err != nil {
		t.mu.Unlock()
		return err
	}
	defer tx.Rollback()
	var serial string
	var ended sql.NullInt64
	var stopReason string
	err = tx.QueryRow(`SELECT printer_serial, ended_at, stop_reason FROM print_jobs WHERE id = ?`, jobID).
		Scan(&serial, &ended, &stopReason)
	if errors.Is(err, sql.ErrNoRows) {
		t.mu.Unlock()
		return errJobNotFound
	}
	if err != nil {
		t.mu.Unlock()
		return err
	}
	if ended.Valid {
		t.mu.Unlock()
		return errJobEnded
	}
	if stopReason != "" {
		t.mu.Unlock()
		return errJobStopping
	}
	result, err := tx.Exec(`UPDATE print_jobs SET stop_reason = ?, cancelled_by_id = ?, cancelled_by_discord = ?
		WHERE id = ? AND ended_at IS NULL AND stop_reason = ''`, reason, memberID, discord, jobID)
	if err == nil {
		var changed int64
		changed, err = result.RowsAffected()
		if err == nil && changed != 1 {
			err = errJobStopping
		}
	}
	if err == nil {
		err = tx.Commit()
	}
	_ = tx.Rollback()
	t.mu.Unlock()
	if err != nil {
		return err
	}
	log.Printf("print jobs: cancelling serial=%q job=%d member=%q discord=%q reason=%q", serial, jobID, memberID, discord, reason)
	go t.sendStopJob(serial, jobID)
	return nil
}

// reconcile closes records for printers that are no longer configured.
func (t *printJobTracker) reconcile(configs []printerConfig) {
	keep := make(map[string]bool, len(configs))
	for _, config := range configs {
		keep[config.SerialNumber] = true
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for serial := range t.seen {
		if !keep[serial] {
			delete(t.seen, serial)
		}
	}
	tx, err := t.db.Begin()
	if err != nil {
		log.Printf("print jobs: begin reconcile: %v", err)
		return
	}
	defer tx.Rollback()
	rows, err := tx.Query(`SELECT DISTINCT printer_serial FROM print_jobs WHERE ended_at IS NULL`)
	if err != nil {
		log.Printf("print jobs: reconcile: %v", err)
		return
	}
	var removed []string
	for rows.Next() {
		var serial string
		if err := rows.Scan(&serial); err != nil {
			log.Printf("print jobs: reconcile: %v", err)
			return
		}
		if !keep[serial] {
			removed = append(removed, serial)
		}
	}
	if err := rows.Close(); err != nil {
		log.Printf("print jobs: reconcile: %v", err)
		return
	}
	now := t.now().UnixNano()
	for _, serial := range removed {
		if _, err := tx.Exec(`UPDATE print_jobs SET status = CASE WHEN stop_reason != '' THEN ? ELSE ? END,
			ended_at = ?, preheat_status = CASE WHEN preheat_status = ? THEN ? ELSE preheat_status END
			WHERE printer_serial = ? AND ended_at IS NULL`,
			jobStatusStopped, jobStatusInterrupted, now, preheatHeating, preheatStopped, serial); err != nil {
			log.Printf("print jobs: reconcile: %v", err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		log.Printf("print jobs: reconcile: %v", err)
	}
}

func (t *printJobTracker) recent(limit int) ([]printJob, error) {
	rows, err := t.db.Query(`SELECT id, printer_name, file_name, status, preheat_status,
		started_at, ended_at, stop_reason, cancelled_by_id, cancelled_by_discord
		FROM print_jobs ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	jobs := []printJob{}
	for rows.Next() {
		var job printJob
		var started int64
		var ended sql.NullInt64
		if err := rows.Scan(&job.ID, &job.PrinterName, &job.FileName, &job.Status, &job.Preheat,
			&started, &ended, &job.StopReason, &job.CancelledByID, &job.CancelledByDiscord); err != nil {
			return nil, err
		}
		job.StartedAt = time.Unix(0, started).UTC()
		if ended.Valid {
			end := time.Unix(0, ended.Int64).UTC()
			job.EndedAt = &end
		}
		jobs = append(jobs, job)
	}
	return jobs, rows.Err()
}

func (e *edge) printJobs(w http.ResponseWriter, r *http.Request) {
	jobs, err := e.tracker.recent(50)
	if err != nil {
		storageError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(jobs)
}

type cancelPrintJobRequest struct {
	Reason string `json:"reason"`
}

func validMemberClaim(value string, max int) bool {
	return value != "" && utf8.RuneCountInString(value) <= max && !strings.ContainsAny(value, "\x00\r\n")
}

func (e *edge) cancelPrintJob(w http.ResponseWriter, r *http.Request) {
	claims, ok := requestClaims(r)
	memberID := strings.TrimSpace(claims.Sub)
	discord := strings.TrimSpace(claims.DiscordUsername)
	if !ok || !validMemberClaim(memberID, 128) || !validMemberClaim(discord, 128) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	jobID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || jobID <= 0 {
		http.Error(w, "invalid print job id", http.StatusBadRequest)
		return
	}
	var body cancelPrintJobRequest
	if !readJSON(w, r, &body, 4096) {
		return
	}
	reason := strings.TrimSpace(body.Reason)
	if reason == "" || utf8.RuneCountInString(reason) > maxCancelReason || strings.ContainsRune(reason, 0) {
		http.Error(w, "reason is required (maximum 500 characters)", http.StatusBadRequest)
		return
	}
	switch err := e.tracker.cancel(jobID, reason, memberID, discord); {
	case err == nil:
		w.WriteHeader(http.StatusAccepted)
	case errors.Is(err, errJobNotFound):
		http.Error(w, errJobNotFound.Error(), http.StatusNotFound)
	case errors.Is(err, errJobEnded), errors.Is(err, errJobStopping):
		http.Error(w, err.Error(), http.StatusConflict)
	default:
		storageError(w, err)
	}
}
