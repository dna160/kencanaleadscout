package main

// WA is everything the gateway needs from WhatsApp. The real implementation
// wraps whatsmeow (linked device, LID-aware); tests use a fake.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

// ErrNotOnWhatsApp is permanent: the number has no WhatsApp account.
var ErrNotOnWhatsApp = errors.New("recipient is not on WhatsApp")

type CheckResult struct {
	PN         string `json:"pn"`
	OnWhatsApp bool   `json:"on_whatsapp"`
	JID        string `json:"jid,omitempty"`
	LID        string `json:"lid,omitempty"`
}

type PairState struct {
	Paired    bool   `json:"paired"`
	JID       string `json:"jid,omitempty"`
	QR        string `json:"qr,omitempty"`
	ExpiresIn int    `json:"expires_in,omitempty"`
	Error     string `json:"error,omitempty"`
}

type WA interface {
	Connected() bool
	LoggedIn() bool
	OwnJID() string
	NewMessageID() string
	// Typing shows "typing…" in the chat before a send (PRD §10.4).
	Typing(ctx context.Context, toPN string, on bool) error
	Send(ctx context.Context, toPN, text, messageID string) error
	// SendImage uploads the image to WhatsApp's media servers and sends it with
	// an optional caption.
	SendImage(ctx context.Context, toPN, caption, mime string, data []byte, messageID string) error
	// SendContact sends a vCard as a contact card (PRD §21.4).
	SendContact(ctx context.Context, toPN, displayName, vcard, messageID string) error
	// SendDocument uploads a file (an Excel or PDF report) and sends it as a
	// document with its file name and an optional caption.
	SendDocument(ctx context.Context, toPN, caption, mime, fileName string, data []byte, messageID string) error
	Check(ctx context.Context, pns []string) ([]CheckResult, error)
	// Groups lists the groups this number is in (PRD §23.6.6: the admin picks
	// the coordination group for the 13:00 reminder).
	Groups(ctx context.Context) ([]GroupInfo, error)
	Pair(ctx context.Context) PairState
	PairPhone(ctx context.Context, phone string) (string, error)
}

// GroupInfo is one group the number belongs to.
type GroupInfo struct {
	JID          string `json:"jid"`
	Name         string `json:"name"`
	Participants int    `json:"participants"`
}

// isGroupJID: "120363012345678901@g.us" (or the older "6281…-1612345678@g.us").
func isGroupJID(s string) bool {
	user, ok := strings.CutSuffix(s, "@"+types.GroupServer)
	if !ok || len(user) < 8 || len(user) > 64 {
		return false
	}
	for _, r := range user {
		if (r < '0' || r > '9') && r != '-' {
			return false
		}
	}
	return true
}

// pnJID turns "+6281234567890" into 6281234567890@s.whatsapp.net; a group JID
// (internal messages only, never a customer) passes through as a group.
func pnJID(pn string) (types.JID, error) {
	if isGroupJID(pn) {
		return types.NewJID(strings.TrimSuffix(pn, "@"+types.GroupServer), types.GroupServer), nil
	}
	digits := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, pn)
	if len(digits) < 8 {
		return types.JID{}, fmt.Errorf("invalid phone %q", pn)
	}
	return types.NewJID(digits, types.DefaultUserServer), nil
}

// ── whatsmeow ────────────────────────────────────────────────────────────────

type MeowWA struct {
	cmu       sync.RWMutex
	client    *whatsmeow.Client
	container *sqlstore.Container
	onEvent   func(any)
	log       waLog.Logger

	mu        sync.Mutex
	qrCode    string
	qrExpires time.Time
	qrErr     string
	qrRunning bool
}

// NewMeowWA opens the session from the Postgres store (schema wa_store), so a
// redeploy never needs re-pairing (PRD §10.1).
func NewMeowWA(ctx context.Context, container *sqlstore.Container, log waLog.Logger, onEvent func(any)) (*MeowWA, error) {
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return nil, fmt.Errorf("load device: %w", err)
	}
	w := &MeowWA{container: container, onEvent: onEvent, log: log}
	w.client = w.newClient(device)
	return w, nil
}

func (w *MeowWA) newClient(device *store.Device) *whatsmeow.Client {
	c := whatsmeow.NewClient(device, w.log.Sub("client"))
	c.AddEventHandler(func(evt any) { w.onEvent(evt) })
	return c
}

// cl is the current WhatsApp client (replaced after a logout).
func (w *MeowWA) cl() *whatsmeow.Client {
	w.cmu.RLock()
	defer w.cmu.RUnlock()
	return w.client
}

// ResetAfterLogout replaces the client after WhatsApp removed the device.
// whatsmeow deletes the session on LoggedOut but the old client keeps its
// dead connection state: it reports itself connected and every pairing
// request then fails with "websocket not connected" until the process
// restarts. A fresh device and client, with a new QR session started, make
// the number linkable again at once (Konfigurasi → Minta kode tautan).
func (w *MeowWA) ResetAfterLogout(ctx context.Context) error {
	device := w.container.NewDevice()
	w.cmu.Lock()
	old := w.client
	w.client = w.newClient(device)
	w.cmu.Unlock()
	old.Disconnect()
	w.mu.Lock()
	w.qrRunning, w.qrCode, w.qrErr = false, "", ""
	w.mu.Unlock()
	return w.startQR(ctx)
}

// Start connects. Without a paired device it starts the QR flow first, as
// whatsmeow requires (GetQRChannel before Connect).
func (w *MeowWA) Start(ctx context.Context) error {
	if w.cl().Store.ID == nil {
		return w.startQR(ctx)
	}
	return w.cl().Connect()
}

func (w *MeowWA) startQR(ctx context.Context) error {
	w.mu.Lock()
	if w.qrRunning {
		w.mu.Unlock()
		return nil
	}
	w.qrRunning = true
	w.mu.Unlock()

	ch, err := w.cl().GetQRChannel(ctx)
	if err != nil {
		w.mu.Lock()
		w.qrRunning = false
		w.mu.Unlock()
		return err
	}
	go func() {
		for item := range ch {
			w.mu.Lock()
			switch item.Event {
			case "code":
				w.qrCode, w.qrErr = item.Code, ""
				w.qrExpires = time.Now().Add(item.Timeout)
			case "success":
				w.qrCode, w.qrErr = "", ""
			default:
				w.qrCode = ""
				if item.Error != nil {
					w.qrErr = item.Error.Error()
				} else {
					w.qrErr = item.Event
				}
			}
			w.mu.Unlock()
		}
		w.mu.Lock()
		w.qrRunning = false
		w.mu.Unlock()
	}()
	return w.cl().Connect()
}

func (w *MeowWA) Connected() bool { return w.cl().IsConnected() }
func (w *MeowWA) LoggedIn() bool  { return w.cl().IsLoggedIn() }
func (w *MeowWA) OwnJID() string {
	if w.cl().Store.ID == nil {
		return ""
	}
	return w.cl().Store.ID.String()
}
func (w *MeowWA) NewMessageID() string { return string(w.cl().GenerateMessageID()) }

func (w *MeowWA) Typing(ctx context.Context, toPN string, on bool) error {
	jid, err := pnJID(toPN)
	if err != nil {
		return err
	}
	state := types.ChatPresencePaused
	if on {
		state = types.ChatPresenceComposing
	}
	return w.cl().SendChatPresence(ctx, jid, state, types.ChatPresenceMediaText)
}

// Send addresses by phone number; whatsmeow resolves the LID through its store
// (PRD §10.3). A number with no known LID is looked up once via IsOnWhatsApp
// (which records the mapping) before giving up as not-on-WhatsApp.
func (w *MeowWA) Send(ctx context.Context, toPN, text, messageID string) error {
	jid, err := pnJID(toPN)
	if err != nil {
		return err
	}
	msg := &waE2E.Message{Conversation: proto.String(text)}
	extra := whatsmeow.SendRequestExtra{ID: types.MessageID(messageID)}
	_, err = w.cl().SendMessage(ctx, jid, msg, extra)
	if errors.Is(err, whatsmeow.ErrRecipientNotOnWhatsApp) && jid.Server != types.GroupServer {
		res, cerr := w.cl().IsOnWhatsApp(ctx, []string{"+" + jid.User})
		if cerr != nil {
			return fmt.Errorf("check before resend: %w", cerr)
		}
		if len(res) == 0 || !res[0].IsIn {
			return ErrNotOnWhatsApp
		}
		_, err = w.cl().SendMessage(ctx, jid, msg, extra)
		if errors.Is(err, whatsmeow.ErrRecipientNotOnWhatsApp) {
			return ErrNotOnWhatsApp
		}
	}
	return err
}

func (w *MeowWA) SendImage(ctx context.Context, toPN, caption, mime string, data []byte, messageID string) error {
	jid, err := pnJID(toPN)
	if err != nil {
		return err
	}
	up, err := w.cl().Upload(ctx, data, whatsmeow.MediaImage)
	if err != nil {
		return fmt.Errorf("upload image: %w", err)
	}
	msg := &waE2E.Message{ImageMessage: &waE2E.ImageMessage{
		Caption:       proto.String(caption),
		Mimetype:      proto.String(mime),
		URL:           proto.String(up.URL),
		DirectPath:    proto.String(up.DirectPath),
		MediaKey:      up.MediaKey,
		FileEncSHA256: up.FileEncSHA256,
		FileSHA256:    up.FileSHA256,
		FileLength:    proto.Uint64(up.FileLength),
	}}
	_, err = w.cl().SendMessage(ctx, jid, msg, whatsmeow.SendRequestExtra{ID: types.MessageID(messageID)})
	if errors.Is(err, whatsmeow.ErrRecipientNotOnWhatsApp) {
		return ErrNotOnWhatsApp
	}
	return err
}

func (w *MeowWA) SendDocument(ctx context.Context, toPN, caption, mime, fileName string, data []byte, messageID string) error {
	jid, err := pnJID(toPN)
	if err != nil {
		return err
	}
	up, err := w.cl().Upload(ctx, data, whatsmeow.MediaDocument)
	if err != nil {
		return fmt.Errorf("upload document: %w", err)
	}
	doc := &waE2E.DocumentMessage{
		Mimetype:      proto.String(mime),
		Title:         proto.String(fileName),
		FileName:      proto.String(fileName),
		URL:           proto.String(up.URL),
		DirectPath:    proto.String(up.DirectPath),
		MediaKey:      up.MediaKey,
		FileEncSHA256: up.FileEncSHA256,
		FileSHA256:    up.FileSHA256,
		FileLength:    proto.Uint64(up.FileLength),
	}
	if caption != "" {
		doc.Caption = proto.String(caption)
	}
	_, err = w.cl().SendMessage(ctx, jid, &waE2E.Message{DocumentMessage: doc}, whatsmeow.SendRequestExtra{ID: types.MessageID(messageID)})
	if errors.Is(err, whatsmeow.ErrRecipientNotOnWhatsApp) {
		return ErrNotOnWhatsApp
	}
	return err
}

func (w *MeowWA) SendContact(ctx context.Context, toPN, displayName, vcard, messageID string) error {
	jid, err := pnJID(toPN)
	if err != nil {
		return err
	}
	msg := &waE2E.Message{ContactMessage: &waE2E.ContactMessage{
		DisplayName: proto.String(displayName),
		Vcard:       proto.String(vcard),
	}}
	_, err = w.cl().SendMessage(ctx, jid, msg, whatsmeow.SendRequestExtra{ID: types.MessageID(messageID)})
	if errors.Is(err, whatsmeow.ErrRecipientNotOnWhatsApp) {
		return ErrNotOnWhatsApp
	}
	return err
}

// DownloadImage fetches and decrypts an inbound image.
func (w *MeowWA) DownloadImage(ctx context.Context, img *waE2E.ImageMessage) ([]byte, error) {
	return w.cl().Download(ctx, img)
}

func (w *MeowWA) Groups(ctx context.Context) ([]GroupInfo, error) {
	gs, err := w.cl().GetJoinedGroups(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]GroupInfo, 0, len(gs))
	for _, g := range gs {
		out = append(out, GroupInfo{JID: g.JID.String(), Name: g.Name, Participants: len(g.Participants)})
	}
	return out, nil
}

func (w *MeowWA) Check(ctx context.Context, pns []string) ([]CheckResult, error) {
	q := make([]string, 0, len(pns))
	for _, p := range pns {
		jid, err := pnJID(p)
		if err != nil {
			continue
		}
		q = append(q, "+"+jid.User)
	}
	res, err := w.cl().IsOnWhatsApp(ctx, q)
	if err != nil {
		return nil, err
	}
	out := make([]CheckResult, 0, len(res))
	for _, r := range res {
		cr := CheckResult{PN: r.Query, OnWhatsApp: r.IsIn}
		if r.IsIn {
			cr.JID = r.JID.String()
			if lid, err := w.cl().Store.LIDs.GetLIDForPN(ctx, r.JID); err == nil && !lid.IsEmpty() {
				cr.LID = lid.String()
			}
		}
		out = append(out, cr)
	}
	return out, nil
}

func (w *MeowWA) Pair(ctx context.Context) PairState {
	if w.cl().Store.ID != nil {
		return PairState{Paired: true, JID: w.cl().Store.ID.String()}
	}
	w.mu.Lock()
	running := w.qrRunning
	w.mu.Unlock()
	if !running {
		// The previous QR session timed out: start a fresh one.
		w.cl().Disconnect()
		if err := w.startQR(context.Background()); err != nil {
			return PairState{Error: err.Error()}
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	st := PairState{QR: w.qrCode, Error: w.qrErr}
	if w.qrCode != "" {
		st.ExpiresIn = int(time.Until(w.qrExpires).Seconds())
	}
	return st
}

// PairPhone returns the 8-character code to type on the phone (Linked devices →
// Link with phone number instead), the alternative to scanning a QR.
func (w *MeowWA) PairPhone(ctx context.Context, phone string) (string, error) {
	if w.cl().Store.ID != nil {
		return "", errors.New("already paired")
	}
	jid, err := pnJID(phone)
	if err != nil {
		return "", err
	}
	w.mu.Lock()
	running := w.qrRunning
	w.mu.Unlock()
	if !running || !w.cl().IsConnected() {
		// No live pairing session (it timed out, or the connection died): start one.
		w.cl().Disconnect()
		w.mu.Lock()
		w.qrRunning = false
		w.mu.Unlock()
		if err := w.startQR(context.Background()); err != nil {
			return "", err
		}
	}
	// whatsmeow wants PairPhone after the first QR event: the pairing
	// handshake must be up, not just the socket.
	deadline := time.Now().Add(15 * time.Second)
	for {
		w.mu.Lock()
		ready := w.qrCode != ""
		w.mu.Unlock()
		if ready && w.cl().IsConnected() {
			break
		}
		if time.Now().After(deadline) {
			return "", errors.New("WhatsApp did not start a pairing session in time; try again")
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(200 * time.Millisecond):
		}
	}
	return w.cl().PairPhone(ctx, jid.User, true, whatsmeow.PairClientChrome, "Chrome (Linux)")
}

// ResolvePN returns the phone-number JID for an inbound sender: the sender
// itself when it is a phone JID, else SenderAlt, else the persisted LID map.
func (w *MeowWA) ResolvePN(ctx context.Context, sender, alt types.JID) (pn string, lid string) {
	if sender.Server == types.HiddenUserServer {
		lid = sender.User
		if alt.Server == types.DefaultUserServer {
			return alt.User, lid
		}
		if p, err := w.cl().Store.LIDs.GetPNForLID(ctx, sender); err == nil && !p.IsEmpty() {
			return p.User, lid
		}
		return "", lid
	}
	if alt.Server == types.HiddenUserServer {
		lid = alt.User
	}
	return sender.User, lid
}

// isDirect is true for a 1:1 message from someone else (not own messages,
// groups, broadcasts or status updates).
func isDirect(evt *events.Message) bool {
	return evt != nil && !evt.Info.IsFromMe && !evt.Info.IsGroup && !evt.Info.Chat.IsBroadcastList() &&
		evt.Info.Chat.Server != types.BroadcastServer && evt.Message != nil
}

// MaxInboundImageBytes caps what is downloaded and forwarded to LeadScout.
const MaxInboundImageBytes = 15 << 20

// InboundImage returns the photo in a 1:1 message, if any. View-once photos
// are not forwarded: the sender chose for them not to be kept.
func InboundImage(evt *events.Message) (*waE2E.ImageMessage, bool) {
	if !isDirect(evt) || evt.IsViewOnce {
		return nil, false
	}
	img := evt.Message.GetImageMessage()
	return img, img != nil
}

// Inbound extracts the plain text of a 1:1 message, or ok=false for anything
// the gateway does not forward as text (own messages, groups, broadcasts, media).
func Inbound(evt *events.Message) (text string, ok bool) {
	if !isDirect(evt) {
		return "", false
	}
	m := evt.Message
	if t := m.GetConversation(); t != "" {
		return t, true
	}
	if t := m.GetExtendedTextMessage().GetText(); t != "" {
		return t, true
	}
	return "", false
}
