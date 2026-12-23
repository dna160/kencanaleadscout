package main

// HTTP API (PRD §10.2). Internal networking only; every route but /healthz
// needs `x-gateway-secret`.
//
//	POST /send        {to_pn, text, idempotency_key} → {message_id, queued}
//	                  (to_pn may be a group JID, …@g.us, for internal messages;
//	                  optional image_b64+mime, contact, or document_b64+file_name)
//	POST /check       {pns: []}                      → [{pn, on_whatsapp, jid, lid?}]
//	GET  /groups                                     → [{jid, name, participants}]
//	GET  /health                                     → {connected, logged_in, jid, queue_depth, sent_today}
//	GET  /pair                                       → {paired, jid?, qr?, expires_in?}
//	POST /pair/phone  {phone}                        → {code}
//	GET  /healthz     (no auth; Railway liveness)

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

type API struct {
	Secret string
	Store  Store
	WA     WA
	Sender interface{ Wake() }
	Now    func() time.Time
}

func (a *API) authed(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		got := r.Header.Get("x-gateway-secret")
		if a.Secret == "" || subtle.ConstantTimeCompare([]byte(got), []byte(a.Secret)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		h(w, r)
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func readJSON(r *http.Request, v any) error { return readJSONLimit(r, v, 64<<10) }

func readJSONLimit(r *http.Request, v any, limit int64) error {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(nil, r.Body, limit))
	return dec.Decode(v)
}

// MaxOutboundImageBytes caps an image sent through /send (decoded size).
const MaxOutboundImageBytes = 15 << 20

// documentMimes: the documents /send accepts, by extension; the bytes must match
// (an .xlsx is a zip, a .pdf starts with %PDF).
var documentMimes = map[string]string{
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pdf":  "application/pdf",
}

// documentType checks a document's name and bytes: a plain name (no path, at
// most 120 characters) ending in .xlsx or .pdf, with bytes of that kind.
func documentType(name string, b []byte) (string, string, bool) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 120 || strings.ContainsAny(name, "/\\\x00") || strings.HasPrefix(name, ".") {
		return "", "", false
	}
	lower := strings.ToLower(name)
	for ext, mime := range documentMimes {
		if !strings.HasSuffix(lower, ext) {
			continue
		}
		sniffed := http.DetectContentType(b)
		if (ext == ".xlsx" && sniffed == "application/zip") || (ext == ".pdf" && sniffed == "application/pdf") {
			return name, mime, true
		}
		return "", "", false
	}
	return "", "", false
}

// imageMimes are the only media types /send accepts, checked against the bytes.
var imageMimes = map[string]bool{"image/jpeg": true, "image/png": true, "image/webp": true}

func (a *API) Routes() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /send", a.authed(a.send))
	mux.HandleFunc("POST /check", a.authed(a.check))
	mux.HandleFunc("GET /groups", a.authed(a.groups))
	mux.HandleFunc("GET /health", a.authed(a.health))
	mux.HandleFunc("GET /pair", a.authed(a.pair))
	mux.HandleFunc("POST /pair/phone", a.authed(a.pairPhone))
	return mux
}

type sendReq struct {
	ToPN           string `json:"to_pn"`
	Text           string `json:"text"`
	IdempotencyKey string `json:"idempotency_key"`
	// Optional image: base64 bytes + declared type. Text becomes its caption.
	ImageB64 string `json:"image_b64,omitempty"`
	Mime     string `json:"mime,omitempty"`
	// Optional document (an Excel or PDF report): base64 bytes + its file name.
	// Text becomes its caption.
	DocumentB64 string `json:"document_b64,omitempty"`
	FileName    string `json:"file_name,omitempty"`
	// Optional priority 0–9 (default 0): higher goes out first, e.g. an
	// internal report ahead of routine notices. Caps still apply.
	Priority int `json:"priority,omitempty"`
	// Optional contact card (PRD §21.4), sent on its own; text is ignored.
	Contact *struct {
		Name  string `json:"name"`
		Phone string `json:"phone"`
	} `json:"contact,omitempty"`
}

func (a *API) send(w http.ResponseWriter, r *http.Request) {
	var req sendReq
	if err := readJSONLimit(r, &req, 24<<20); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "body is not JSON"})
		return
	}
	req.Text = strings.TrimSpace(req.Text)
	if _, err := pnJID(req.ToPN); err != nil || !(strings.HasPrefix(req.ToPN, "+") || isGroupJID(req.ToPN)) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "to_pn must be E.164, e.g. +6281234567890, or a group JID …@g.us"})
		return
	}
	var media []byte
	fileName := ""
	kinds := 0
	for _, set := range []bool{req.Contact != nil, req.ImageB64 != "", req.DocumentB64 != ""} {
		if set {
			kinds++
		}
	}
	if kinds > 1 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "send one of a contact, an image or a document"})
		return
	}
	if req.DocumentB64 != "" {
		b, err := base64.StdEncoding.DecodeString(req.DocumentB64)
		if err != nil || len(b) == 0 || len(b) > MaxOutboundImageBytes {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "document_b64 must be base64, at most 15 MB"})
			return
		}
		name, mime, ok := documentType(req.FileName, b)
		if !ok {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "document must be an .xlsx or .pdf file with a plain file name"})
			return
		}
		media, req.Mime, fileName = b, mime, name
	} else if req.Contact != nil {
		card, err := BuildVCard(req.Contact.Name, req.Contact.Phone)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		media, req.Mime, req.Text = []byte(card), VCardMime, strings.TrimSpace(req.Contact.Name)
	} else if req.ImageB64 != "" {
		b, err := base64.StdEncoding.DecodeString(req.ImageB64)
		if err != nil || len(b) == 0 || len(b) > MaxOutboundImageBytes {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "image_b64 must be base64, at most 15 MB"})
			return
		}
		// Trust the bytes, not the label.
		sniffed := http.DetectContentType(b)
		if !imageMimes[sniffed] {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "image must be JPEG, PNG or WebP"})
			return
		}
		media, req.Mime = b, sniffed
	}
	if (media == nil && req.Text == "") || len(req.Text) > 4000 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "text must be 1–4000 characters (or send an image or a document)"})
		return
	}
	if req.IdempotencyKey == "" || len(req.IdempotencyKey) > 300 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "idempotency_key is required"})
		return
	}
	it, created, err := a.Store.Enqueue(r.Context(), OutboxItem{
		Key: req.IdempotencyKey, MessageID: a.WA.NewMessageID(), ToPN: req.ToPN, Body: req.Text,
		MediaMime: req.Mime, Media: media, FileName: fileName, Priority: min(max(req.Priority, 0), 9),
	})
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "outbox unavailable"})
		return
	}
	if created {
		a.Sender.Wake()
	}
	// A duplicate key answers with the ORIGINAL message: nothing is sent twice.
	writeJSON(w, http.StatusOK, map[string]any{
		"message_id": it.MessageID,
		"queued":     it.Status == "queued" || it.Status == "sending",
		"status":     it.Status,
		"duplicate":  !created,
	})
}

func (a *API) check(w http.ResponseWriter, r *http.Request) {
	var req struct {
		PNs []string `json:"pns"`
	}
	if err := readJSON(r, &req); err != nil || len(req.PNs) == 0 || len(req.PNs) > 50 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "pns must hold 1–50 numbers"})
		return
	}
	if !a.WA.Connected() || !a.WA.LoggedIn() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "not connected"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	res, err := a.WA.Check(ctx, req.PNs)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (a *API) health(w http.ResponseWriter, r *http.Request) {
	depth, _ := a.Store.QueueDepth(r.Context())
	n := a.Now().In(wib)
	sentToday, _ := a.Store.SentSince(r.Context(), time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, wib))
	writeJSON(w, http.StatusOK, map[string]any{
		"connected":       a.WA.Connected(),
		"logged_in":       a.WA.LoggedIn(),
		"jid":             a.WA.OwnJID(),
		"queue_depth":     depth,
		"sent_today":      sentToday,
		"phone_last_seen": nil, // not exposed by whatsmeow; reserved by the contract
	})
}

func (a *API) pair(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, a.WA.Pair(r.Context()))
}

func (a *API) pairPhone(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Phone string `json:"phone"`
	}
	if err := readJSON(r, &req); err != nil || req.Phone == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "phone is required"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	code, err := a.WA.PairPhone(ctx, req.Phone)
	if err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"code": code})
}

func (a *API) groups(w http.ResponseWriter, r *http.Request) {
	if !a.WA.LoggedIn() {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "not paired"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	gs, err := a.WA.Groups(ctx)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, gs)
}
