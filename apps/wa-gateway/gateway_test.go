package main

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	"google.golang.org/protobuf/proto"
)

// ── fakes ────────────────────────────────────────────────────────────────────

type fakeWA struct {
	mu        sync.Mutex
	connected bool
	loggedIn  bool
	sent      []string // "to|text|id"
	typing    int
	sendErr   error
	seq       int
}

func (f *fakeWA) Connected() bool { return f.connected }
func (f *fakeWA) LoggedIn() bool  { return f.loggedIn }
func (f *fakeWA) OwnJID() string  { return "6281100000000@s.whatsapp.net" }
func (f *fakeWA) NewMessageID() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	return "3EB0" + strings.Repeat("0", 3) + string(rune('A'+f.seq))
}
func (f *fakeWA) Typing(context.Context, string, bool) error { f.typing++; return nil }
func (f *fakeWA) Send(_ context.Context, to, text, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, to+"|"+text+"|"+id)
	return nil
}
func (f *fakeWA) SendImage(_ context.Context, to, caption, mime string, data []byte, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, fmt.Sprintf("IMG %s|%s|%s|%d|%s", to, caption, mime, len(data), id))
	return nil
}
func (f *fakeWA) SendDocument(_ context.Context, to, caption, mime, name string, data []byte, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, fmt.Sprintf("DOC %s|%s|%s|%s|%d|%s", to, caption, mime, name, len(data), id))
	return nil
}
func (f *fakeWA) SendContact(_ context.Context, to, name, vcard, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.sendErr != nil {
		return f.sendErr
	}
	f.sent = append(f.sent, "CARD "+to+"|"+name+"|"+vcard+"|"+id)
	return nil
}
func (f *fakeWA) Check(_ context.Context, pns []string) ([]CheckResult, error) {
	out := []CheckResult{}
	for _, p := range pns {
		out = append(out, CheckResult{PN: p, OnWhatsApp: p != "+6281299999999"})
	}
	return out, nil
}
func (f *fakeWA) Groups(context.Context) ([]GroupInfo, error) {
	return []GroupInfo{{JID: "120363012345678901@g.us", Name: "Koordinasi Kirim", Participants: 6}}, nil
}
func (f *fakeWA) Pair(context.Context) PairState                    { return PairState{QR: "2@abc", ExpiresIn: 20} }
func (f *fakeWA) PairPhone(context.Context, string) (string, error) { return "ABCD-EFGH", nil }

type recNotifier struct {
	mu     sync.Mutex
	events []Event
}

func (r *recNotifier) Notify(e Event) { r.mu.Lock(); r.events = append(r.events, e); r.mu.Unlock() }

type nopWake struct{}

func (nopWake) Wake() {}

const secret = "test-secret-0123456789"

func newAPI(wa WA, st Store) *httptest.Server {
	a := &API{Secret: secret, Store: st, WA: wa, Sender: nopWake{}, Now: time.Now}
	return httptest.NewServer(a.Routes())
}

func post(t *testing.T, srv *httptest.Server, path string, body any, auth bool) (int, map[string]any) {
	t.Helper()
	b, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(b))
	req.Header.Set("content-type", "application/json")
	if auth {
		req.Header.Set("x-gateway-secret", secret)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

// ── API ──────────────────────────────────────────────────────────────────────

func TestSendNeedsSecret(t *testing.T) {
	srv := newAPI(&fakeWA{}, NewMemStore())
	defer srv.Close()
	code, _ := post(t, srv, "/send", map[string]string{"to_pn": "+6281234567890", "text": "hi", "idempotency_key": "k"}, false)
	if code != http.StatusUnauthorized {
		t.Fatalf("want 401, got %d", code)
	}
	res, _ := http.Get(srv.URL + "/healthz")
	if res.StatusCode != 200 {
		t.Fatalf("healthz must be open, got %d", res.StatusCode)
	}
}

func TestSendQueuesAndDedupesOnIdempotencyKey(t *testing.T) {
	st := NewMemStore()
	srv := newAPI(&fakeWA{}, st)
	defer srv.Close()
	body := map[string]string{"to_pn": "+6281234567890", "text": "Halo", "idempotency_key": "notify:on:so_received:SO.1:customer"}
	code, a := post(t, srv, "/send", body, true)
	if code != 200 || a["queued"] != true || a["duplicate"] != false || a["message_id"] == "" {
		t.Fatalf("first send: %d %v", code, a)
	}
	_, b := post(t, srv, "/send", body, true)
	if b["message_id"] != a["message_id"] || b["duplicate"] != true {
		t.Fatalf("duplicate must return the original message: %v vs %v", a, b)
	}
	if d, _ := st.QueueDepth(context.Background()); d != 1 {
		t.Fatalf("queue depth %d, want 1", d)
	}
}

func TestSendValidates(t *testing.T) {
	srv := newAPI(&fakeWA{}, NewMemStore())
	defer srv.Close()
	for _, body := range []map[string]string{
		{"to_pn": "081234567890", "text": "x", "idempotency_key": "k"}, // not E.164
		{"to_pn": "+6281234567890", "text": "  ", "idempotency_key": "k"},
		{"to_pn": "+6281234567890", "text": "x"},
	} {
		if code, _ := post(t, srv, "/send", body, true); code != http.StatusBadRequest {
			t.Fatalf("%v: want 400, got %d", body, code)
		}
	}
}

// PRD §23.6.6: internal messages may go to a group; anything else stays E.164.
func TestSendToGroupJID(t *testing.T) {
	st := NewMemStore()
	srv := newAPI(&fakeWA{}, st)
	defer srv.Close()
	ok := map[string]string{"to_pn": "120363012345678901@g.us", "text": "Pengingat 13:00", "idempotency_key": "g1"}
	if code, a := post(t, srv, "/send", ok, true); code != 200 || a["queued"] != true {
		t.Fatalf("group send: %d %v", code, a)
	}
	for _, bad := range []string{"120363012345678901@s.whatsapp.net", "abc@g.us", "1@g.us", "+62@g.us"} {
		body := map[string]string{"to_pn": bad, "text": "x", "idempotency_key": "g-" + bad}
		if code, _ := post(t, srv, "/send", body, true); code != http.StatusBadRequest {
			t.Fatalf("%s: want 400, got %d", bad, code)
		}
	}
	jid, err := pnJID("120363012345678901@g.us")
	if err != nil || jid.String() != "120363012345678901@g.us" {
		t.Fatalf("group jid: %v %v", jid, err)
	}
}

func TestGroupsNeedsPairing(t *testing.T) {
	srv := newAPI(&fakeWA{}, NewMemStore())
	defer srv.Close()
	get := func() (int, []GroupInfo) {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+"/groups", nil)
		req.Header.Set("x-gateway-secret", secret)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var out []GroupInfo
		_ = json.NewDecoder(res.Body).Decode(&out)
		return res.StatusCode, out
	}
	if code, _ := get(); code != http.StatusServiceUnavailable {
		t.Fatalf("unpaired: want 503, got %d", code)
	}
	srv2 := newAPI(&fakeWA{connected: true, loggedIn: true}, NewMemStore())
	defer srv2.Close()
	srv = srv2
	code, gs := get()
	if code != 200 || len(gs) != 1 || gs[0].Name != "Koordinasi Kirim" {
		t.Fatalf("groups: %d %v", code, gs)
	}
}

func TestCheckAndHealth(t *testing.T) {
	wa := &fakeWA{connected: true, loggedIn: true}
	srv := newAPI(wa, NewMemStore())
	defer srv.Close()
	b, _ := json.Marshal(map[string]any{"pns": []string{"+6281234567890", "+6281299999999"}})
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/check", bytes.NewReader(b))
	req.Header.Set("x-gateway-secret", secret)
	res, _ := http.DefaultClient.Do(req)
	var out []CheckResult
	_ = json.NewDecoder(res.Body).Decode(&out)
	if len(out) != 2 || !out[0].OnWhatsApp || out[1].OnWhatsApp {
		t.Fatalf("check: %+v", out)
	}
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/health", nil)
	req.Header.Set("x-gateway-secret", secret)
	res, _ = http.DefaultClient.Do(req)
	var h map[string]any
	_ = json.NewDecoder(res.Body).Decode(&h)
	if h["connected"] != true || h["logged_in"] != true || h["queue_depth"].(float64) != 0 {
		t.Fatalf("health: %v", h)
	}
}

// ── Sender ───────────────────────────────────────────────────────────────────

func newSender(wa WA, st Store, n Notifier, cfg SenderConfig) *Sender {
	s := NewSender(cfg, st, wa, n)
	s.sleep = func(context.Context, time.Duration) bool { return true }
	return s
}

func TestSenderWaitsWhileDisconnected(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{}
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "k", MessageID: "m1", ToPN: "+6281234567890", Body: "hi"})
	s := newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second})
	if _, attempted := s.Step(context.Background()); attempted || len(wa.sent) != 0 {
		t.Fatal("must not send while disconnected")
	}
	if st.Get("k").Status != "queued" {
		t.Fatal("item must stay queued")
	}
}

func TestSenderSendsWithTypingAndAcks(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true}
	n := &recNotifier{}
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "k", MessageID: "m1", ToPN: "+6281234567890", Body: "hi"})
	s := newSender(wa, st, n, SenderConfig{MinGap: 8 * time.Second, MaxGap: 25 * time.Second, Idle: time.Second, MaxAttempts: 3})
	wait, attempted := s.Step(context.Background())
	if !attempted || len(wa.sent) != 1 || wa.sent[0] != "+6281234567890|hi|m1" {
		t.Fatalf("sent: %v", wa.sent)
	}
	if wa.typing != 2 {
		t.Fatalf("typing on+off expected, got %d", wa.typing)
	}
	if wait < 8*time.Second || wait >= 25*time.Second {
		t.Fatalf("pacing gap %v outside [8s,25s)", wait)
	}
	if st.Get("k").Status != "sent" || len(n.events) != 1 || n.events[0].Status != "server_ack" || n.events[0].MessageID != "m1" {
		t.Fatalf("state %+v events %+v", st.Get("k"), n.events)
	}
}

func TestSenderRetriesThenFails(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true, sendErr: errors.New("timeout")}
	n := &recNotifier{}
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "k", MessageID: "m1", ToPN: "+6281234567890", Body: "hi"})
	s := newSender(wa, st, n, SenderConfig{Idle: time.Second, MaxAttempts: 2})
	s.Step(context.Background())
	if st.Get("k").Status != "queued" {
		t.Fatalf("first failure must requeue, got %s", st.Get("k").Status)
	}
	s.Step(context.Background())
	if it := st.Get("k"); it.Status != "failed" || it.Error != "timeout" {
		t.Fatalf("second failure must fail: %+v", it)
	}
	if len(n.events) != 1 || n.events[0].Status != "failed" {
		t.Fatalf("events: %+v", n.events)
	}
}

func TestSenderNotOnWhatsAppIsPermanent(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true, sendErr: ErrNotOnWhatsApp}
	n := &recNotifier{}
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "k", MessageID: "m1", ToPN: "+6281234567890", Body: "hi"})
	newSender(wa, st, n, SenderConfig{Idle: time.Second, MaxAttempts: 5}).Step(context.Background())
	if it := st.Get("k"); it.Status != "failed" || it.Error != "not_on_whatsapp" {
		t.Fatalf("%+v", it)
	}
	if n.events[0].Error != "not_on_whatsapp" {
		t.Fatalf("%+v", n.events)
	}
}

func TestSenderRespectsCaps(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true}
	for _, k := range []string{"a", "b"} {
		_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: k, MessageID: k, ToPN: "+6281234567890", Body: "hi"})
	}
	s := newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3, HourlyCap: 1})
	s.Step(context.Background())
	wait, attempted := s.Step(context.Background())
	if attempted || wait <= 0 || len(wa.sent) != 1 {
		t.Fatalf("hourly cap must hold the second message: wait=%v sent=%v", wait, wa.sent)
	}
	if st.Get("b").Status != "queued" {
		t.Fatal("capped message must stay queued, not dropped")
	}
}

// ── Inbound ──────────────────────────────────────────────────────────────────

func TestInboundTextOnlyFromOthersInDMs(t *testing.T) {
	dm := types.NewJID("6281234567890", types.DefaultUserServer)
	mk := func(fromMe, group bool, chat types.JID, m *waE2E.Message) *events.Message {
		return &events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: dm, IsFromMe: fromMe, IsGroup: group}}, Message: m}
	}
	text := &waE2E.Message{Conversation: proto.String("STOP")}
	ext := &waE2E.Message{ExtendedTextMessage: &waE2E.ExtendedTextMessage{Text: proto.String("sudah sampai mana?")}}
	if got, ok := Inbound(mk(false, false, dm, text)); !ok || got != "STOP" {
		t.Fatalf("plain text: %q %v", got, ok)
	}
	if got, ok := Inbound(mk(false, false, dm, ext)); !ok || got != "sudah sampai mana?" {
		t.Fatalf("extended text: %q %v", got, ok)
	}
	if _, ok := Inbound(mk(true, false, dm, text)); ok {
		t.Fatal("own messages are not inbound")
	}
	if _, ok := Inbound(mk(false, true, types.NewJID("123", types.GroupServer), text)); ok {
		t.Fatal("groups are not inbound")
	}
	if _, ok := Inbound(mk(false, false, dm, &waE2E.Message{})); ok {
		t.Fatal("media/empty is not inbound")
	}
}

func TestNotifierPostsWithSecret(t *testing.T) {
	got := make(chan *http.Request, 1)
	var body []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body = make([]byte, r.ContentLength)
		_, _ = r.Body.Read(body)
		got <- r
	}))
	defer srv.Close()
	(&HTTPNotifier{URL: srv.URL, Secret: secret, Client: srv.Client()}).Notify(Event{Type: "receipt", MessageID: "m1", Status: "read"})
	select {
	case r := <-got:
		if r.Header.Get("x-gateway-secret") != secret {
			t.Fatal("missing secret")
		}
		var e Event
		_ = json.Unmarshal(body, &e)
		if e.Type != "receipt" || e.Status != "read" || e.TS == "" {
			t.Fatalf("%+v", e)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no callback")
	}
}

func TestWithSearchPath(t *testing.T) {
	got, err := withSearchPath("postgres://u:p@h:5432/db?sslmode=disable")
	if err != nil || !strings.Contains(got, "search_path=wa_store") || !strings.Contains(got, "sslmode=disable") {
		t.Fatalf("%s %v", got, err)
	}
	if _, err := withSearchPath("mysql://x"); err == nil {
		t.Fatal("non-postgres must be rejected")
	}
}

// ── Postgres store (needs DATABASE_URL) ──────────────────────────────────────

func TestPGStore(t *testing.T) {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		t.Skip("DATABASE_URL not set")
	}
	ctx := context.Background()
	boot, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := boot.Exec(`create schema if not exists wa_store_test`); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = boot.Exec(`drop schema wa_store_test cascade`); boot.Close() }()
	pinned := strings.Replace(mustPath(t, dsn), "search_path=wa_store", "search_path=wa_store_test", 1)
	db, err := sql.Open("postgres", pinned)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	st, err := NewPGStore(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	a, created, err := st.Enqueue(ctx, OutboxItem{Key: "k1", MessageID: "m1", ToPN: "+6281234567890", Body: "hi"})
	if err != nil || !created || a.Status != "queued" {
		t.Fatalf("%+v %v %v", a, created, err)
	}
	b, created, _ := st.Enqueue(ctx, OutboxItem{Key: "k1", MessageID: "m2", ToPN: "+6281234567890", Body: "other"})
	if created || b.MessageID != "m1" {
		t.Fatalf("dedupe: %+v", b)
	}
	it, _ := st.Next(ctx, 0)
	if it == nil || it.Key != "k1" || it.Attempts != 1 || it.Status != "sending" {
		t.Fatalf("next: %+v", it)
	}
	if again, _ := st.Next(ctx, 0); again != nil {
		t.Fatal("a claimed item must not be handed out twice")
	}
	_ = st.Recover(ctx)              // crash mid-send → back in the queue
	time.Sleep(2 * time.Millisecond) // created_at after k1, so k1 is still first in line
	_, _, _ = st.Enqueue(ctx, OutboxItem{Key: "k2", MessageID: "m3", ToPN: "+6281234567890", Body: "", MediaMime: "image/png", Media: tinyPNG})
	it, _ = st.Next(ctx, 0)
	_ = st.MarkSent(ctx, it.Key, time.Now())
	img, _ := st.Next(ctx, 0)
	if img == nil || img.Key != "k2" || img.MediaMime != "image/png" || !bytes.Equal(img.Media, tinyPNG) {
		t.Fatalf("image round trip: %+v", img)
	}
	_ = st.MarkSent(ctx, img.Key, time.Now())
	if n, _ := st.SentSince(ctx, time.Now().Add(-time.Minute)); n != 2 {
		t.Fatalf("sent since: %d", n)
	}
	if d, _ := st.QueueDepth(ctx); d != 0 {
		t.Fatalf("depth: %d", d)
	}
}

func mustPath(t *testing.T, dsn string) string {
	p, err := withSearchPath(dsn)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// ── Images ───────────────────────────────────────────────────────────────────

// A real 1×1 PNG, so content sniffing sees genuine image bytes.
var tinyPNG, _ = base64.StdEncoding.DecodeString(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")

func TestSendAcceptsAnImageAndSniffsIt(t *testing.T) {
	st := NewMemStore()
	srv := newAPI(&fakeWA{}, st)
	defer srv.Close()
	ok := map[string]string{"to_pn": "+6281234567890", "text": "Foto barang", "idempotency_key": "img1",
		"image_b64": base64.StdEncoding.EncodeToString(tinyPNG), "mime": "image/jpeg"}
	if code, out := post(t, srv, "/send", ok, true); code != 200 || out["queued"] != true {
		t.Fatalf("image send: %d %v", code, out)
	}
	if it := st.Get("img1"); it.MediaMime != "image/png" || len(it.Media) != len(tinyPNG) || it.Body != "Foto barang" {
		t.Fatalf("stored with the SNIFFED type and bytes: %+v", it.MediaMime)
	}
	noCaption := map[string]string{"to_pn": "+6281234567890", "idempotency_key": "img2",
		"image_b64": base64.StdEncoding.EncodeToString(tinyPNG)}
	if code, _ := post(t, srv, "/send", noCaption, true); code != 200 {
		t.Fatalf("an image needs no caption, got %d", code)
	}
	for _, bad := range []map[string]string{
		{"to_pn": "+6281234567890", "idempotency_key": "b1", "image_b64": "%%%not-base64"},
		{"to_pn": "+6281234567890", "idempotency_key": "b2", "image_b64": base64.StdEncoding.EncodeToString([]byte("%PDF-1.4 not an image"))},
	} {
		if code, _ := post(t, srv, "/send", bad, true); code != http.StatusBadRequest {
			t.Fatalf("%v: want 400, got %d", bad["idempotency_key"], code)
		}
	}
}

func TestSenderSendsImagesAsImages(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true}
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "k", MessageID: "m1", ToPN: "+6281234567890",
		Body: "Foto", MediaMime: "image/png", Media: tinyPNG})
	newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3}).Step(context.Background())
	want := fmt.Sprintf("IMG +6281234567890|Foto|image/png|%d|m1", len(tinyPNG))
	if len(wa.sent) != 1 || wa.sent[0] != want {
		t.Fatalf("sent %v, want %s", wa.sent, want)
	}
}

func TestInboundImageOnlyInDirectChats(t *testing.T) {
	dm := types.NewJID("6281234567890", types.DefaultUserServer)
	img := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{Caption: proto.String("barang rusak"), Mimetype: proto.String("image/jpeg")}}
	mk := func(group, viewOnce bool) *events.Message {
		chat := dm
		if group {
			chat = types.NewJID("123", types.GroupServer)
		}
		return &events.Message{Info: types.MessageInfo{MessageSource: types.MessageSource{Chat: chat, Sender: dm, IsGroup: group}},
			Message: img, IsViewOnce: viewOnce}
	}
	if got, ok := InboundImage(mk(false, false)); !ok || got.GetCaption() != "barang rusak" {
		t.Fatal("a photo in a DM must be picked up with its caption")
	}
	if _, ok := InboundImage(mk(true, false)); ok {
		t.Fatal("group photos are not inbound")
	}
	if _, ok := InboundImage(mk(false, true)); ok {
		t.Fatal("view-once photos are not kept")
	}
	if _, ok := Inbound(mk(false, false)); ok {
		t.Fatal("a photo is not a text message")
	}
}

func TestVCardHasWaidAndEscapes(t *testing.T) {
	card, err := BuildVCard("Free Antony; Sales, Retail", "+6281377700001")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(card, "\r\n")
	want := []string{
		"BEGIN:VCARD", "VERSION:3.0", `N:;Free Antony\; Sales\, Retail;;;`, `FN:Free Antony\; Sales\, Retail`,
		"TEL;type=CELL;type=VOICE;waid=6281377700001:+62 81377700001", "END:VCARD",
	}
	if strings.Join(lines, "\n") != strings.Join(want, "\n") {
		t.Fatalf("vcard:\n%s", card)
	}
	for _, bad := range [][2]string{{"", "+6281377700001"}, {"Rina", "081377700001"}, {"Rina", "+62abc"}} {
		if _, err := BuildVCard(bad[0], bad[1]); err == nil {
			t.Fatalf("%v: want an error", bad)
		}
	}
}

func TestSendContactCardIsQueuedAndSentAsACard(t *testing.T) {
	st := NewMemStore()
	srv := newAPI(&fakeWA{}, st)
	defer srv.Close()
	body := map[string]any{"to_pn": "+6281234567890", "idempotency_key": "card1",
		"contact": map[string]string{"name": "Free Antony", "phone": "+6281377700001"}}
	if code, out := post(t, srv, "/send", body, true); code != 200 || out["queued"] != true {
		t.Fatalf("contact send: %d %v", code, out)
	}
	it := st.Get("card1")
	if it.MediaMime != VCardMime || it.Body != "Free Antony" || !strings.Contains(string(it.Media), "waid=6281377700001") {
		t.Fatalf("stored card: %+v", it)
	}
	for _, bad := range []map[string]any{
		{"to_pn": "+6281234567890", "idempotency_key": "c2", "contact": map[string]string{"name": "", "phone": "+6281377700001"}},
		{"to_pn": "+6281234567890", "idempotency_key": "c3", "contact": map[string]string{"name": "X", "phone": "0813"}},
		{"to_pn": "+6281234567890", "idempotency_key": "c4", "contact": map[string]string{"name": "X", "phone": "+6281377700001"},
			"image_b64": base64.StdEncoding.EncodeToString(tinyPNG)},
	} {
		if code, _ := post(t, srv, "/send", bad, true); code != http.StatusBadRequest {
			t.Fatalf("%v: want 400, got %d", bad["idempotency_key"], code)
		}
	}
	wa := &fakeWA{connected: true, loggedIn: true}
	newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3}).Step(context.Background())
	if len(wa.sent) != 1 || !strings.HasPrefix(wa.sent[0], "CARD +6281234567890|Free Antony|BEGIN:VCARD") {
		t.Fatalf("sent %v", wa.sent)
	}
}

// A real one-file zip: what an .xlsx looks like to content sniffing.
var tinyZip = func() []byte {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	f, _ := zw.Create("[Content_Types].xml")
	_, _ = f.Write([]byte("<Types/>"))
	_ = zw.Close()
	return buf.Bytes()
}()

func TestSendDocumentIsQueuedAndSentAsADocument(t *testing.T) {
	st := NewMemStore()
	srv := newAPI(&fakeWA{}, st)
	defer srv.Close()
	xlsx := "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	ok := map[string]string{"to_pn": "120363012345678901@g.us", "idempotency_key": "doc1",
		"document_b64": base64.StdEncoding.EncodeToString(tinyZip), "file_name": "laporan-do-2026-12-22.xlsx"}
	if code, out := post(t, srv, "/send", ok, true); code != 200 || out["queued"] != true {
		t.Fatalf("document send: %d %v", code, out)
	}
	it := st.Get("doc1")
	if it.FileName != "laporan-do-2026-12-22.xlsx" || it.MediaMime != xlsx || len(it.Media) != len(tinyZip) {
		t.Fatalf("stored document: %+v", it)
	}
	z := base64.StdEncoding.EncodeToString(tinyZip)
	for _, bad := range []map[string]string{
		{"to_pn": "+6281234567890", "idempotency_key": "d2", "document_b64": z, "file_name": "x.exe"},
		{"to_pn": "+6281234567890", "idempotency_key": "d3", "document_b64": base64.StdEncoding.EncodeToString([]byte("not a zip")), "file_name": "x.xlsx"},
		{"to_pn": "+6281234567890", "idempotency_key": "d4", "document_b64": z, "file_name": "../x.xlsx"},
		{"to_pn": "+6281234567890", "idempotency_key": "d5", "document_b64": z, "file_name": ""},
		{"to_pn": "+6281234567890", "idempotency_key": "d6", "document_b64": z, "file_name": "x.xlsx",
			"image_b64": base64.StdEncoding.EncodeToString(tinyPNG)},
	} {
		if code, _ := post(t, srv, "/send", bad, true); code != http.StatusBadRequest {
			t.Fatalf("%v: want 400, got %d", bad["idempotency_key"], code)
		}
	}
}

func TestSenderSendsDocumentsAsDocuments(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true}
	xlsx := "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "k", MessageID: "m1", ToPN: "120363012345678901@g.us",
		Body: "", MediaMime: xlsx, Media: tinyZip, FileName: "laporan.xlsx"})
	newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3}).Step(context.Background())
	want := fmt.Sprintf("DOC 120363012345678901@g.us||%s|laporan.xlsx|%d|m1", xlsx, len(tinyZip))
	if len(wa.sent) != 1 || wa.sent[0] != want {
		t.Fatalf("sent %v, want %s", wa.sent, want)
	}
}

func TestSenderExpiresStaleQueuedMessages(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true}
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "old", MessageID: "m0", ToPN: "+6281234567890", Body: "kemarin"})
	_, _, _ = st.Enqueue(context.Background(), OutboxItem{Key: "new", MessageID: "m1", ToPN: "+6281234567890", Body: "sekarang"})
	st.mu.Lock()
	st.items["old"].CreatedAt = time.Now().Add(-25 * time.Hour)
	st.mu.Unlock()
	newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3, MaxAge: 24 * time.Hour}).Step(context.Background())
	if it := st.Get("old"); it.Status != "failed" || it.Error != "expired" {
		t.Fatalf("stale item: %+v", it)
	}
	if len(wa.sent) != 1 || !strings.Contains(wa.sent[0], "sekarang") {
		t.Fatalf("sent %v, want only the fresh message", wa.sent)
	}
}

func TestMaskPN(t *testing.T) {
	if got := maskPN("+6282166920588"); got != "+6282…0588" {
		t.Fatalf("maskPN: %q", got)
	}
	if got := maskPN("120363012345678901@g.us"); got != "120363012345678901@g.us" {
		t.Fatalf("group kept: %q", got)
	}
}

func TestPriorityGoesFirstWithinTheQueue(t *testing.T) {
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true}
	ctx := context.Background()
	_, _, _ = st.Enqueue(ctx, OutboxItem{Key: "a", MessageID: "m1", ToPN: "+6281234567890", Body: "notice 1"})
	_, _, _ = st.Enqueue(ctx, OutboxItem{Key: "b", MessageID: "m2", ToPN: "+6281234567890", Body: "notice 2"})
	_, _, _ = st.Enqueue(ctx, OutboxItem{Key: "r", MessageID: "m3", ToPN: "+6281234567890", Body: "laporan", Priority: 5})
	s := newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3})
	for i := 0; i < 3; i++ {
		s.Step(ctx)
	}
	if len(wa.sent) != 3 || !strings.Contains(wa.sent[0], "laporan") || !strings.Contains(wa.sent[1], "notice 1") {
		t.Fatalf("order %v: the report first, then the notices oldest first", wa.sent)
	}
	srv := newAPI(wa, st)
	defer srv.Close()
	if code, _ := post(t, srv, "/send", map[string]any{"to_pn": "+6281234567890", "text": "x", "idempotency_key": "p1", "priority": 42}, true); code != 200 {
		t.Fatalf("priority send: %d", code)
	}
	if it := st.Get("p1"); it.Priority != 9 {
		t.Fatalf("priority clamped to 9, got %d", it.Priority)
	}
}

func TestPriorityPassesTheHourlyCapButNotTheDailyCap(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	wa := &fakeWA{connected: true, loggedIn: true}
	now := time.Now()
	for i := 0; i < 3; i++ { // the hour is full
		k := fmt.Sprintf("old%d", i)
		_, _, _ = st.Enqueue(ctx, OutboxItem{Key: k, MessageID: k, ToPN: "+6281234567890", Body: "x"})
		_, _ = st.Next(ctx, 0)
		_ = st.MarkSent(ctx, k, now.Add(-10*time.Minute))
	}
	_, _, _ = st.Enqueue(ctx, OutboxItem{Key: "notice", MessageID: "m1", ToPN: "+6281234567890", Body: "notice"})
	s := newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3, HourlyCap: 3, DailyCap: 100})
	if wait, sent := s.Step(ctx); sent || wait != 5*time.Minute || !s.cuttable {
		t.Fatalf("a routine notice waits out the hourly cap: wait %v sent %v cuttable %v", wait, sent, s.cuttable)
	}
	_, _, _ = st.Enqueue(ctx, OutboxItem{Key: "report", MessageID: "m2", ToPN: "+6281234567890", Body: "laporan", Priority: PriorityPassesHourlyCap})
	if _, sent := s.Step(ctx); !sent || len(wa.sent) != 1 || !strings.Contains(wa.sent[0], "laporan") {
		t.Fatalf("the report passes the hourly cap: sent %v", wa.sent)
	}
	if it := st.Get("notice"); it.Status != "queued" {
		t.Fatalf("the notice still waits: %s", it.Status)
	}
	// The daily cap holds everything, priority or not.
	_, _, _ = st.Enqueue(ctx, OutboxItem{Key: "report2", MessageID: "m3", ToPN: "+6281234567890", Body: "laporan 2", Priority: 9})
	s2 := newSender(wa, st, &recNotifier{}, SenderConfig{Idle: time.Second, MaxAttempts: 3, HourlyCap: 100, DailyCap: 3})
	if _, sent := s2.Step(ctx); sent {
		t.Fatal("the daily cap must hold a priority message too")
	}
}
