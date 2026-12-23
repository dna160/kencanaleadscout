package main

// The paced sender (PRD §10.4) and the callback client (PRD §10.2).
//
// One message at a time, with a random 8–25 s gap and "typing…" first; hourly
// and daily caps; nothing is sent while disconnected or logged out. Nothing is
// dropped either: a message waits in the outbox until it can go.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"math/rand/v2"
	"net/http"
	"time"
)

// ── Callbacks to LeadScout ───────────────────────────────────────────────────

// EventMedia is an inbound photo, base64-encoded for the JSON callback.
type EventMedia struct {
	Mime    string `json:"mime"`
	DataB64 string `json:"data_b64"`
	Size    int    `json:"size"`
}

type Event struct {
	Type      string `json:"type"` // receipt | inbound | logged_out | temporary_ban | disconnected | connected
	MessageID string `json:"message_id,omitempty"`
	Status    string `json:"status,omitempty"` // server_ack | delivered | read | failed
	Error     string `json:"error,omitempty"`
	FromPN    string `json:"from_pn,omitempty"`
	FromLID   string `json:"from_lid,omitempty"`
	Text      string `json:"text,omitempty"`
	// Media is set on an inbound photo (Text then holds its caption, if any).
	Media *EventMedia `json:"media,omitempty"`
	// MediaError says why a photo could not be forwarded (too large, download failed).
	MediaError string `json:"media_error,omitempty"`
	Code       int    `json:"code,omitempty"`
	ExpiresS   int    `json:"expires_seconds,omitempty"`
	TS         string `json:"ts"`
}

type Notifier interface{ Notify(Event) }

type HTTPNotifier struct {
	URL    string // {LEADSCOUT}/api/notify/wa-events
	Secret string
	Client *http.Client
}

// Notify posts in the background with 3 attempts; a callback never blocks a send.
func (n *HTTPNotifier) Notify(e Event) {
	if n.URL == "" {
		return
	}
	if e.TS == "" {
		e.TS = time.Now().UTC().Format(time.RFC3339)
	}
	go func() {
		body, _ := json.Marshal(e)
		for attempt := 1; attempt <= 3; attempt++ {
			req, _ := http.NewRequest(http.MethodPost, n.URL, bytes.NewReader(body))
			req.Header.Set("content-type", "application/json")
			req.Header.Set("x-gateway-secret", n.Secret)
			res, err := n.Client.Do(req)
			if err == nil {
				res.Body.Close()
				if res.StatusCode < 500 {
					return
				}
			}
			time.Sleep(time.Duration(attempt*attempt) * time.Second)
		}
		log.Printf("callback %s for %s dropped after 3 attempts", e.Type, e.MessageID)
	}()
}

// ── Sender ───────────────────────────────────────────────────────────────────

type SenderConfig struct {
	MinGap, MaxGap time.Duration
	HourlyCap      int
	DailyCap       int
	MaxAttempts    int
	Idle           time.Duration // poll interval when nothing is queued
	// MaxAge: a queued message older than this is failed as "expired" instead
	// of going out late (after a long disconnect or before the number was
	// linked). 0 keeps everything.
	MaxAge time.Duration
}

type Sender struct {
	cfg    SenderConfig
	store  Store
	wa     WA
	notify Notifier
	now    func() time.Time
	sleep  func(context.Context, time.Duration) bool
	wake   chan struct{}
	// cuttable: the last wait may end early when something is enqueued (idle,
	// or held by the hourly cap, which a priority message may pass).
	cuttable bool
}

// PriorityPassesHourlyCap: messages of this priority or higher (internal
// reports, a few a day) are not held by the hourly cap. They still count
// toward both caps, and the daily cap holds everything.
const PriorityPassesHourlyCap = 5

func NewSender(cfg SenderConfig, store Store, wa WA, n Notifier) *Sender {
	return &Sender{
		cfg: cfg, store: store, wa: wa, notify: n,
		now:   time.Now,
		sleep: sleepCtx,
		wake:  make(chan struct{}, 1),
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// Wake nudges the loop after an enqueue so it doesn't wait out the idle poll.
func (s *Sender) Wake() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

var wib = time.FixedZone("WIB", 7*3600)

// capWait is how long to wait before another send is allowed (0 = now), and
// whether only the hourly cap is holding sends back.
func (s *Sender) capWait(ctx context.Context) (time.Duration, bool, error) {
	now := s.now()
	var hourly time.Duration
	if s.cfg.HourlyCap > 0 {
		n, err := s.store.SentSince(ctx, now.Add(-time.Hour))
		if err != nil {
			return 0, false, err
		}
		if n >= s.cfg.HourlyCap {
			hourly = 5 * time.Minute
		}
	}
	if s.cfg.DailyCap > 0 {
		w := now.In(wib)
		dayStart := time.Date(w.Year(), w.Month(), w.Day(), 0, 0, 0, 0, wib)
		n, err := s.store.SentSince(ctx, dayStart)
		if err != nil {
			return 0, false, err
		}
		if n >= s.cfg.DailyCap {
			return dayStart.Add(24 * time.Hour).Sub(now), false, nil
		}
	}
	return hourly, hourly > 0, nil
}

func (s *Sender) gap() time.Duration {
	if s.cfg.MaxGap <= s.cfg.MinGap {
		return s.cfg.MinGap
	}
	return s.cfg.MinGap + time.Duration(rand.Int64N(int64(s.cfg.MaxGap-s.cfg.MinGap)))
}

// Step sends at most one message. It returns how long to wait before the next
// step, and whether a message was attempted.
func (s *Sender) Step(ctx context.Context) (time.Duration, bool) {
	s.cuttable = false
	if !s.wa.Connected() || !s.wa.LoggedIn() {
		return 10 * time.Second, false
	}
	minPriority := 0
	wait, hourlyOnly, err := s.capWait(ctx)
	if err != nil {
		log.Printf("cap check failed: %v", err)
		return 30 * time.Second, false
	}
	if wait > 0 {
		if !hourlyOnly {
			return wait, false
		}
		// The hourly cap holds routine notices; a priority message may still go.
		minPriority = PriorityPassesHourlyCap
	}
	if s.cfg.MaxAge > 0 {
		if n, err := s.store.Expire(ctx, s.now().Add(-s.cfg.MaxAge)); err != nil {
			log.Printf("outbox expiry failed: %v", err)
		} else if n > 0 {
			log.Printf("expired %d queued message(s) older than %s: not sent", n, s.cfg.MaxAge)
		}
	}
	it, err := s.store.Next(ctx, minPriority)
	if err != nil {
		log.Printf("outbox read failed: %v", err)
		return 30 * time.Second, false
	}
	if it == nil {
		// Nothing to send now. An enqueue may end this wait early: a new message
		// when idle, or a priority one while the hourly cap holds the rest.
		s.cuttable = true
		if minPriority > 0 {
			return wait, false
		}
		return s.cfg.Idle, false
	}

	// Typing first, for roughly as long as a person would take (1–4 s).
	_ = s.wa.Typing(ctx, it.ToPN, true)
	typing := time.Duration(min(4000, 1000+len(it.Body)*5)) * time.Millisecond
	if !s.sleep(ctx, typing) {
		_ = s.store.MarkRetry(context.Background(), it.Key, "interrupted")
		return 0, false
	}
	if it.MediaMime == VCardMime {
		err = s.wa.SendContact(ctx, it.ToPN, it.Body, string(it.Media), it.MessageID)
	} else if it.FileName != "" && len(it.Media) > 0 {
		err = s.wa.SendDocument(ctx, it.ToPN, it.Body, it.MediaMime, it.FileName, it.Media, it.MessageID)
	} else if len(it.Media) > 0 {
		err = s.wa.SendImage(ctx, it.ToPN, it.Body, it.MediaMime, it.Media, it.MessageID)
	} else {
		err = s.wa.Send(ctx, it.ToPN, it.Body, it.MessageID)
	}
	_ = s.wa.Typing(ctx, it.ToPN, false)

	// Every attempt is logged (number masked), so a send that WhatsApp refuses is visible.
	kind := "text"
	switch {
	case it.MediaMime == VCardMime:
		kind = "contact"
	case it.FileName != "":
		kind = "document"
	case len(it.Media) > 0:
		kind = "image"
	}
	if err == nil {
		log.Printf("sent %s to %s (key %s, attempt %d)", kind, maskPN(it.ToPN), shortKey(it.Key), it.Attempts)
	} else {
		log.Printf("send %s to %s failed (key %s, attempt %d/%d): %v", kind, maskPN(it.ToPN), shortKey(it.Key), it.Attempts, s.cfg.MaxAttempts, err)
	}
	switch {
	case err == nil:
		_ = s.store.MarkSent(ctx, it.Key, s.now())
		s.notify.Notify(Event{Type: "receipt", MessageID: it.MessageID, Status: "server_ack"})
	case errors.Is(err, ErrNotOnWhatsApp):
		_ = s.store.MarkFailed(ctx, it.Key, "not_on_whatsapp")
		s.notify.Notify(Event{Type: "receipt", MessageID: it.MessageID, Status: "failed", Error: "not_on_whatsapp"})
	case it.Attempts >= s.cfg.MaxAttempts:
		_ = s.store.MarkFailed(ctx, it.Key, err.Error())
		s.notify.Notify(Event{Type: "receipt", MessageID: it.MessageID, Status: "failed", Error: err.Error()})
	default:
		_ = s.store.MarkRetry(ctx, it.Key, err.Error())
	}
	return s.gap(), true
}

// Run loops until ctx is done.
func (s *Sender) Run(ctx context.Context) {
	if err := s.store.Recover(ctx); err != nil {
		log.Printf("outbox recover failed: %v", err)
	}
	for {
		wait, _ := s.Step(ctx)
		t := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-s.wake:
			// Only cut an idle or cap-held wait short; pacing gaps are always honoured.
			if !s.cuttable {
				select {
				case <-ctx.Done():
					t.Stop()
					return
				case <-t.C:
				}
			}
			t.Stop()
		case <-t.C:
		}
	}
}

// maskPN keeps a number recognisable in logs without printing it whole.
func maskPN(pn string) string {
	if isGroupJID(pn) || len(pn) < 8 {
		return pn
	}
	return pn[:5] + "…" + pn[len(pn)-4:]
}

func shortKey(k string) string {
	if len(k) > 40 {
		return k[:40] + "…"
	}
	return k
}
