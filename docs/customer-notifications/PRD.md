# Kabar Pesanan — Customer Order Notifications · PRD v1.1

| | |
|---|---|
| **Status** | **v1.1.** Phase 1 (§14, WP-0…6), the Pesan tab and dispatch marks (§20) are **built**. **§21 (owner review 2026-11-23) is built (WP 7a–7f, §21.7) and overrides earlier sections where they conflict:** MV1 on Finance approval, production removed, "sedang dikirim" from XTable instead of the Berangkat button, agent-routed customer replies, reschedule requests. |
| **Date** | 2026-11-10 (v1.0) · 2026-11-23 (v1.1, §21) |
| **Owner** | Mechashock (product) · Claude (spec) |
| **Product** | LeadScout (`dna160/kencanaleadscout`, `apps/server`) |
| **Companion docs** | `docs/ontology/SELARAS-ONTOLOGY.md` (verified ERP map, 165 tables) · `claude/leadscout-2.0-prd.md` (master: auth, F1, F2) · `claude/stock-system-prd.md` (mirror + derived-state patterns) |
| **Audience** | Whoever builds the next phase (human or Claude Code). §4–§7 plus the phase's work packages in §14 are enough to build from; §19 is how to configure, deploy and test it. |

---

## 0. Summary

**What.** When an order moves in the ERP, LeadScout sends the customer a WhatsApp message, with a copy to the sales rep. It works like RentOS: a Kencana WhatsApp number linked to a self-hosted **whatsmeow** gateway. The customer hears about these movements (as of v1.1, §21):

1. **Pesanan dikonfirmasi**: Finance has approved the SO. Customer name, full item list, "sedang diproses" (§21.1).
2. **Pengiriman dijadwalkan**: a DO is created, quoting its scheduled date `sj_date` (pickups get "siap diambil").
3. **Sedang dikirim**: the warehouse fills the plate number / driver on the DO in XTable as the truck leaves (§21.3).
4. **Jadwal kirim berubah**: the DO's date changes in XTable, or staff mark Tunda (§20, §21.5).

Production is no longer messaged (§21.2). Customer replies are sorted by an agent and routed to the rep; the customer gets an automated-service notice and the rep's contact card (§21.4).

Later phases add delivery confirmation, CBD/COD payment nudges, and Tempo due-date reminders once paid status is available.

**Why.**
- Today the rep's personal WhatsApp is the order-status system. That eats hunting time, depends on one person, and leaves money waiting: Rp 3.1bn of SO value sat in "waiting approval" in the September review.
- Payment terms explain lost projects better than price does. A system that knows who pays on time is a future sales weapon.

**The architectural bet (future-proofing).** Don't build "a notifier". Build an **order event backbone**:
- **ERP mirror**: Selaras copied into LeadScout's Postgres.
- **Order events**: facts derived from the mirror, append-only and idempotent.
- **Notification rules**: subscribe to those events.
- **Outbox**: holds, re-checks and pacing before anything is sent.
- **Channels**: stub today, whatsmeow next, Cloud API or email later.

Notifications are the first consumer. The same events later feed the customer-360 timeline, the F2 sales tracker, the delay log for the ERP business case, a tracking page, internal alerts, and an AI auto-reply on the notification number. None of those should require touching the ERP or re-deriving state.

**Trigger and rep come straight from Selaras.** A message fires as soon as the ERP records the movement: a webhook once the Selaras vendor adds one (the API has none today), a 60-second poll until then. The rep CC'd is the sales person Selaras puts on the SO, whatever the segment.

**Where we are.** Phase 1 is **built and merged** (WP-0 to WP-6): ERP mirror keyed on `po_no`, the 60 s order lane and webhook, the order event log, the rules/outbox/dispatcher (off by default), the whatsmeow gateway, and the `/notify` admin tabs. **Next:** deploy, pair the dedicated number, fill rep numbers, and run two weeks in `shadow` mode against the §19.6 go-live checklist. §19 has the configuration, deploy order and tests.

---

## 1. Decisions locked (owner, 2026-11-10)

| # | Decision | Consequence |
|---|---|---|
| D1 | **Channel = whatsmeow** (WhatsApp Web multi-device / linked device, LID-aware), self-hosted, RentOS-style. Not a BSP, not Qontak. | No template approval, no per-message fee, free-form text. Ban risk is an accepted trade-off, controlled by §10.4. |
| D2 | **MVP = 3 movements, no Finance-approval logic.** | Wording stays neutral ("diproses"). No payment language until Phase 3. |
| D3 | **Recipient = the phone on the SO:** `tbl_1202.kontak_penerima` ("Telepon"). | Verified field. Fallbacks in §9. |
| D4 | **Delivery wording = "dijadwalkan kirim"**, using `sj_date`. | DOs are created the day before dispatch (verified). |
| D5 | **Sales rep is CC'd** on every customer message. | Needs a rep-phone mapping (§9.4); the ERP has none. |
| D6 | **Stub first.** Config + test pipeline before any live send. | Built (§13). |
| D7 | Deliverables are PRDs for Claude Code to execute; PPIC is a data source, never instructed. | Messages never promise dates the ERP didn't give. |
| D8 | **Selaras is the single source of truth; send as soon as the ERP records the movement.** Webhook-driven when Selaras supports it; until then a fast poll (60 s). | §5.0. No business logic is keyed on LeadScout's retail/project/distributor verticals. |
| D9 | **The rep is whoever Selaras puts on the SO** (`1202.sales_name` → `tbl_1130` id). One rep-phone list keyed by that Selaras ID, vertical-agnostic. | §9.4. The preferred end state is the phone stored in Selaras itself. |
| D10 | **(2026-11-23) The first message waits for Finance approval**, for CBD, COD and Tempo alike. Replaces D2's "no Finance-approval logic". | §21.1. Wording says "dikonfirmasi", never "dibayar". |

---

## 2. Problem, users, goals

**Users.**

| Who | Gets | Owns |
|---|---|---|
| Customer (retail toko, project/contractor, distributor) | Order movement messages; later delivery confirmation and payment reminders | Opt-out (STOP) |
| Sales rep | A CC of every customer message; later forwarded replies | Keeping customer phones accurate |
| Sales Admin | Ledger, mutes, test pipeline | Message wording |
| Finance (from Phase 3) | Payment-nudge policy, exclusions, overdue queues | Dunning rules, paid-status feed |
| PPIC / logistics | Nothing new to do | Data source only |
| Management | Accuracy, coverage, WISMO and DSO trends | Phase gates |

**Goals.**
- G1. Customers hear about major order movements from Kencana, accurately, without asking a rep.
- G2. **Zero false messages.** Accuracy beats coverage at every gate.
- G3. Free rep time: WISMO ("where is my order") traffic down.
- G4. Faster cash: CBD/COD paid sooner, Tempo paid on time (Phase 3+).
- G5. One event backbone that later customer-facing features reuse (§5).

**Non-goals (v1).**
- No write-back to Selaras or Accurate.
- No messages that make promises on PPIC's behalf.
- No marketing broadcasts on this number (separate consent, separate number).
- No automatic credit holds.
- No customer login. The Phase 5 tracking link is tokenized and needs no account.

---

## 3. Evidence base: what is true about the ERP

Verified by the 2026-11-10 sweep (all 165 tables, plus 60-day cross-tabs on 2,636 SOs and 2,809 DOs). Full detail is in Appendix A and `docs/ontology/SELARAS-ONTOLOGY.md`.

- **Order-to-cash spine:** `1054` Customer → `1202` SO header / `1203` SO lines → (`1236` Request Produksi → `1190` WO Production FG) → `1082` DO header / `1205` DO lines → `1179` FG mutations (auto-created from 1205). `1332`/`1261` are daily exports **to** Accurate.
- **SO number** = `po_no` (e.g. `SO.26/12821`) on 1202, 1203 and 1205. 1082 and 1236 call it `so_no`.
- **Recipient phone** `1202.kontak_penerima`: 84% one clean mobile, ~5% two numbers in one field, 10% empty. 7 numbers receive SOs for ≥ 3 different customers (likely a forwarder or staff).
- **Production** applies to ~4% of SOs. `1236.so_no` is filled on 97% of SO-type requests (`so_ms = 'SO'`). `approval_factory_manager` and `status_request` are dead (always "Waiting").
- **DO** (`1082`): `sj_date` = scheduled date (DO created 1 day earlier in 90%, 2 days in 9%). `cara_kirim` = di Antar 76% / di Ambil 24%. `cancel_order` Yes 0.7%. 97% of SOs have exactly one DO. **Never filled:** `delivery_date`, `received_date`, `driver`, `no_kendaraan`.
- **Timing:** 80% of SOs get their DO the next day, so messages 1 and 3 usually land within 24 hours.
- **Payment:** `top_limit` is CBD 66%, COD 13% (distinct terms), Tempo ~21%. `1082.due_date` = `sj_date` + `top_days` (99.2%). `invoice_no` is set per DO. **Paid status is not in Selaras** (lives in Accurate).
- **Approval:** Finance's button = `1203.approval` ("Approval Finance"). The live header field is `approval_new`; header `approval` is dead. Approval is unreliable: 164 CBD SOs shipped while still "Waiting".
- **Volume:** ~1,300 SOs and ~1,400 DOs per month.
- **Rep master** (`1130`) has **no phone**.
- **Snapshot tables** (1210, 1212, 1325, 1326, 1180, 1254, 1261, 1332) are rebuilt daily, so `updated_at` is useless as a change cursor there. `1179.updated_at` is bulk-touched.

---

## 4. LeadScout today (as-is architecture)

```
Railway project ── service "leadscout" (Dockerfile, Node 20, one Fastify process)
                └─ Railway Postgres

apps/server
  src/index.ts        bootstrap: static pages, route plugins, boot migrations, in-process timers
  src/config.ts       env-driven config singleton (hasDatabase / hasErp flags; everything degrades)
  src/db/*.ts         additive, idempotent migrations run on every boot (migrate, migrateStock, migrateErpStock, migrateNotify)
  src/erp/            selarasClient.ts (REST, auth, adaptRow per table, redaction)
                      syncWorker.ts (180 s poll, updated_at cursors, upsert erp_* mirror, guarded by erp_sync_state lock + heartbeat)
  src/routes/*.ts     one Fastify plugin per module (visits ×4 verticals, stock-atp, color-gateway, sy-hunter, notify …)
  public/*.html       server-served vanilla HTML/JS pages, one per surface, Bahasa UI
  test/*.test.ts      vitest; DB tests skip without DATABASE_URL
packages/core         pure IP (phone normalization → E.164, scraping)
```

**Properties to respect:**
- **Single process, in-process timers.** Cadence engines and the ERP sync run on `setInterval` inside the web process. The sync already uses a DB lock with heartbeat, so a second replica is safe for it.
- **Mirror-first.** Features read `erp_*` tables, never Selaras inline. The `/notify` "Muat dari ERP" preview is a deliberate, human-triggered exception.
- **Derived, never stored** (from Stock 2.0). State is recomputed from the mirror, so replays cannot double-count.
- **No auth on `main` yet.** LeadScout 2.0 Phase A (Clerk, role areas, `AUTH_ENFORCED` off/shadow/on) exists as an unapplied patch. Until it lands, `/notify` writes are guarded by `NOTIFY_ADMIN_TOKEN`.
- **Rep rosters are per vertical:** `salespeople` (has `phone_e164`), `distributor_salespeople` (has `phone_e164`), `project_salespeople` and `mirae_salespeople` (no phone). Kabar Pesanan does **not** use them; the rep comes from Selaras (D9).

**Fixed defect (WP-1, ✅).** The mirror's SO adapter used to read the SO number from `so_number`/`no_so`/…, and the line→header link from `so_id`/…. Selaras has neither: the real key is `po_no` on both tables, so the old join matched nothing in production. Both mirror tables now carry `po_no`; lines find their header through `SO_HEADER_LOOKUP_SQL` (a lateral `limit 1` on `po_no`, falling back to `so_id`), which can never duplicate a line even if two header rows share an SO number. The first boot after deploy resets the `so_header` / `so_line` sync cursors once, so both tables are re-pulled in full and `po_no` gets filled in.

---

## 5. Target architecture

```
                      ┌──────────────────────────── LeadScout (Railway) ─────────────────────────────┐
 Selaras ─webhook*/poll 60s─► ERP mirror (erp_*)                                                            │
 (read-only)          │   so_header·so_line·do_header·do_line·request_produksi·(customer, pic)       │
                      │        │                                                                      │
                      │        ▼  derive (idempotent, per sync batch)                                 │
                      │   ORDER EVENTS  (order_events: append-only facts, unique event_key)          │
                      │        │   so.created · production.requested · production.completed          │
                      │        │   do.created · do.cancelled · (invoice.issued · payment.received)   │
                      │        ├──────────────► consumers: customer-360 timeline · F2 tracker ·       │
                      │        │                delay log · tracking page · internal alerts           │
                      │        ▼                                                                      │
                      │   NOTIFICATION RULES  (code-defined, versioned; exclusions, recipients)       │
                      │        ▼                                                                      │
                      │   OUTBOX  (notify_ledger: pending → held → sending → sent|failed|cancelled)   │
                      │        │   hold window · pre-send recheck · merge · quiet hours · caps        │
                      │        ▼   dispatcher (leased, replica-safe)                                  │
                      │   CHANNEL  stub | gateway | (cloud-api | email later)                         │
                      └────────┼─────────────────────────────────────────────────────────────────────┘
                               ▼ internal HTTP
                      wa-gateway (Go + whatsmeow, own Railway service, wa_store schema)
                               │  ⇄ WhatsApp (linked device on the dedicated number)
                               └─ events back: receipts · inbound (LID→PN) · logged_out · temp_ban
```

### 5.0 Trigger source: webhook first, fast poll until then (D8)
- **Verified 2026-11-10:** the Selaras API is documented as *read-only* with exactly three endpoints (`GET /api/tables`, `GET /api/table/{t}/columns`, `GET /api/table/{t}`). There is no webhook or push today.
- **Target:** ask the Selaras vendor for an outbound webhook on insert/update of `1202`, `1236` and `1082` (POST `{table, id, action}` to `/api/erp/webhook`, HMAC-signed). LeadScout then re-reads that one row, upserts the mirror, derives the event and sends. That is seconds end to end.
- **Until then:** a dedicated *fast lane* polls only those three tables every **60 s** with `updated_at__gte` cursors (~3 small requests/min; the full stock sync keeps its 180 s cadence). Worst-case latency is ~1 min.
- **Both paths feed the same event deriver**, so switching from poll to webhook changes nothing downstream. The poll stays on as a safety net for missed webhooks.
- **Hold windows are policy, not plumbing.** Defaults are short (MV1 10 min, to absorb SOs deleted or edited right after entry; MV2/MV3 0 min) and configurable to 0 for fully immediate sends. The MV1+MV3 merge applies only when both are pending at the same time.

### 5.1 Why events, not "on change → send" (the future-proofing core)
- **One derivation, many consumers.** "DO KP/DO-13224 created for SO.26/12821, scheduled 11 Nov, pickup" is a business fact. Notifications, the customer-360 timeline (master PRD F2-R6), the M9 delay log, a tracking page and an AI reply agent all need it. Derive it once.
- **Idempotent by construction.** `event_key` is the event type plus a natural key (e.g. `do.created:KP/DO-13224/11/26`), unique in the table. A re-sync, replay or second replica cannot create a duplicate. The same discipline as Stock 2.0 ATP.
- **Replaceable source.** If Selaras ever offers webhooks (it has a dormant notification module, `tbl_1278`), they become another *producer* of the same events. Nothing downstream changes.
- **Cold start is trivial.** Backfilling events for history is harmless, because rules only fire for events newer than the activation watermark.

### 5.2 Outbox and dispatcher
- Rules write **outbox rows**, never channel calls.
- A dispatcher claims due rows with `FOR UPDATE SKIP LOCKED` (replica-safe, the same idea as the ERP lock). For each row it:
  1. re-derives the condition (pre-send recheck);
  2. applies merge, caps and quiet hours;
  3. calls the channel;
  4. records the result.
- If the ERP mirror is stale (last success > 3 sync intervals), the dispatcher pauses. Messages wait; they are never dropped.

### 5.3 Process model
- **Today:** the event deriver runs as a step after each successful sync batch, and the dispatcher on its own timer, both inside the web process. Configured with `NOTIFY_LIVE` and `NOTIFY_DISPATCH_INTERVAL_MS`.
- **Later:** the same image with `ROLE=worker` runs sync, derivation and dispatch as a separate Railway service. Leasing makes that a deploy-config change, not a rewrite.

### 5.4 Channel layer
- `Channel` interface: `send`, `health`. Built: `StubChannel`, `GatewayChannel`.
- Future channels plug in without touching rules: `CloudApiChannel` (Meta, if the ban risk ever bites), `EmailChannel` (invoices), and `MultiNumberGateway` (number pool, if volume or the number of brands grows).
- The ledger records `channel`, `from_number` and `template_version` for every message.

---

## 6. Data model

All additive; migrations run on boot. ✅ = built.

**Mirror extensions (WP-1 / WP-2)** ✅
- `erp_so_header` + `po_no` (fixes the key), `customer_name_id`, `customer_final_id`, `buyer_name_id`, `sales_name_id`, `penerima`, `kontak_penerima`, `alamat_kirim`, `top_limit`, `top_limit_value`, `approval_new`, `erp_created_at`. (A header deleted upstream is removed, as the stock sync always did.)
- `erp_so_line` + `po_no` (the join key, replacing `so_id`) ✅.
- `erp_do_header` ← `tbl_1082`: `id`, `so_no`, `no_sj`, `sj_date`, `do_created_at`, `cara_kirim`, `cancel_order`, `print_status`, `top`, `top_days`, `due_date`, `invoice_no`, `customer_name_id`, `customer_name_text`, `total_lembar`, `total_m2`, `erp_created_at`, `erp_updated_at`, `deleted_at`.
- `erp_do_line` ← `tbl_1205`: `id`, `po_no`, `so_item_no`, `sj_id` (Selaras `sj_no`, the 1082 row id), `do_text`, `sj_date`, `sn_fg`, `item_details`, `qty_delivered`, timestamps, `deleted_at`.
- `erp_request_produksi` ← `tbl_1236`: `id`, `so_no`, `so_ms`, `wo_no`, `no_request`, `tanggal_request`, `brand`/`warna` (+ `_text`), `th_panel` (1236 `th_alu_skin`), `th_skin` (1236 `alu`), `qty_lembar`, timestamps, `deleted_at`.
- `erp_sales` ← `tbl_1130`: `id`, `sales_name`, `department`, `active`, `phone` (NULL today; filled automatically if Selaras adds a phone column).
- Order-table rows deleted upstream are **kept** with `deleted_at`, so WP-3 can derive `do.cancelled`.
- Sync state lives in `erp_order_sync_state` (one row per table and cursor field) and `erp_order_sync_lease`, apart from the stock sync's `erp_sync_state`.
- Later: `erp_wo_output` ← `1190` (`request_id`, `status_automatic`, `production_date`); `erp_customer` ← `1054`; `erp_customer_pic` ← `1055`.

**Events** ✅
- `order_events`: `id`, `event_key` **unique**, `event_type`, `so_no`, `subject_ref` (no_sj / request id), `occurred_at` (ERP time), `detected_at`, `payload jsonb`, `source` ('erp-mirror' | 'erp-webhook' | 'manual').
- `order_event_state` (single row): `swept_until` (catch-up watermark), `late_swept_at`.

**Notifications**
- ✅ `notify_settings` (single row): `system_number`. Extend with `live_enabled`, `activation_watermark`, `daily_cap`, `quiet_start` / `quiet_end`.
- ✅ `notify_ledger` (= outbox). Has `mode`, `milestone`, `so_no`, `recipient_role` (customer | sales_cc), `to_number`, `from_number`, `body`, `channel`, `status`, `provider_message_id`, `error`, `context_source`, `idempotency_key` **unique**, `created_at`. Extend with `event_id`, `due_at`, `attempts`, `leased_until`, `template_version`, `lid`, `delivered_at`, `read_at`, `cancel_reason`.
- `notify_contacts`: `phone_e164` **pk**, `lid`, `consent_state` (implied | explicit | opted_out), `consent_source`, `opted_out_at`, `shared_flag` (≥ 3 customers in 90 days), `first_contacted_at`, `notes`.
- `notify_customer_overrides`: `customer_name_id`, `phone_e164` | null, `muted`, `digest_mode`, `set_by`, `reason`.
- `notify_media` ✅: `id` (random UUID) **pk**, `mime`, `size`, `sha256`, `bytes` (bytea), `caption`. Received photos; `notify_inbound.kind/media_id/media_error` and `notify_ledger.media_id` point at it. Retention: to be included in the 180-day redaction.
- `notify_sales_contacts`: `erp_sales_id` (→ 1130) **pk**, `sales_name`, `active` (mirrored from 1130), `phone_e164`, `cc_enabled`, `source` ('manual' now, 'selaras' once 1130 carries a phone). Vertical-agnostic; editable on `/notify`.

**Retention.** Message bodies are redacted after 180 days; metadata is kept. Raw phone numbers live only in `notify_contacts`, the ledger and the mirror.

---

## 7. Milestones and triggers

> **Changed by §21 (2026-11-23):** MV1 fires on Finance approval (`so.confirmed`), not SO creation. MV2 (production) is removed. MV5 comes from XTable (§21.3).

| # | Event | Notification | Primary signal (verified) | Hold / merge | Coverage | Phase |
|---|---|---|---|---|---|---|
| **MV1** | `so.created` | **Pesanan diterima** | New `1202` row (po_no), not deleted, `status_order` not cancelled | 10 min hold (configurable to 0). If a `do.created` for the SO is pending at release → **merged** "diterima & dijadwalkan" message (NTF-R2a) | All non-excluded SOs | **MVP** |
| **MV2** | `production.requested` | **Mulai produksi** | `1236` row with `so_ms='SO'` and `so_no` = SO (97% filled); `wo_no` | 0 min (configurable) | ~4% of SOs | **MVP** |
| **MV3** | `do.created` | **Pengiriman dijadwalkan** / **siap diambil** | New `1082` row for `so_no`, `cancel_order='No'`; date = `sj_date`; pickup if `cara_kirim` ~ "ambil"; items from `1205` | 0 min; cancel if `do.cancelled` before dispatch | One per DO | **MVP** |
| — | `do.cancelled` | (internal) cancels a pending MV3 / MV4 / MV5; tells the rep if MV3 already went out | `cancel_order` flips to Yes / row deleted | — | 0.7% | MVP |
| **MV4** | `do.rescheduled` | **Jadwal kirim berubah** ("tertunda", new date or "akan dikabarkan") | Staff mark **Tunda** on the Pengiriman tab; or the DO's `sj_date` edited in Selaras (§20) | 0 min; only the DO's latest mark is sent; replaces an unsent MV3 | Any DO | **Built (§20)** |
| **MV5** | `do.departed` | **Barang dikirim** ("sedang dalam perjalanan") | Staff mark **Berangkat** on the Pengiriman tab on the delivery day (§20). The ERP has no dispatch signal | 0 min; dropped if still unsent at the end of that day; no rep CC | Deliveries (`di Antar`) | **Built (§20)** |
| M2b | `production.completed` | "Selesai diproduksi" (optional) | `1190` `status_automatic='Done'`, `production_date` set, via `request_id` | Merge with MV3 if within 24 h | ~4% | 3 |
| M5 | `delivery.received` | **Diterima** | Not in the ERP. Needs a POD source: driver link/photo, or logistics fills `1082.received_date` | — | — | 3 |
| M1 | `so.approved` | "Dikonfirmasi" | `approval_new` → Approved (unreliable, so not used for payment) | — | — | 3 |
| M1-W | — | Menunggu pembayaran (CBD/COD) | CBD/COD term **and** `approval_new='Waiting'` > 2 h, not shipped | Max 2 nudges | ~79% of SOs are CBD/COD | 3 |
| M7 | `invoice.due_soon` | Pengingat jatuh tempo | `1082.due_date` − today; **send only if Accurate paid-status says outstanding > 0, from a feed < 24 h old** | Ladder R1–R3 customer, R4–R5 internal | Tempo ~21% | 4 |
| M9 | `so.late` | (internal) Terlambat | `estimate_delivery` passed, not delivered, within the 60-day liveness window | — | — | 1 (internal) |

**Exclusions (rules layer).**
- Marketplace SOs (`1368+` tables).
- Related parties (Anugerah Kencana Panelindo, KMI) and Kencana SY Build.
- Customers with `muted` overrides.
- Shared numbers (held for review).
- SOs created before the activation watermark.
- `customer_final` ≠ `customer_name` → route to the purchaser PIC or suppress. This is rare (2 of 2,636 SOs), but it protects distributors.

**Idempotency keys.** `notify:{milestone}:{so_no|no_sj}:{role}:{phone}`. Test sends add a UUID.

---

## 8. Messages

- **Source of truth:** `apps/server/src/notify/messages.ts` (built). It is pure functions shared by the test pipeline and the live path, so what a tester sees is exactly what customers get. `template_version` (a git hash or semver constant) is recorded per message.
- **Rules:**
  - Bahasa Indonesia, WhatsApp formatting.
  - Greet `penerima` (fall back to the customer name).
  - Items as "Brand Warna Tmm / skin × qty lembar", at most 3 lines, then "dan N item lainnya".
  - Show the rep's name and WA.
  - Sign off "— PT Kencana Panelindo", then the STOP footer.
  - **No payment, approval or price language in MVP messages.**
  - Dates only from the ERP (`sj_date`). Production messages carry no date.
- **Optional intro** on the first-ever message to a number ("nomor resmi notifikasi pesanan…").
- **Sales CC** = "📋 *Salinan Kabar Pesanan* — {step}" + customer name and number + SO + the exact customer text.
- **Anti-fingerprinting:** 2–3 equivalent phrasings per message type, rotated, so sends are never byte-identical (NTF-R38).
- **Later templates:** Diterima, Menunggu pembayaran (official bank account only, plus "Kencana tidak pernah meminta transfer ke rekening pribadi"), due reminders. See Appendix B.

---

## 9. Recipients, consent, sales CC

### 9.1 Customer recipient resolution (live)
1. `notify_customer_overrides.phone_e164`, if set.
2. `1202.kontak_penerima`: split on `/`, `&` or `,`; take the first number that normalizes to an Indonesian mobile (`@kencana/core normalizeNumber`); keep the rest as fallback.
3. `1055` PIC via `buyer_name`.
4. `1054.phone_number`.
5. None → `unreachable`, flagged to the rep.

Before the first send to a number, the gateway's `/check` runs (WhatsApp `IsOnWhatsApp`). A number that isn't on WhatsApp is marked `undeliverable`.

### 9.2 Guards
- **Shared-number guard:** a number receiving SOs for ≥ 3 different customers in 90 days is held for review.
- **Batching per phone**, not per customer: 98 numbers had ≥ 5 SOs in 60 days.
- Daily cap per phone (default 3); the overflow goes into an end-of-day digest.
- Quiet hours 07:00–20:00 WIB; payment messages 08:00–17:00, never Sundays or holidays.

### 9.3 Consent
- **Implied:** the recipient is on the SO.
- **Explicit:** a rep confirms it in LeadScout.
- **Opt-out:** a "STOP" or "BERHENTI" reply, resolved from LID back to the phone number, takes effect within one dispatch cycle and is permanent until re-consent.
- Consent source and time are stored, in line with Indonesia's PDP Law (UU 27/2022).

### 9.4 Sales CC (D5, D9)
- **Who:** the rep Selaras puts on the SO, `1202.sales_name` (→ `tbl_1130` id; the SO also carries `project_sales_name`). Retail, project, distributor and Mirae make no difference; LeadScout's per-vertical rosters are **not** used.
- **Phone:** Selaras' rep master (`tbl_1130`, 86 reps / 60 active) has **no phone column** (verified), so the number has to come from somewhere:
  - **Preferred:** ask the Selaras vendor to add a WhatsApp number field to *CRM - List Sales* (`tbl_1130`). Then it truly lives in Selaras and LeadScout just mirrors it.
  - **Until then:** one table on `/notify`, `notify_sales_contacts`, lists the active Selaras reps by their Selaras ID with one phone field each. Filled once (60 numbers), and it falls away when Selaras has the field.
- **CC rule:** every customer message is copied to that rep. No phone → no CC, and the rep shows as "CC belum aktif" on `/notify`.
- **Reps see what customers see.** In Phase 1 shadow, only the reps receive messages (§13).

---

## 10. Channel: whatsmeow gateway (`apps/wa-gateway`)

### 10.1 Service
- Go service on Railway, internal networking only.
- Session in Postgres schema `wa_store`, so a redeploy never needs re-pairing.
- One dedicated number (never a rep's, the main sales number, or the Qontak number).
- Pairing by QR or phone-number code, from an admin page that the gateway serves through LeadScout `/notify`.

### 10.2 API (contract fixed now; `GatewayChannel` is built against it)
- `POST /send {to_pn, text, idempotency_key, image_b64?, mime?}` → `{message_id, queued}`. With an image, `text` is its caption; the type is sniffed from the bytes (JPEG/PNG/WebP, ≤ 15 MB).
- `POST /check {pns[]}` → `[{pn, on_whatsapp, jid, lid?}]`
- `GET /health` → `{connected, logged_in, phone_last_seen, queue_depth}`
- `GET /pair` → QR or pairing code (admin)
- Callbacks to `POST {LEADSCOUT}/api/notify/wa-events`:
  - `receipt {message_id, status: server_ack|delivered|read}`
  - `inbound {from_pn|from_lid, text, ts, media?: {mime, data_b64, size}, media_error?}`. Photos in 1:1 chats are downloaded (≤ 15 MB; view-once photos are not kept), and the caption arrives as `text`.
  - `logged_out`, `temporary_ban {expires}`, `disconnected`
- Auth: `x-gateway-secret` both ways.
- The gateway de-duplicates on `idempotency_key` for 7 days.

### 10.3 LID-aware addressing
- WhatsApp is migrating users to LIDs (`…@lid`). For a LID-migrated account, whatsmeow reports the sender as a LID, not a phone number.
- **Outbound:** address by phone number. whatsmeow resolves it through its LID store.
- **Inbound:** resolve LID → phone number from the persisted mapping. If unknown, forward the raw LID and attach it to `notify_contacts.lid` once a later receipt or message reveals the pair.
- LeadScout never assumes a phone number is present on inbound messages.

### 10.4 Operating safely (the controls behind D1)
- **Pacing:** 8–25 s random gap between sends, typing presence first; hourly and daily caps (start at 200/day).
- **Warm-up:** Phase 1 internal traffic, then a gradual customer ramp.
- **Content:** personalised, non-identical; no links in a first message.
- **Opt-out:** STOP honoured instantly.
- **Failure handling:**
  - `logged_out` / `temporary_ban` / 10 minutes disconnected → alert the admin and pause the outbox. Nothing is dropped.
  - The primary phone stays powered and online; a linked device is dropped after prolonged primary inactivity.
  - A standby number is ready to pair.
- **Escape hatch:** the provider-agnostic `Channel` means moving to Cloud API is a new adapter, not a redesign.

### 10.5 Inbound replies

> **Changed by §21.4 (2026-11-23):** replies are classified by an agent (komplain, ubah jadwal, status, dokumen/pembayaran, pesanan, lainnya, ack) and routed to the rep with a summary; the customer gets an automated-service notice plus the rep's contact card. Below is the behaviour built today.
- STOP → opt-out.
- Anything else → forwarded to the SO's rep (WA + LeadScout feed), with at most one auto-reply per 24 h. The auto-reply names the rep and says the message was received and passed on.
- **Admins can answer** from the `/notify` → Pesan tab (2026-11-12, owner decision; see §11). The auto-reply no longer says the number is unmonitored.
- **Photos** (2026-11-12):
  - **Storage:** a customer's photo is stored (`notify_media`, random UUID ids) and shown in the Pesan thread.
  - **Forwarding:** it goes to the SO's rep **as a photo**, with the caption.
  - **Captions aren't keywords:** a photo captioned "STOP" or "BENAR" is a photo, never an opt-out or a grade.
  - **Unreadable photos:** a photo that isn't a real image, is too large, or failed to download is still recorded, and the rep is told it couldn't be forwarded.
- **Future:** an AI reply agent answering "pesanan saya sudah sampai mana?" from `order_events`. It is read-only and hands off to the rep.

---

## 11. Admin surface: `/notify`

**Built ✅**
- **Uji Pipeline:**
  - Inputs: customer test number, sales CC number, sales name, optional SO number with "Muat dari ERP" (4 read-only GETs; the real recipient is shown masked and never messaged), an intro toggle.
  - Three buttons with "Pemicu di sistem live" rule panels.
  - WhatsApp-style preview of the customer message and the sales CC, with status chips.
  - Warnings when a real SO wouldn't trigger a step (e.g. no production request).
- **Konfigurasi:** system number (normalized to E.164), channel mode and health, admin-token field.
- **Riwayat:** ledger with message bodies.

**Built in WP-6 ✅** — tabs Live, Antrian, Shadow, Sales CC, Pelanggan (see §14 WP-6).

**Pengiriman tab ✅ (2026-11-17)** — staff mark each surat jalan **Berangkat** or **Tunda**; see §20.

**Pesan tab ✅ (2026-11-12)** — a WhatsApp-Web-style view of the notification number (`routes/notify-chat.ts`):
- **Conversations:** one per phone number, newest first, searchable by name, number, SO or rep. It shows unread counts (and a badge on the tab), refreshes every 10 s, and marks a conversation read when opened.
- **Thread:** everything sent to that number (notifications, rep copies, [SHADOW], test sends, system and admin replies) and everything received, in time order. Ticks come from the gateway receipts (✓ sent, ✓✓ delivered, blue ✓✓ read).
- **Admin reply,** with guards:
  - admin token required;
  - **only to a number that has written in**, so it is an answer, not a way to message arbitrary numbers;
  - never to an opted-out number;
  - not while the kill switch is on.
  - Every reply is logged in `notify_ledger` as `manual_reply`, with who sent it.
- **Photos:** received photos show in the thread (click to open full size) and as "📷 Foto" in the list. They're served from `GET /api/notify/media/:id` as inert images (`nosniff`, sandboxing CSP).
- **Phone layout:** on a phone, an open conversation fills the screen.

**Access.**
- Today: `NOTIFY_ADMIN_TOKEN` on writes.
- After LeadScout 2.0 Phase A: area `notify-admin` (Admin, Sales Admin, Finance) and read-only `notify-view` (C-Level).
- The token then retires, but stays for the gateway callback.

---

## 12. Security & privacy

- **Secrets:** Selaras key/token, gateway secret and admin token are Railway env only; error paths use `redactSecrets`. The Selaras key pasted in chat on 2026-11-10 should be **rotated**.
- **PII:**
  - Phone numbers are normalized and stored once.
  - The test pipeline cannot message ERP recipients.
  - The sweep and ontology tooling never records PII values.
  - Ledger bodies are redacted at 180 days.
- **Abuse:** rate limit on test sends (30 per 10 min per process). Gateway mode refuses to send without an admin token.
- **Fail-safe:** a stale mirror, unknown term or missing data delays or omits a message. It never produces a wrong one.

---

## 13. Phasing (status and gates)

| Phase | Scope | Gate | Status |
|---|---|---|---|
| **0 — Discovery** | ERP sweep and ontology; field verification; MVP test pipeline (stub) | Signals verified on ≥ 200 SOs | ✅ Done (pipeline committed; deploy + smoke test pending) |
| **1 — Backbone + shadow** (≈ 3 wks) | WP-1…WP-6: mirror key fix and extensions; `order_events` deriver; outbox and dispatcher; wa-gateway with pairing; sales CC mapping. **Live triggers on, but every message goes only to the SO's rep** (shadow), which doubles as number warm-up. Plus the M9 internal delay log | **≥ 99% "benar"** on rep-graded MV1–MV3 over 2 weeks; 0 gateway logouts; < 1% unreachable reps | Built ✅ (WP-0…WP-6); shadow trial not started |
| **2 — Customer MVP** | Customers receive MV1–MV3 and reps get the CC. Pilot **retail** → project → distributor. Pacing, caps, STOP | 0 false messages in the pilot month; opt-out < 3%; WISMO down | — |
| **3 — Close the delivery loop + COD/CBD** | POD source (driver link or `received_date` discipline) → M5; M2b; M1-W nudges and the "CBD menunggu" queue | CBD created→approved median −30% | — |
| **4 — Tempo reminders** | Accurate paid-status feed (Accurate Online API, else daily AR export upload); ladder R1–R5; Finance exclusions | 30 days with 0 reminders to paid invoices | — |
| **5 — Customer surface** | Tokenized tracking page; payment links / VA with auto-confirm; payment-behaviour score → TOP decisions (`1207`); AI reply agent | — | — |

---

## 14. Work packages (Claude Code handoff, Phase 1)

Each WP is independently testable. The order is the dependency order.

- **WP-0. Land the MVP.**
  - ✅ Code committed (`/notify`, `src/notify/*`, `migrateNotify.ts`, 26 tests).
  - Merge, deploy.
  - Set `NOTIFY_ADMIN_TOKEN`.
  - Smoke-test `/notify` with a real SO number.
- **WP-1. Mirror key fix** ✅ (`erp/selarasClient.ts` adapters, `migrateErpStock.ts`, `syncWorker.ts`; tests in `test/soKey.test.ts` and `atp.test.ts`).
  - Map `po_no` on 1202 and 1203; add `po_no` columns; join lines↔header on `po_no`.
  - One-time full re-pull of both tables.
  - Test: fixture rows with `po_no` populate both, and the line→header join is non-null.
  - Must not change ATP results (assert in `atp.test.ts`).
- **WP-2. Mirror extensions + fast lane.** ✅ (`erp/orderTables.ts`, `erp/orderSync.ts`, `db/migrateOrders.ts`, `routes/erp-webhook.ts`; tests in `test/orderLane.test.ts`)
  - `do_header` (1082), `do_line` (1205), `request_produksi` (1236) and `sales` (1130) mirrored with adapters (field names from Appendix A). **Built as a separate order lane, not in `SYNC_TABLES`**: the stock sync's lock, freshness alarm and purge sweep are scoped to stock, and a DO-table outage must not raise stock alarms.
  - 60 s lane for 1202, 1236, 1082 and 1205 (§5.0); 1130 every 30th tick. Own lease, so a second replica can't double-run it. Separate from the 180 s stock sync.
  - An empty cursor starts `ERP_ORDER_BACKFILL_DAYS` (60) back instead of pulling all history (78k DOs, 143k DO lines).
  - `POST /api/erp/webhook` (HMAC-SHA256 of the raw body in `x-selaras-signature`; payload `{table, id, action}` is only a pointer, and the row is re-read from the ERP). 503 until `ERP_WEBHOOK_SECRET` is set.
  - 1202 header columns extended; the first boot re-pulls the header table once to fill them.
  - Cursor on `updated_at`, plus a `created_at` cursor for 1236.
  - Consumers subscribe with `onOrderRows()` and receive the ids written per run (WP-3 hooks in here).
  - **Not done:** contract fixtures from real rows (masked). This needs ERP access; the fixtures in `orderLane.test.ts` follow the verified field names.
- **WP-3. Event deriver** ✅ (`events/derive.ts` pure core, `events/store.ts`, `events/runner.ts`, `db/migrateEvents.ts`, `routes/order-events.ts`; tests in `test/events.test.ts`)
  - After each order-lane batch (poll or webhook), derive `so.created`, `production.requested`, `do.created`, `do.cancelled` from the rows touched; `source` records `erp-mirror` vs `erp-webhook`.
  - `insert … on conflict (event_key) do nothing`. Keys: `so.created:{po_no}`, `production.requested:{so_no}:{wo_no}`, `do.created:{no_sj}`, `do.cancelled:{no_sj}`, `so.late:{po_no}:{earliest passed ETA}`.
  - Pure-function core with tests: replaying the same batch twice yields one event.
  - **Added:** a catch-up sweep every 5 min over mirror rows whose `synced_at` moved, from either sync loop, so events don't depend on a listener having run (and still flow with the lane off). `so.late` runs every 30 min from `v_live_commitments` (ETA passed, balance owed, inside the liveness window).
  - **Added:** rows created more than `EVENTS_HORIZON_DAYS` (60) ago produce no events, so the WP-1 re-pull of 75k historic SOs isn't recorded as news.
  - Payloads carry business facts only, never phone numbers: WP-4 reads the recipient from the mirror at send time.
  - Read-only: `GET /api/orders/events?so_no=&type=&limit=` and `GET /api/orders/sync-status`.
- **WP-4. Rules + outbox + dispatcher** ✅ (`notify/rules.ts` pure policy, `notify/context.ts`, `notify/dispatcher.ts`; tests in `test/dispatcher.test.ts`)
  - Planner: event → outbox rows (customer + sales CC) in `notify_ledger` with `due_at` = hold. One row per (mode, step, subject, role); step 3 is per DO.
  - Recipient resolution (§9.1): override → `kontak_penerima` (split, first Indonesian mobile). **Not yet:** the 1055 PIC / 1054 phone fallbacks (those tables aren't mirrored); a missing number is `unreachable` and the rep's CC says so.
  - Exclusions (§7): related parties (`NOTIFY_EXCLUDE_CUSTOMERS`, whole-word match), direct-ship (`customer_final` ≠ `customer_name`, suppressed until OQ-3), muted overrides, stale events (> 24 h on the ERP clock), and anything before the activation watermark.
  - Dispatcher: claim with `FOR UPDATE SKIP LOCKED` (a crashed claim is reclaimed after its lease); pre-send recheck from the mirror; MV1+MV3 merge in either order; opt-out; shared-number hold (≥ 3 customers in 90 days → `held`); daily cap per phone (overflow waits for tomorrow, no digest yet); sending window 07–20 WIB; staleness and gateway pauses; failed sends retried with backoff (3 attempts).
  - `do.cancelled`: a pending step 3 is cancelled; if the customer was already told, the rep gets a notice and the customer is not re-messaged.
  - Shadow mode sends **every** message only to the rep, prefixed "[SHADOW]", with the live verdict (would send to 0812-****-4455 / no number / opted out / held) and a BENAR/SALAH prompt.
  - Flags: `NOTIFY_LIVE=off|shadow|on` (default off). Any mode change sets the activation watermark to now, starts planning after the newest event, and cancels the previous mode's pending rows.
  - API: `GET/PUT /api/notify/sales-contacts` (rep phones, ahead of the WP-6 table); `/api/notify/config` reports the live mode, since when, and outbox counts; `/api/notify/ledger` filters by mode/status/SO.
  - **Not yet:** anti-fingerprinting variants (NTF-R38), the end-of-day digest, the 180-day body redaction.
- **WP-5. wa-gateway** ✅ (`apps/wa-gateway`, Go 1.26; whatsmeow pinned to the 2026-10-27 commit `1eec113`; deploy notes in `apps/wa-gateway/README.md`)
  - whatsmeow with the Postgres store (schema `wa_store`), the §10.2 API, a **persistent** outbox (`wa_store.wa_outbox`, written before `/send` answers; 7-day idempotency), paced sender (typing first, 8–25 s gap, hourly 40 / daily 200 caps, waits while disconnected), receipts and inbound callbacks, LID resolution (SenderAlt, then the LID store).
  - A number with no LID is looked up once via `IsOnWhatsApp` before failing permanently as `not_on_whatsapp` (whatsmeow returns `ErrRecipientNotOnWhatsApp` since 2026-10-26).
  - Added to the contract: `POST /pair/phone` (link by 8-character code), `GET /healthz` (open liveness), and `status`/`duplicate` in the `/send` answer.
  - LeadScout: `POST /api/notify/wa-events` (receipts → ledger `sent`/`delivered_at`/`read_at`/`failed`; STOP/BERHENTI → opt-out + one confirmation, MULAI → back in; a rep's BENAR/SALAH grades their latest [SHADOW] message; other customer replies → forwarded to the SO's rep + at most one auto-reply per 24 h; logged_out / temporary_ban / disconnected recorded and shown on `/api/notify/config`). Pairing proxy: `GET /api/notify/gateway/pair`, `POST /api/notify/gateway/pair-phone` (admin token).
  - Railway: its own service, Root Directory `apps/wa-gateway`, exactly one replica, private networking only.
  - Verified here: builds, 13 Go tests (race detector, Postgres outbox), and a live boot that reached WhatsApp and produced a pairing QR. **Not verified:** the Docker image build (no Docker daemon here) and an actual paired send (needs the dedicated number, OQ-1).
- **WP-6. `/notify` additions.** ✅ (`public/notify.html` tabs; API in `routes/notify-admin.ts`; tests in `test/notifyAdmin.test.ts` + dispatcher switch tests)
  - **Live:** mode, sending state, channel, gateway state, 7-day counts; a global kill switch (pauses sending, nothing dropped) and per-step on/off (a step that is off is recorded `skipped: milestone_off`); the order lane's cursors and errors. The **mode itself stays the `NOTIFY_LIVE` env var**: switching customers on is a deploy decision, not a click. The switches can only make things safer.
  - **Pairing:** QR rendered server-side as SVG (`qrcode`, no external scripts), auto-refreshing; or an 8-character code by phone number.
  - **Antrian:** pending (send now / cancel), held shared numbers (reviewed → release, sent despite the guard, or cancel), failed / no number, recent; plus incoming replies.
  - **Shadow:** % "benar" against the 99% gate over 14 days, SALAH first; admins can grade too.
  - **Sales CC:** Selaras reps by ID with one phone field each and a CC toggle; "CC belum aktif" count.
  - **Pelanggan:** search customers from SOs, set a replacement number and/or mute, with a reason.
  - Every admin action records who acted (`x-notify-actor`, the name typed on Konfigurasi).

---

## 15. Success metrics

| Metric | Target | Phase |
|---|---|---|
| False-message rate | 0 in shadow and pilot; < 0.1% at scale | 1–2 |
| SOs with a reachable WhatsApp recipient | ≥ 85% | 1–2 |
| Reps with an active CC number | 100% of active reps | 1 |
| ERP movement → message latency | ≤ hold + ~1 min on the 60 s poll; seconds once Selaras webhooks exist | 2 |
| WISMO messages to reps | −50% in 3 months | 2 |
| Opt-out rate | < 3% | 2+ |
| Gateway: bans / logouts recovered | 0 / < 1 h | 1+ |
| CBD created→approved median | −30% | 3 |
| Tempo paid by due date; DSO | +10 pts; −7 days | 4 |

---

## 16. Risks

| Risk | Mitigation |
|---|---|
| Number restricted (unofficial channel) | §10.4 controls; standby number; provider-agnostic channel |
| ERP fields misread or drift | Verified ontology; adapters per table; contract fixtures; shadow grading |
| Mirror key defect produces wrong SO grouping | WP-1 before any live trigger |
| Stale mirror (sync outages have happened) | Dispatcher pauses; no catch-up blast (events > 24 h old → digest line) |
| Wrong or shared recipient | Shared-number guard; first message minimal; consent and STOP |
| Reps feel bypassed | They're CC'd, named as contact, can mute; shadow phase is theirs first |
| Payment message to someone who has paid | Phase 4 gated on a fresh Accurate feed and a pre-send recheck; humans after R3 |
| Single-process timers overloaded | Leasing now; `ROLE=worker` split later |

---

## 17. Open questions

- OQ-1. Which number is the dedicated notification number, which phone holds it (always on), and who holds the standby?
- OQ-2. Can the Selaras vendor add a WhatsApp number to *CRM - List Sales* (`tbl_1130`)? If not, the 60 active reps' numbers are entered once on `/notify`.
- OQ-3. Distributor direct-ship: when `kontak_penerima` is the distributor's end customer, suppress or route to the purchaser? (Rare, but a policy is needed.)
- OQ-4. POD source for "Diterima": driver link, or will logistics start filling `received_date`?
- OQ-5. Accurate edition (Online API vs desktop), and who owns the daily AR export (Phase 4).
- OQ-6. Sender identity: one "Kencana Panelindo" number for all brands, or per brand/entity (Mirae)?
- OQ-7. Will the Selaras vendor add outbound webhooks for `1202`/`1236`/`1082` inserts and updates? (Verified: the API has none today.)

---

## 18. Where this goes (future-proofing map)

Each item is a new consumer of the backbone, not new plumbing.

1. **Order timeline everywhere.** `order_events` powers the customer-360 panel and the F2 tracker's SO/DELIVERED legs (master PRD §11).
2. **Delay log.** `so.late` accumulates the evidence for the ERP-investment business case from Phase 1 onward.
3. **Tracking page.** A tokenized "Lacak pesanan" link in each message; later SJ/invoice download.
4. **AI reply agent** on the notification number, answering status questions from events. Fits the existing MCP tooling.
5. **Payment loop.** Due reminders → payment links / VA → auto-confirmed `payment.received` → payment-behaviour score → evidence for TOP approvals (`1207`). This turns payment terms into a sales weapon instead of a loss reason.
6. **Distributor feed.** Distributors get their own order stream (digest or webhook), supporting the konsinyasi → firm-PO ladder.
7. **Internal alerts.** CBD waiting, approval ageing, stale SOs, stock shortfalls, all on the same outbox.
8. **More producers.** Selaras webhooks, Accurate, the LeadScout F1 production runs: all emit the same event types.

---

## 19. Testing and configuration

Everything needed to configure, deploy, test and operate Phase 1. Setting names are exactly as read by `apps/server/src/config.ts` and `apps/wa-gateway/main.go`.

### 19.1 Configuration: LeadScout (`leadscout` service)

**Channel and access**

| Env | Default | Purpose |
|---|---|---|
| `NOTIFY_CHANNEL` | `stub` | `stub` records messages without sending; `gateway` sends through wa-gateway |
| `WA_GATEWAY_URL` | — | Gateway over private networking, e.g. `http://wa-gateway.railway.internal:8080` |
| `WA_GATEWAY_SECRET` | — | Shared secret, both directions. Must equal the gateway's. **Secret.** |
| `NOTIFY_ADMIN_TOKEN` | — | Required for every `/notify` write (switches, actions, rep phones, overrides, test sends, pairing). Gateway mode refuses test sends without it. **Secret.** |
| `NOTIFY_TEST_SENDS_PER_10MIN` | 30 | Rate limit on the Uji Pipeline tab |

**Live triggers**

| Env | Default | Purpose |
|---|---|---|
| `NOTIFY_LIVE` | `off` | `off`: record events, send nothing. `shadow`: everything goes only to the SO's rep, marked [SHADOW]. `on`: customers plus the rep CC. **Any change starts afresh from that moment**: earlier events are never sent, and pending rows of the old mode are cancelled. |
| `NOTIFY_DISPATCH_INTERVAL_MS` | 15000 | Dispatcher tick; up to 20 messages per tick |
| `NOTIFY_HOLD_MV1_MIN` / `_MV3_MIN` | 10 / 0 | Hold before sending, per step (`_MV2_MIN` is gone with production, §21.2) |
| `NOTIFY_HOLD_DEPARTED_MIN` | 2 | Hold on "sedang dikirim" after the factory presses "Sudah dikirim", so a wrong tap can be undone on /kirim (§22) |
| `ANTHROPIC_API_KEY` | — | The reply agent's model key (§21.4). Without it, replies are forwarded as before. **Secret.** |
| `NOTIFY_REPLY_MODEL` | `claude-haiku-5-5` | Model for the reply agent: small and fast by owner decision |
| `NOTIFY_SEND_FROM_HOUR` / `NOTIFY_SEND_UNTIL_HOUR` | 7 / 20 | Sending window, WIB. Outside it, messages wait. |
| `NOTIFY_DAILY_CAP_PER_PHONE` | 3 | Order messages per customer number per WIB day; the rest wait for tomorrow |
| `NOTIFY_MAX_EVENT_AGE_HOURS` | 24 | Movements older than this are skipped (no catch-up blast after an outage) |
| `NOTIFY_EXCLUDE_CUSTOMERS` | `Anugerah Kencana Panelindo,KMI,Kencana SY Build` | Never messaged; whole-word, case-insensitive |
| `NOTIFY_SHARED_NUMBER_CUSTOMERS` | 3 | A number on SOs of this many customers (90 days) is held for review |

**Order lane, webhook and events**

| Env | Default | Purpose |
|---|---|---|
| `ERP_FAST_POLL_MS` | 60000 | Order lane tick for 1202/1236/1082/1205. `0` turns the lane off; the webhook still works. |
| `ERP_ORDER_SLOW_EVERY_TICKS` | 30 | The rep list (1130) is read every Nth tick |
| `ERP_ORDER_BACKFILL_DAYS` | 60 | Where an empty cursor starts |
| `ERP_ORDER_PAGE_SIZE` / `ERP_ORDER_MAX_PAGES_PER_TICK` | 500 / 20 | Paging per table per tick |
| `ERP_WEBHOOK_SECRET` | — | HMAC key for `POST /api/erp/webhook`. Empty means the webhook answers 503. **Secret.** |
| `EVENTS_SWEEP_MS` | 300000 | Catch-up sweep over mirror rows that changed; `0` turns the timer off |
| `EVENTS_LATE_SWEEP_MINUTES` | 30 | How often `so.late` is checked |
| `EVENTS_HORIZON_DAYS` | 60 | Orders created earlier produce no events |
| `DATABASE_URL`, `SELARAS_*` | existing | Shared with the rest of LeadScout |

**Set on `/notify`, stored in the database (no redeploy)**

| Where | What |
|---|---|
| Konfigurasi | System number (shown as sender); your name (recorded on every admin action) |
| Live | Kill switch; per-step on/off; pairing |
| Sales CC | Each rep's WhatsApp number (by Selaras rep ID) and CC on/off |
| Pelanggan | Per-customer replacement number and/or mute, with a reason |

### 19.2 Configuration: wa-gateway (`wa-gateway` service)

| Env | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | — | The same Postgres. The gateway uses schema `wa_store`. |
| `WA_GATEWAY_SECRET` | — | 16+ characters; same value as LeadScout. **Secret.** |
| `LEADSCOUT_EVENTS_URL` | — | `http://<leadscout>.railway.internal:<port>/api/notify/wa-events`. Without it, receipts and replies don't reach LeadScout. |
| `PORT` | 8080 | |
| `WA_MIN_GAP_S` / `WA_MAX_GAP_S` | 8 / 25 | Random gap between sends |
| `WA_HOURLY_CAP` / `WA_DAILY_CAP` | 40 / 200 | Raise slowly after the shadow weeks |

Railway: Root Directory `apps/wa-gateway`, **exactly one replica**, no public domain. `apps/wa-gateway/railway.toml` sets the Dockerfile build and the `/healthz` health check.

### 19.3 Settings per stage

| Stage | LeadScout | Gateway |
|---|---|---|
| **Today (merged, nothing sent)** | `NOTIFY_LIVE=off` (default). Set `NOTIFY_ADMIN_TOKEN`. Order lane and events run if Selaras credentials exist; set `ERP_FAST_POLL_MS=0` to hold the lane off. | not deployed |
| **Pairing** | `NOTIFY_CHANNEL=gateway`, `WA_GATEWAY_URL`, `WA_GATEWAY_SECRET`. Still `NOTIFY_LIVE=off`. | deployed, pair on the Live tab |
| **Shadow (Phase 1 gate)** | `NOTIFY_LIVE=shadow`; rep numbers filled on Sales CC | default caps |
| **Customer pilot (Phase 2)** | `NOTIFY_LIVE=on` only after the gate (§19.6) | raise caps gradually |

### 19.4 Deploy order

1. **Merge and deploy LeadScout.** Migrations run on boot and are all additive.
   - The first boot resets the `so_header` / `so_line` sync cursors once, to fill `po_no` and the recipient fields. Expect one full re-download of those two tables. During it, older SO lines still show a blank customer; reserved quantities stay correct.
   - Set `NOTIFY_ADMIN_TOKEN`.
2. **Check that orders are flowing.** `GET /api/orders/sync-status` should show the order-lane tables with a recent `last_ok_at`. Event counts should grow within minutes of new SOs/DOs, as shown by `GET /api/orders/events?limit=20`.
3. **Deploy wa-gateway** (§19.2), then set the channel variables on LeadScout.
4. **Link the number** in `/notify` → **Konfigurasi**:
   - Enter the admin token and your name.
   - Save the dedicated number as **Nomor sistem**, then press **Minta kode tautan**.
   - On that phone: WhatsApp → Linked devices → Link a device → *Link with phone number instead*, then type the code. **Pakai kode QR** is the alternative.
   - The card turns to ✅ when linked. Linking works as soon as `WA_GATEWAY_URL` / `WA_GATEWAY_SECRET` are set, independent of `NOTIFY_CHANNEL`.
5. **Fill rep numbers** on Sales CC, at least for the reps on the most active SOs.
6. **Set `NOTIFY_LIVE=shadow`.** From that moment, new movements reach reps as [SHADOW] messages.

### 19.5 Automated tests

| Suite | Command | Needs |
|---|---|---|
| LeadScout, no database | `pnpm -r --filter @kencana/core build`, then `cd apps/server && npx vitest run` | Node 20, pnpm |
| LeadScout, full | the same, with `DATABASE_URL=postgres://…` pointing at a **throwaway** database | Postgres 16 |
| Gateway | `cd apps/wa-gateway && go test -race ./...`; add `DATABASE_URL=…?sslmode=disable` for the Postgres outbox test | Go 1.26 (downloaded automatically by `GOTOOLCHAIN=auto`) |

**Throwaway database**, for example:

```bash
initdb -D /tmp/pg -A trust && pg_ctl -D /tmp/pg -o "-p 55432" start && createdb -p 55432 leadscout_test
DATABASE_URL=postgres://$USER@localhost:55432/leadscout_test npx vitest run
```

**What they cover:**

| File | Covers |
|---|---|
| `notify.test.ts` | Message wording; test pipeline; gateway adapter |
| `soKey.test.ts` | WP-1 `po_no` join; duplicate headers; one-time re-pull |
| `orderLane.test.ts` | Order lane: cursors, paging, failure isolation, lease, deleted rows; webhook (HMAC, re-read) |
| `events.test.ts` | Each event rule, replay-safety, horizon, sweep, `so.late`, poll vs. webhook source |
| `dispatchMarks.test.ts` | Wording (departed with plate/driver, 08:00 notice, delayed with/without date, earlier, never-told, pickup, reminder); §22 factory button: plate normalized and required, once per DO, no CC; not before the delivery date (refused and not listed), pickups / cancelled refused, late ones listed; undo within the hold cancels and can be re-pressed, undo after sending refused; XTable vehicle/driver edits send nothing (`source_retired`); a press held overnight still goes next morning, older dropped; factory PIN unset / wrong / right; 08:00 notice once, skipped if departed / moved / on hold; Tunda with CC; latest mark wins; a mark replaces an unsent step 1; undo before/after sending; XTable `sj_date` edit (and one matching a Tunda ignored, sweep idempotent); 13:00 reminder to Sales Admin and warehouse; §21.5 holds: MV3 waits, closed by Tunda / XTable edit / "Tetap sesuai jadwal" / cancelled DO, departure not held, 16:00 reminder timing, re-issued DO wording |
| `replyAgent.test.ts` | §21.4: sanitizing the model's answer; picking the DO; customer notice and rep message wording; the 90 s burst wait and one call per burst (context: thread, open orders, never the number); one fixture per category (rep header, escalation for komplain, Sales Admin for ubah_jadwal, notice + card); photos forwarded as photos; ack logged only; 24 h window with the komplain/ubah_jadwal override; hold opened; fail-open; no rep → Sales Admin, no card; agent off = forward as before; Pesan chip and Ditangani |
| `dispatcher.test.ts` | On / shadow / off; merge; DO cancelled before and after sending; unreachable; opt-out; shared number; exclusions; window; daily cap; stale events; mode change; retries; pause; kill switch; step off; release |
| `waEvents.test.ts` | Receipts; STOP/MULAI; LID learning; shadow grading; reply forwarding; gateway state; pairing proxy; inbound photos (stored with the sniffed type, forwarded to the rep as a photo, dedupe on retry, "STOP" caption ignored, fake images refused) |
| `notifyAdmin.test.ts` | Switches; outbox actions; overrides; shadow summary; pairing QR |
| `notifyChat.test.ts` | Pesan tab: list, unread/read, search, thread order, reply and its guards (token, never wrote in, opted out, kill switch); photos in list/thread; media route (type, headers, bad/unknown ids) |
| `atp.test.ts` | Includes an assertion that the WP-1 re-keying leaves ATP unchanged |
| `apps/wa-gateway` | API auth and validation; idempotency; pacing; caps; retries; `not_on_whatsapp`; inbound filtering (text and photos); image sends; contact cards (vCard with `waid`, escaping, validation, sent as a card); callbacks; Postgres outbox incl. images |

**Isolation rules, for anyone adding tests:**
- Database suites run in parallel on one database, so every suite prefixes its rows (`wp4disp`, `wp5in`, …) and deletes only its own.
- Suites that change `notify_settings` hold `test/helpers/settingsLock.ts` for their whole run.
- `events.test.ts` sweeps the whole mirror, so other suites' orders become events. Dispatcher tests use a large batch so that doesn't push their own rows to a second tick.

- Before merging, run the suite once against a **freshly created** database as well as a long-lived one. Row order and first-time migrations differ. The dispatcher's processing-order bug (fixed in `6d7d707`) failed only on a fresh database.

Last full run (2026-12-04, §22): 658 passed on fresh and long-lived databases (Postgres 16); /kirim driven in a phone browser (Playwright). Earlier run (2026-11-23): 652 passed on fresh and long-lived databases (Postgres 16); 259 passed without a database; 18 gateway tests passed with the race detector (Postgres outbox included). The reply agent's real model call was not exercised (no API key in the test environment); its JSON schema was checked.

### 19.6 Manual checks

**After each deploy (stub channel):**
1. `/notify` → Uji Pipeline: send each step to your own number with a real SO number ("Muat dari ERP"). Check the wording and the masked recipient.
2. `/notify` → Live: the mode shows OFF and the order-lane table has recent "Terakhir OK" times.

**After pairing (gateway channel, still `off`):**
1. Uji Pipeline to your own phone: the message arrives with "typing…" first.
2. Riwayat shows `queued`, then `sent` once the gateway has sent it (delivery and read times are recorded on the row).
3. Reply **STOP**: you get the confirmation, and Antrian → Balasan masuk shows `opted_out`. Reply **MULAI** to undo it.

**Shadow trial (two weeks):**
- **Every morning:** logistics marks today's surat jalan on the Pengiriman tab (Berangkat / Tunda). In shadow mode the rep receives the would-be message, so the habit and the wording are both tested before customers see it.
- **Daily:** Antrian → Ditahan (review shared numbers: release or cancel) and Gagal / tanpa nomor (fix numbers in Selaras, or set an override on Pelanggan).
- Reps grade by replying **BENAR** / **SALAH** + reason. The Shadow tab shows % benar against the 99% gate, SALAH first.

**Go-live checklist (Phase 1 → 2):**
- [ ] ≥ 99% "benar" over 14 days, with most messages graded
- [ ] 0 gateway `logged_out` / `temporary_ban` in the period (gateway logs; Live → Gateway shows only the latest state)
- [ ] < 1% unreachable reps (Sales CC: no "CC belum aktif" among active reps)
- [ ] OQ-1 standby number paired-ready; OQ-3 policy decided
- [ ] Then set `NOTIFY_LIVE=on`. Note: staging the pilot by segment (retail → project → distributor, §13) is **not built**; `on` applies to every customer that passes the rules.

### 19.7 Troubleshooting

| You see | Meaning | Do |
|---|---|---|
| Log `dispatch paused: erp_not_configured` | No Selaras base URL | Set `SELARAS_*` |
| `mirror_stale` | Order lane (or the stock sync, if the lane is off) has no success within 3 intervals | Check Live → Sinkron ERP errors; messages wait, none are dropped |
| `gateway_disconnected` | Gateway up but not connected or logged in | Live → pairing card; check the primary phone is on |
| `kill_switch` | Someone stopped sending | Live → Saklar; "Terakhir diubah" says who |
| Row `unreachable` / `rep_no_phone` | No WhatsApp number on the SO / rep has no number | Fix `kontak_penerima` in Selaras, or add an override / rep number |
| Row `held: shared_number` | Number used by ≥ 3 customers | Antrian → Ditahan: release after checking, or cancel |
| Row `skipped: stale_event` | The movement is more than 24 h old when detected | Expected after an outage |
| Receipt `failed: not_on_whatsapp` | The number has no WhatsApp | Override with a WhatsApp number |
| "📷 Foto tidak dapat ditampilkan" in Pesan | The photo was over 15 MB, failed to download from WhatsApp, or wasn't a real image | Ask the customer to resend; the rep was told |
| Nothing planned after switching mode | By design: a new mode starts from now | Wait for the next ERP movement |
| Pengiriman: "Pesan tidak dikirim: diganti tanda yang lebih baru" | A newer mark on the same DO replaced it before sending (`superseded`) | Expected; only the latest mark is sent |
| Pengiriman: `stale_departure` | A Berangkat message was still waiting at the end of its day (gateway down, quiet hours, daily cap) | Nothing to do; "sedang dalam perjalanan" would no longer be true |
| Pengiriman: "Dicatat saja" | Berangkat was marked after the delivery day | By design: recorded, the customer is not messaged |
| Reminder not received | Reminders follow the live mode (none when `off`), go once per WIB day, and only to the numbers set | Check Konfigurasi → Pengiriman & balasan |
| Step-1 delivery row `pending`, deferred `awaiting_confirmation` | The SO's confirmation (step 0) is still waiting (hold / window / cap) | Expected: it follows 60 s after the confirmation |
| Step-1 delivery row deferred `reschedule_hold` | The customer asked to move this DO (§21.5) | Change the date in XTable, Tunda, or "Tetap sesuai jadwal" in Pesan |
| Departure row `skipped: backfill` / `source_off` | Vehicle / driver filled after the delivery day / XTable source switched off | By design |
| 08:00 row `cancelled: date_moved` / `already_departed` / `reschedule_hold` | Re-checked at send time | By design |
| Pesan: "Agen tidak tersedia" / case `fallback` | The model call failed or timed out; the originals were forwarded as `lainnya` | Check `ANTHROPIC_API_KEY`; nothing was lost |
| Pesan: inbound "Menunggu agen…" for minutes | The agent waits until the conversation is quiet for the debounce (90 s); a worker that died gives the rows back after 5 min | Check the agent is on and the key is set |

---

## 20. Dispatch: "Barang dikirim" and "Jadwal berubah" (built 2026-11-17)

> **Changed by §21.3 / §21.5 (2026-11-23):** the Berangkat button is removed; "sedang dikirim" is triggered by the warehouse filling `no_kendaraan` / `driver` / `delivery_date` on the DO in XTable. Tunda stays as the reschedule fallback.

**Why.** At the factory, *dijadwalkan* (scheduled) and *dikirimkan* (sent) are two phases. The schedule can be set any time; whether the truck actually goes, and when, is only known on the morning of the delivery. MV3 covers the first phase. Customers also need to hear when the goods leave, and when a delivery slips.

**What the ERP can and cannot tell us** (production mirror, 17 Nov 2026, counts only, via `GET /api/orders/do-timing`):

| Question | Finding | Consequence |
|---|---|---|
| When is the DO created? | The day before `sj_date` for 90%, two days before for 8% | MV3 already arrives the day before; it is the plan, not the departure |
| Does `sj_date` move when a delivery slips? | **0 edits** across ~3,000 DOs tracked since 12 Nov | No ERP signal for same-day delays |
| Is `print_status = Printed` the departure? | Set mostly **13:00–15:00 the day before**; **35%** of past DOs never become Printed | No: it means "surat jalan prepared", and it is missing for a third |
| `delivery_date`, `driver`, `no_kendaraan`, `received_date` | Always empty | No |
| SO `estimate_delivery` as the schedule? | Equals the order date on **99%** of SOs | A default, not a promise; not used |
| Cancel + re-issue | 22 DOs cancelled since September; 9 replaced by a later DO | Rare; already handled by `do.cancelled` + a new MV3 |

**Decision (owner, 2026-11-17).** Staff confirm the departure in LeadScout. An unmarked delivery never messages the customer; staff get an afternoon reminder instead.

**How it works.**
- **Pengiriman tab** (`/notify`): today's deliveries (pickups excluded), with customer, address, rep and whether MV3 reached the customer. Also: unmarked from the 3 previous days, delayed without a date, and tomorrow (a delay known the evening before can be marked ahead). Buttons per row: **Berangkat**, **Tunda…** (new date, or "tanggal belum pasti"), **Batalkan tanda**. Bulk "Tandai terpilih Berangkat". The tab badge counts unmarked deliveries.
- **Marks → events.** Each mark is a row in `notify_dispatch_marks` (append-only, who and when) and updates `notify_dispatch` (current state per DO: the date the customer was last given, or "belum pasti", and whether it departed). It inserts an `order_events` row with source `manual`: `do.departed` or `do.rescheduled`. The planner turns those into MV5 / MV4 like any other event, so shadow mode, the outbox, exclusions, opt-outs, the sending window and the daily cap all apply unchanged.
- **Selaras edits.** The event sweep compares each upcoming DO's `sj_date` with the last date it saw (first: the `do.created` payload). A change becomes a `rescheduled` mark from source `selaras`. An edit to the date staff already gave the customer changes nothing.

**Rules.**
- **Berangkat** only on or after the delivery day. Marked on the day → message. Marked after the day → recorded only ("Dicatat saja"). A Berangkat message still unsent at the end of its WIB day is dropped (`stale_departure`): "sedang dalam perjalanan hari ini" would be false tomorrow.
- **Tunda**: a new date from tomorrow on, or no date. On the new date the DO is due again and needs a fresh Berangkat. A date in the past by send time is dropped (`stale_change`).
- **Only the latest mark is sent.** A mark undone or replaced before sending is cancelled (`superseded` / `undone`).
- **MV3 gives way.** If a mark is made before the MV3 message went out, MV3 is cancelled and the mark's message carries the full delivery details (for MV4: "Jadwal pengiriman … sudah ditetapkan", not "tertunda").
- **Undo** ("Batalkan tanda") restores the previous state, only while the message has not started sending. Selaras marks cannot be undone.
- **Rep CC:** yes for MV4 (reps should know about delays); **no for MV5**: a copy of every departure, every morning, would bury the CCs that need attention. Reps see departures in Pesan and Riwayat.
- **DO cancelled** in Selaras: pending MV4/MV5 rows are cancelled with MV3 (`do_cancelled`).
- **Reminder:** once per WIB day at `dispatch_remind_hour` (default 13:00, set in Konfigurasi → Pengingat pengiriman, or off). It lists today's deliveries with no Berangkat or Tunda mark. Each rep gets their own deliveries; the logistics/admin numbers set there get the full list. The customer gets nothing. It follows the live mode (`[SHADOW]` prefix in shadow, nothing when `off`).

**Volume.** About 35 deliveries a day (76% of ~1,400 DOs a month). MV5 adds roughly one customer message per delivery, sent in the morning and paced by the gateway (40/hour cap), so the last departures of a busy morning can reach customers up to an hour later. MV4 is rare.

**Not built.** Driver links or photos as proof of delivery (M5, Phase 3). Marking from WhatsApp (e.g. "KIRIM DO-13222" to the system number); the owner chose the LeadScout tab for now. Free-text delay reasons to customers (left out on purpose: no unreviewed text reaches customers).

---

## 21. Owner review 2026-11-23: confirm on approval, two-step delivery from XTable, no production, issue routing, reschedule requests (built 2026-11-23, §21.7)

Five changes from the owner's review. Each one says what main does today (HEAD `8cab0ef`) and what changes.

### 21.1 The first message goes out on Finance approval, not on SO creation

**Today.** `events/derive.ts` emits `so.created` when a new SO header (`po_no`) appears, not cancelled. The customer is messaged before Finance has looked at the order.

**Change.** Replace `so.created` with `so.confirmed`. Key `so.confirmed:{po_no}`. It fires on whichever of these comes first:

| # | Condition (mirror `erp_so_header` / `erp_do_header`) | Why |
|---|---|---|
| a | `approval_new` becomes **Approved** ("Approval Finance", `tbl_1203.approval` at line level) | The normal path. Finance has released the order. |
| b | A live DO (1082/1205) appears for the SO while `approval_new` is still not Approved | Approval is not reliably recorded: in the sweep, **164 CBD SOs shipped while still "Waiting"**. Without this fallback those customers would get "dijadwalkan kirim" with no confirmation first. |

Rules:
- Cancelled SOs never fire. SOs whose header predates the switch-over never fire (same baseline guard as today).
- If the ledger already holds a `so_received` row for the `po_no` (sent under the old trigger), do not send again.
- When (b) fires, the confirmation is due before the MV3 message for the same SO: set MV3 `due_at` ≥ confirmation `due_at` + 60 s. The dispatcher already processes in due order (`6d7d707`).
- The milestone id stays `so_received`, so live switches, ledger history and shadow grades carry over. Only the trigger and the template change.

**What "approved" means.** Payment status is not in Selaras (it lives in Accurate). The owner confirms that Finance approval is the right "cleared" point for every term (D10):

| Term | Share of SOs | What approval means |
|---|---|---|
| CBD | ~66% | Finance has checked the payment |
| COD | ~13% | Released to ship; paid on delivery |
| Tempo | ~21% | Credit limit cleared; invoice due `sj_date + top_days` |

All three get the message on approval. The wording still says *dikonfirmasi dan sedang diproses*, never *pembayaran diterima*, because COD and Tempo have not paid yet.

**Template (`so_received`).** Customer name (existing `greeting(ctx)`), SO number, the **full** item list, and assurance. Show up to 15 lines, then "+N item lainnya". Today `formatItems` stops at 3.

```
Halo Bapak/Ibu {nama_customer},

Pesanan Anda nomor *{po_no}* sudah kami konfirmasi dan saat ini sedang kami proses.

Item yang dipesan:
1. {produk} {tebal} {warna}, {qty} lembar
2. …

Kami akan mengabari Anda kembali saat jadwal pengiriman sudah ditetapkan.
```

Use the item naming already in `messages.ts`, including the thickness-swap correction from CLAUDE.md.

### 21.2 Production is removed

Customers do not need to know when goods are being produced (it applies to ~4% of SOs anyway). Turning the switch off is not enough, because someone could switch it back on. Remove it:
- `production.requested` from `derive.ts`
- the `production_started` mapping in `rules.ts`
- the template in `messages.ts`
- the "Produksi dimulai" button on the test pipeline
- the switch in `milestones_enabled`

`erp_request_produksi` stays mirrored for internal use. Old ledger rows stay as history.

### 21.3 Delivery is two steps, both from XTable

> **Superseded 2026-12-04 by §22:** step 2 now comes only from the factory's "Sudah dikirim" button on /kirim; the XTable fields and the 08:00 interim no longer send. Step 1 and "Jadwal berubah" are unchanged.

**What XTable has, and what it lacks.** A full re-check of all 165 tables (2026-11-23) found no departure signal anywhere:

| Where | What it shows |
|---|---|
| 1082 `sj_date` ("Do Date") | The **scheduled** date. Date only, no time. Set when the DO is created (the day before in 90%, two days before in 9%). Never edited afterwards: 0 edits across ~3,000 DOs, 12–17 Nov. |
| 1082 `tanggal_spb` / `do_created_at` | Same as `sj_date` in 99.9% / the time the DO was made |
| 1082 `print_status` | The surat jalan was printed, mostly 13:00–15:00 the day **before**. 35% are never marked Printed. |
| 1082 `delivery_date`, `received_date`, `driver`, `no_kendaraan` | **Never filled (0%)** |
| 1205 DO lines, 1179 FG Out mutations | Auto-inserted when the DO is created |
| 1307/1308, 1338, 1277, 1310/1311 | Abandoned (≤ 15 rows, last used 2020–2021) |
| 1203 `estimate_delivery` | Equals the order date on 99% of SOs; not a promise |

**Decision.** "Sedang dikirim" must come from XTable, not from a button in LeadScout. The fields for it already exist on the DO header and are unused. The **warehouse or gate security fills `no_kendaraan` and `driver` (and `delivery_date`) on the DO when the truck leaves.** This is a process change at Kencana, not a Selaras development.

| Step | Trigger (XTable) | Kencana truck or hired ekspedisi (~76% of lembar) | Customer collects (~24%) |
|---|---|---|---|
| **1 · Dijadwalkan** (MV3) | A live DO appears; date = `sj_date` | "Pesanan *{so}* dijadwalkan kirim pada {Hari, tgl}." | "Pesanan *{so}* siap diambil mulai {tgl}." |
| **2 · Sedang dikirim** (MV5) | On a live, `di Antar` DO, `no_kendaraan`, `driver` or `delivery_date` goes from empty to filled | "Pesanan *{so}* sedang dalam perjalanan ke alamat Anda. Kendaraan: {no_kendaraan} · Sopir: {driver}" (each part only if filled) | No message; the customer is the one moving the goods |
| Jadwal berubah (MV4) | `sj_date` changes in XTable, or the Tunda fallback (§21.5) | "Jadwal pengiriman pesanan *{so}* berubah ke {tgl}." | Same |

**Rules for step 2:**
- Event `do.departed`, key `do.departed:{do_id}`. It fires once per DO; later edits to the same fields do not resend.
- If the fields are filled after the delivery day (backfill), record the event and send nothing, like §20's "Dicatat saja".
- A cancelled DO never fires.
- If step 2 has not fired by 13:00 WIB on `sj_date`, the existing §20 reminder goes to Sales Admin and the warehouse contact. The customer gets nothing.

**Interim, until the warehouse habit sticks.** Konfigurasi gets a setting "Sumber *Sedang dikirim*":
- `xtable` (target): step 2 as above.
- `pagi_hari_h` (interim): at 08:00 WIB on `sj_date`, send *"Pesanan *{so}* dijadwalkan dikirim hari ini."* This never claims the truck has left. It is skipped when the DO is cancelled, when `sj_date` has moved, or when a reschedule hold is open (§21.5).
- Both can run together during the switch-over. If step 2 fires before 08:00, the morning message is skipped.

**Build changes:**
- Mirror `driver`, `no_kendaraan`, `delivery_date` (and `received_date`, for a future "diterima") on `erp_do_header`, with an additive migration. Update the "not mirrored" note in `erp/orderTables.ts` and the dead-field lists in CLAUDE.md and the ontology: they become "filled from {go-live date}".
- **Remove the Berangkat button** from the Pengiriman tab. Keep Tunda as the reschedule fallback (§21.5). Keep old `dispatch_marks` rows as history.
- Pengiriman tab and test pipeline labels: "1 · Dijadwalkan", "2 · Sedang dikirim", "Jadwal berubah".

**To verify on one test DO before building (owner):**
1. The warehouse/security role can edit `no_kendaraan`, `driver` and `delivery_date` after the DO is printed.
2. That edit bumps 1082 `updated_at`, so the 60 s order lane picks it up.
3. Whether `delivery_date` stores a time or a date only.

### 21.4 Customer issues go to the sales rep, sorted by an agent

**Today (`notify/inbound.ts`):**
- STOP/MULAI are handled.
- Every other customer message is forwarded raw to the SO's rep.
- The customer gets one text auto-reply per 24 h naming the rep.
- Nothing tells a complaint apart from a "terima kasih".

**New flow:**

1. **Collect.** Store inbound text and photos as today (Pesan tab). Wait **90 s** after the last message in the conversation before acting, because customers send bursts.
2. **Classify.** One model call on the burst, plus:
   - the last 10 messages of the thread;
   - the context of the customer's open SOs and DOs (number, items, last milestone, `sj_date`).

   The model returns strict JSON: `{category, urgency, so_no, do_no, requested_date, summary, needs_human}`. The summary is 2–3 sentences in Indonesian. Use a small, fast model; the API key goes in Railway env only. Send only this conversation's data.

   | Category | Examples | Rep notified | Auto-reply to customer |
   |---|---|---|---|
   | `komplain` | Damaged or scratched panels, wrong colour/thickness/qty, shortage, late delivery, quality | Yes, 🔴 **KOMPLAIN**; also the complaint escalation number if set | Yes, plus a complaint line |
   | `ubah_jadwal` | "Bisa diundur ke Kamis?", "jangan kirim besok", "minta dimajukan" | Yes, 🟠 **UBAH JADWAL**; also Sales Admin. Opens a hold (§21.5) | Yes, plus a reschedule line |
   | `status` | "Kapan dikirim?", "sudah sampai mana?" | Yes | Yes |
   | `dokumen_pembayaran` | Invoice, faktur pajak, bank details, sends proof of transfer | Yes | Yes |
   | `pesanan` | Reorder, change qty or address, ask for a quote | Yes, 🟢 sales opportunity | Yes |
   | `lainnya` | Anything else that needs a person | Yes | Yes |
   | `ack` | "Ok", "terima kasih", 👍, stickers | **No** (logged in Pesan only) | No |

3. **Customer reply.** At most once per conversation per 24 h. A `komplain` or `ubah_jadwal` always gets one, even inside the 24 h window. Two messages:
   - Text:
     > Terima kasih, pesan Anda sudah kami terima. Nomor ini adalah **layanan otomatis** PT Kencana Panelindo dan tidak dipantau langsung. Pesan Anda sudah kami teruskan ke **{rep}**, sales yang menangani pesanan Anda. Silakan hubungi beliau melalui kontak berikut.

     For `komplain`, add: *Keluhan Anda sudah kami catat dan akan segera ditindaklanjuti.*
     For `ubah_jadwal`, add: *Permintaan perubahan jadwal Anda sudah kami teruskan dan akan dikonfirmasi oleh sales kami.*
   - The rep's **contact card** (vCard), so the customer can tap it and chat with the rep.

4. **Rep message.** One message from the notification number to the rep:
   ```
   🔴 KOMPLAIN · {customer} ({nomor}) · SO {po_no}
   Ringkasan: {summary}
   Pesan asli di bawah ini. Mohon hubungi pelanggan langsung.
   ```
   For `ubah_jadwal` the header also carries `DO {no_sj} · jadwal sekarang {sj_date} · diminta {requested_date or "tidak disebut"}`. Then the customer's original messages, verbatim (photos as photos, as today).

5. **Fallbacks.**
   - No rep number mapped: route to the Sales Admin number in Konfigurasi.
   - Classifier error or timeout: treat as `lainnya` and forward. Fail open to a human; never silently drop.
   - The agent **never answers the customer's question itself** and never agrees to anything (no dates, prices, promises or schedule changes). It only routes.

6. **Pesan tab.** Show a category chip and the summary on each conversation, and add a **Ditangani** toggle so the admin can see which complaints and requests are still open.

7. **Config (Konfigurasi):**
   - Sales Admin number (fallback and reschedule CC);
   - complaint escalation number (optional, e.g. sales supervisor);
   - warehouse contact (for the step-2 reminder);
   - debounce seconds;
   - classifier on/off. Off = today's behaviour.

**Gateway change (`apps/wa-gateway`).** `POST /send` gains an optional `contact: {name, phone}`. The gateway builds a vCard 3.0 with a `waid` field (`TEL;type=CELL;waid=628…:+62 8…`) and sends it as a whatsmeow `ContactMessage`. It keeps the same idempotency, outbox and receipts. The `Channel` interface and the stub channel get a matching `sendContact`. Test: a card round-trips in the stub and the vCard parses.

The rep's card comes from `notify_sales_contacts` (Selaras `sales_name` → WA number), the same source as the rep CC.

### 21.5 The customer asks to change the delivery date

A DO exists (step 1 has gone out) and the customer writes in asking to move the date.

1. **Route.** The agent classifies it as `ubah_jadwal` and matches the DO: the one named, else the customer's next undelivered DO. The customer gets the automated reply with the reschedule line and the rep's card. The rep and Sales Admin get the 🟠 message (§21.4).
2. **Hold.** Open a hold on that DO in a new table `notify_do_holds` (`do_id`, `reason`, `requested_date`, `opened_at`, `resolved_at`, `resolved_by`, `resolution`). While it is open:
   - the 08:00 "dijadwalkan dikirim hari ini" message (§21.3 interim) is not sent;
   - any not-yet-sent MV3 for that DO waits.

   Step 2 (`do.departed`) is **not** held: if the warehouse fills the plate number, the truck has left, and the customer is told so.
3. **Record the new date. XTable stays the source of truth.**
   - **Preferred:** Sales Admin edits `sj_date` on the DO in XTable. LeadScout sees the change on the next 60 s poll and sends MV4 "Jadwal pengiriman pesanan *{so}* berubah ke {tgl}". That message is the customer's confirmation. The hold closes (`resolution = 'sj_date_changed'`) and the morning-of message moves to the new date.
   - **Fallback, if `sj_date` cannot be edited once the DO is printed:** staff tap **Tunda** on the Pengiriman tab and enter the new date. MV4 goes out the same way (`resolution = 'tunda'`). LeadScout then uses the Tunda date as the effective date for that DO.
   - **Request declined, date unchanged:** the rep sets "Tetap sesuai jadwal" on the conversation in Pesan. The hold closes (`resolution = 'kept'`). The rep tells the customer directly; the system sends nothing.
   - **DO cancelled:** the hold closes (`resolution = 'do_cancelled'`).
4. **Cancel and re-issue.** If the DO is cancelled and a new DO for the same SO appears within 7 days (rare: 22 cancelled since September, 9 re-issued), the new DO's MV3 uses the "jadwal berubah ke {tgl}" wording, not a fresh "dijadwalkan", so the customer sees one consistent story.
5. **If nobody acts.** At 16:00 WIB the day before the current `sj_date`, or at once if the request arrives later than that, the rep and Sales Admin get a reminder: "Permintaan ubah jadwal {customer} · DO {no_sj} belum ditindaklanjuti." The hold stays on, so the customer is never told something untrue.
6. **Detection rule (derive).** A `sj_date` change on a live DO emits `do.rescheduled` (MV4) whether or not a hold exists. If a hold exists, it is resolved by the same event.

**To verify on one test DO (owner):** whether Sales Admin can edit `sj_date` after the DO is created and after it is printed. "Never edited in ~3,000 DOs" could mean nobody does it, or that the field is locked.

### 21.6 Work packages

| WP | Scope | Tests |
|---|---|---|
| 7a | `so.confirmed` trigger with fallback (b); MV3 ordering; no resend after the old trigger; new `so_received` template with the full item list | derive unit tests: approval path, DO-first path, cancelled, pre-baseline, already-sent |
| 7b | Remove production end to end | Pipeline and rules tests updated; no `production_started` left in code |
| 7c | Gateway contact card; `Channel.sendContact` | Go test for vCard; stub test |
| 7d | Debounce, classifier (incl. `ubah_jadwal`), routing, auto-reply with card, rep summary, Pesan chip and Ditangani, config | Classifier fixtures (one per category, plus a mixed burst); fail-open test; 24 h and komplain/ubah_jadwal override test |
| 7e | Step 2 from XTable: mirror the four DO fields; `do.departed`; backfill rule; remove Berangkat; "Sumber *Sedang dikirim*" setting with the 08:00 interim; step labels | derive tests: first fill fires once, refill does not resend, backfill is recorded only, pickup never fires, cancelled never fires; interim skipped on hold, cancel, moved date, early departure |
| 7f | Reschedule: `notify_do_holds`; hold effects; MV4 on `sj_date` change; Tunda fallback; "Tetap sesuai jadwal"; re-issue wording; 16:00 reminder | Hold opens on `ubah_jadwal`; each resolution path closes it; departure is not held; reminder timing |

Order: 7b → 7a → 7e → 7c → 7d → 7f. Before 7e and 7f, run the test-DO checks in §21.3 and §21.5. Ship each with `NOTIFY_LIVE=shadow` first; run 7a in shadow for one week and compare confirmation timing against approval timestamps.

### 21.7 Build status (2026-11-23)

All six work packages are built and on main, in the order above (commits `5002943` 7b+7a, `c7afb8f` 7e, `6b64f5e` 7c, `ad8dad2` 7d, `cf464dd` 7f). Decisions and details the spec left open:

- **7a.** The switch-over instant is `order_event_state.confirmed_since`, stamped on the first boot with this code. Step 1 of delivery no longer merges into the confirmation ("diterima & dijadwalkan"); it waits 60 s behind it. The approval event is aged from the header's last edit, so a confirmation is not skipped as stale when approval comes days after entry. Items show as "{produk} {tebal} {warna}" from the SO line (panel mm from `total_thickness_acp`, skin from `th_alu_skin`); CLAUDE.md is not in the repo, so the existing correction in `context.ts` / `erpLookup.ts` is the one used.
- **7e.** Built before the owner's three test-DO checks (§21.3). The code is safe either way: it only fires when the fields fill. Both departure sources are on by default (XTable, and the 08:00 notice at 08:00); switch them in Konfigurasi → Pengiriman & balasan. The 13:00 reminder now goes to Sales Admin and the warehouse contact (plus any extra numbers), no longer to reps. `delivery_date` is stored as a timestamp whatever the field holds. Old Berangkat marks stay as history; the mark API answers `departed` with a pointer to XTable.
- **7c.** Cards travel through the gateway outbox in the media columns (type `text/vcard`), so the outbox needed no schema change.
- **7d.** Model `claude-haiku-5-5` (configurable), effort low, structured outputs, 20 s timeout, 1 retry. The agent is on by default in Konfigurasi but inactive until `ANTHROPIC_API_KEY` is set; Konfigurasi says so. Only an SO / DO number the customer actually has is kept from the model's answer. Photos are forwarded to every recipient of the case. Verdicts live in `notify_reply_cases`. An `ack` case is closed automatically.
- **7f.** Built before the owner's `sj_date` edit check (§21.5); if the field turns out locked, Tunda is the path. Holds are opened by the agent (`ubah_jadwal`); there is no manual "open a hold" button yet. A departure does not close a hold (the rep closes it).

**Still with the owner:** the test-DO checks in §21.3 and §21.5; setting `ANTHROPIC_API_KEY` on Railway; filling the Sales Admin, warehouse and escalation numbers; then a week of 7a in shadow.

---

## 22. Owner review 2026-12-04: the factory confirms "Sudah dikirim" (built 2026-12-04)

> **Changed by §23 (2026-12-10):** the exit is pressed by security at the gate against the warehouse admin's plan, with a PIN per guard; `/kirim` is rebuilt as the Gerbang page of Kontrol DO.

**Why.** The XTable fields of §21.3 were never filled in practice, and the 08:00 interim told customers "dikirim hari ini" without anyone knowing the truck had left. The owner wants the customer told only when the factory says the goods have **already** left, not before.

**Decisions (owner, 2026-12-04):**

| Question | Decision |
|---|---|
| Where the factory presses it | Its own simple phone page, `/kirim`, with its own PIN (not /notify, not XTable) |
| XTable vehicle / driver | No longer trigger anything. The button is the only source |
| Proof | Plate number required; driver optional; a "Truk sudah keluar gerbang, membawa barang surat jalan ini" tick before the button enables. The customer message shows the plate |
| 08:00 "dikirim hari ini" | Turned off (`depart_morning_notice` default false; production setting switched off at deploy) |

**The page.** PIN screen → today's list for the factory: live `di Antar` DOs due today, plus up to 3 days late and not yet confirmed, plus delayed-without-date ones. Never a DO due later ("not before"); pickups (`di Ambil`) and cancelled DOs are not listed. Each has one big **Sudah dikirim** button; the dialog asks for the plate (remembered from the last press), the driver, and the gate tick. The worker's name is typed once and kept on the phone. Confirmed ones move to "Sudah dikirim hari ini" with the plate, who, when, and whether the customer has been told; while the message is still in its hold, **Salah tekan? Batalkan** undoes it.

**Rules:**
- `markSent` refuses: no or invalid plate (normalized to `B 9012 KCN`), a DO dated after today, a pickup, a cancelled DO, a DO already confirmed (undo first).
- Each press is a row in `notify_departures` (`do_id, plate, driver, by_name, departed_at, event_id, undone_at`; one live row per DO) and an event `do.departed:{do_id}:f{departure id}`, source `factory`. The planner keys it per press, so an undone press re-pressed is a new message.
- The message waits `NOTIFY_HOLD_DEPARTED_MIN` (2 min). Undo cancels it while pending/held; once sending/sent, undo is refused.
- At send time the departure must still be live (else `undone`), and the press must be from today or yesterday (a late-evening press held by quiet hours still goes the next morning); older is dropped (`stale_departure`).
- `do.departed` events of any other source (the retired XTable derivation) are recorded as skipped, `source_retired`.
- No rep CC (as before). The 13:00 reminder to Sales Admin and the warehouse now lists DOs not yet confirmed on /kirim and points them to the page.
- The Pengiriman tab shows "2 · Sedang dikirim · {plate} · {driver}" with who pressed it and when. The Berangkat mark and the XTable source switch are gone; Konfigurasi has **PIN halaman gudang** (4–8 digits, stored salted and hashed) instead.

**Owner to do after deploy:** set the PIN in Kabar Pesanan → Konfigurasi, give the factory the link `/kirim` and the PIN, and fill the warehouse number for the 13:00 reminder.

---

## 23. Owner review 2026-12-10: Kontrol DO moves into LeadScout (revised 2026-12-13; built, cut-over pending)

**Sources.**
- PPIC working session, 10 Dec 2026 (Plaud, 73 min: PPIC, warehouse operations, Pak Aris online).
- The Lovable app "Kontrol DO" (`deliver-checked-buddy.lovable.app`).

All five pages were inspected on 13 Dec 2026 (§23.3).

### 23.1 Why

PPIC already run dispatch in Kontrol DO:
- The warehouse admin uploads the daily DO plan (the Excel shared in the HO group) and assigns each DO to a driver and truck.
- Security ticks trucks out at the gate.
- The manager watches what is still in the yard.
- Sales see who is carrying their DO.
- Finance ticks returned SPBs.

The app works, but it is an island: it runs on an Excel upload, knows nothing of Selaras, and tells no customer anything.

Kabar Pesanan is the opposite. It reads Selaras and talks to customers, but has only a thin dispatch step (`/kirim`, §22) that asks the factory to retype plate and driver.

Running both means the same truck is recorded twice by different people. The data is siloed: nothing connects a DO's planning, gate exit and SPB to the SO, the customer, the rep or the invoice, so delivery performance cannot be measured.

The owner's call is **satu pintu**: Kontrol DO is rebuilt inside LeadScout with all of its functions, fed by Selaras, and wired to Kabar Pesanan. The Lovable app is then retired.

**Two principles for the rebuild:**
1. **Keep the workflow, change the plumbing.** Kontrol DO is the factory's working SOP: admin plans per driver, security ticks per driver group at the gate, the manager chases the queue oldest first, the admin hands SPBs to the office, finance ticks them. The rebuild keeps those steps, screens, statuses and words, so nobody is retrained on a new process. What changes is where the data comes from and where it goes.
2. **XTable is the single source of truth; Excel is not a daily input.** Today the admin rebuilds the day's DO list from an Excel every day; the rebuild reads it from Selaras. The admin only adds what Selaras does not hold: driver, truck, trip, pickup or forwarder. Excel import remains only as an emergency fallback (§23.8).

### 23.2 Decisions (owner, 2026-12-10)

| # | Question | Decision |
|---|---|---|
| D11 | Replace or integrate Kontrol DO | **Replace.** Rebuild it in LeadScout with full functionality and connect it to Kabar Pesanan. Retire the Lovable app after a parallel run |
| D12 | When the customer hears "Pengiriman dijadwalkan" | **When the warehouse admin assigns the DO to a truck/driver for a date**, no longer when the DO is created. A DO created before the goods are ready (cutting, rework, production, waiting for a ship) no longer produces a date that turns out to be wrong |
| D13 | Who presses "Sudah dikirim" | **Security at the gate**, against the plan the admin already made (driver and plate pre-filled). Security checks the load, corrects the driver or truck if different, and confirms the exit |
| D14 | Gate PIN | **One PIN per guard.** The PIN identifies the guard; no typed name. A guard is responsible for their own PIN |
| — | Order changes from customers ("salah pesan, mau ganti") | **Sales only** (meeting). Fewer outgoing automated messages |
| — | 13:00 reminder | To **one internal WhatsApp group** (PPIC, Pak Aris, about six people; members to be named), not to individual numbers. It is a monitoring signal, not a cancellation trigger |
| — | Delays | **One Tunda action by HO** sends the customer message and the sales copy together. "Tanggal belum pasti" stays internal; the customer reads "akan kami kabarkan kembali" |
| — | Status questions | The agent classifies; the **answer is a template** from the latest known state ("sedang diproses" / "dijadwalkan {tgl}" / "sudah dikirim {tgl}"). Never production detail (cutting, rework) |
| D15 | Excel | **XTable is the source; no daily Excel upload.** Excel import is kept only as an emergency fallback and for one-off history import |
| D16 | Re-sent goods (Perlu dikirim ulang) | When re-planned, the customer gets a fresh "Pengiriman dijadwalkan", marked **pengiriman ulang** |
| D17 | App couriers (Aplikasi, Deliveree) | No plate is known in advance: **the guard types the plate at the gate** for these only |
| D18 | Hired-truck costs | Hired trucks have **no per-trip rate**; they bill Kencana monthly. Costs leave the admin's planning screen. A later **Finance module** matches each monthly invoice against the trips LeadScout recorded (per driver or vendor: trips, DOs, sheets, m², destinations) |
| D19 | Driver list clean-up | **The warehouse admin** merges duplicates and removes placeholders before import |
| — | COD/CBD release | Unchanged. The existing approval between Finance and PPIC stays as it is |

### 23.3 What Kontrol DO does today (verified on the live pages, 13 Dec 2026)

**Scale:** 3,472 DOs recorded since late August 2026; 3,412 SPBs (one per DO out); about 50–60 DOs a day; 100 drivers in the list.

**Admin, "Input & Revisi DO" (warehouse admin at HO).**
- **Excel upload.** Columns read: Nama Supir, Status Pengiriman, No Sales Order, Nomor DO, DO Created At, Sales, Alamat, Qty Lembar, Qty M2, Biaya Ekspedisi, Keterangan. A template is downloadable. A cost above 0 marks the DO as third-party ("ekspedisi"); 0 means in-house.
- **Driver list.** Name, type (In House or Ekspedisi = hired truck/driver), plate, phone; add and delete.
  - The list holds duplicates and placeholders: Rendi/Rendy/Rrendi, Diambil/Diambi/di Ambil, Aplikasi/Aplikasi1/2/3 and Deliveree for app couriers, "Di luar rute".
- **DO list** (filter by status, sort). Row actions: **Kirim ulang**, **Batalkan**, **Revisi**, **Hapus**.
  - Statuses: Belum keluar, Terkirim, Perlu dikirim ulang (goods returned or rejected), Tanpa supir (gantung), Dibatalkan.
  - A "Prioritas Manager" flag.
- **Revision dialog per DO.**
  - Fields: Nomor DO, No SO, Tanggal DO, Sales, Customer, Alamat, Tujuan, Qty lembar, Qty m², Supir, Status.
  - **Biaya kiriman:** Nama ekspedisi, Ongkos kirim, Biaya kuli/bongkar, Tol/parkir, Biaya lain-lain, Keterangan biaya, Total.
  - A revision note.
- **Tentukan supir** (DO gantung) opens the same full revision form.
- **Change feed** "Perubahan Pengiriman Terbaru": each driver change with from → to, time, who and reason. It has a "Tandai sudah dilihat" button.
- **Queues.**
  - "DO perlu atensi": not out since an earlier day, oldest first, with days pending and a Kirim ulang action.
  - "DO gantung": no driver, with Tentukan supir / Batal.
  - "SPB belum diterima accounting", with **SPB dikirim pabrik**, which the admin presses when the paper SPB is handed to the office.
- **Exports:** Excel, Rekap Ekspedisi (Mon–Sat, for paying hired trucks), Rekap DO Bulanan.

**Security, "Checklist Pintu Keluar".**
- DOs not yet out (today plus every earlier one, marked "pendingan {tanggal}") **grouped by driver**: Diambil, Eka, Jainur…, and "Supir belum ditentukan".
- Each group has a **Centang semua**. Each DO shows its number, customer, destination and a **Revisi**.
  - Revisi changes either the driver or the DO number, with a mandatory reason.
- A free-text **Nama Security** field and one **Simpan DO keluar** button save every ticked DO at once, recording the exit time and the typed name.
- **No plate is checked or recorded at the gate.** The plate exists only as the driver's default in the driver list, so a hired or swapped truck goes unrecorded.
- "Checklist hari ini" lists today's exits.
- **Pickups go through the gate too:** a "Diambil" group is ticked out like any truck.

**Manager, "Dashboard Harian"** (live).
- Counters: DO hari ini, Sudah keluar, Belum keluar, Perlu dikirim ulang, Dalam antrian, SPB belum diterima (not yet sent from the factory / on the way), Belum ada supir.
- Lists:
  - Dalam antrian (oldest first, "wajib ditindaklanjuti hari ini");
  - DO pendingan without a driver;
  - Aktivitas pintu keluar hari ini;
  - the two SPB lists with live ageing;
  - the change feed.
- Cek status DO searches by DO, SO, customer or driver; a result shows DO date, SO, customer, driver, status and "Keluar gerbang {tanggal jam} · security {nama}".
- The long lists end in "+80 perubahan lainnya", "+93 DO lainnya": these are not clickable, so the manager cannot see the full list.
- Excel and Rekap Ekspedisi exports.

**Accounting, "Checklist SPB".**
- **SPB number = DO number.** Every DO ticked out at the gate automatically becomes an SPB expected back for **invoicing the customer**.
- Counters: Total SPB (DO out), SPB belum diterima, Diterima hari ini.
- The list shows "Sudah dikirim pabrik" (first, by age) or "Belum dikirim pabrik"; search by DO or customer. Finance ticks a checkbox per SPB, with an optional receiver name typed once at the top. "Diterima hari ini" lists today's ticks.

**Sales, "DO Harian".** Today's queue: DO, SO, driver, driver phone, "Driver berubah (A → B)", a Confirm mark once out, sheets and m². Search by DO/SO.

**Actions:** read from the app's code on 13 Dec; see §23.14. Only the three exports' contents remain unchecked (WP-9a).

**What the data shows.**
- The customer column is empty on almost every DO; the Excel carries no customer.
- The Sales column sometimes holds a date or an address.
- DOs outside Selaras are common: A- series, TS (stock transfer), TO, SH, RIT1/RIT2/RIT5 trips.

### 23.4 Target flow in LeadScout

```
Selaras DO (1082/1205) ───┐
Selaras transfer (1328) ──┤
Manual DO (A- series only)┴─► Rencana Kirim (warehouse admin)
                              assign driver + truck + trip, or Diambil, or Ekspedisi
                                    │  do.planned ─► MV3 "Pengiriman dijadwalkan" (customer + sales)
                                    │  re-planned to another date ─► MV4 "Jadwal berubah"
                                    │  driver changed ─► Sales view alert (no customer message)
                                    ▼
                              Gerbang (security, own PIN)
                              check load, confirm or correct truck/driver, "Keluar"
                                    │  do.departed ─► MV5 "Sedang dikirim" after 2 min
                                    ▼
                              Manager · Sales · Accounting (SPB kembali)
                              HO: Tunda / kirim sekarang / batalkan
```

### 23.5 Surfaces to build

One area in LeadScout, **Kontrol DO**, with a page per role. Each page has its own access: until LeadScout 2.0 auth (Phase A) lands, a password or PIN per page as in Kontrol DO; after, role areas.

1. **Rencana Kirim (warehouse admin).**
   - The day's list comes **from Selaras, not Excel**: every live DO due (by `sj_date`) or overdue and not yet out, with its SO, customer, rep, address, items, sheets and m² already filled from the mirror. The admin types none of these.
   - Assign each one: driver (from a driver list with phones), truck (plate), trip number, or mark "Diambil" or "Ekspedisi {nama}".
   - DOs outside the SO-to-DO table: stock transfers (TS) are read from Selaras' transfer tables (1328/1334), and other DO series (TO, SH, GB) from 1082 where they are there (to be confirmed in WP-9a). **Manual entry** (number, customer, address, items, sheets) is only for what XTable genuinely does not hold, such as the A- series, and each manual DO is flagged on the dashboard so it can be pushed back into XTable.
   - No cost entry while planning (D18).
   - Statuses as today: belum keluar, terkirim, perlu dikirim ulang (returned or rejected), tanpa supir, dibatalkan; plus the Prioritas Manager flag.
   - Every change is logged (who, when, from → to).
2. **Gerbang (security), the rebuilt `/kirim`.**
   - Per-guard PIN; "Selamat datang, {nama}".
   - Today's plan grouped by truck: plate, driver, the DOs it carries with items and sheets.
   - The guard ticks each DO actually on the truck, corrects plate or driver if different (logged as a change), confirms "Truk sudah keluar gerbang", and presses **Keluar**.
   - App couriers (Aplikasi, Deliveree): the plate box is empty and required; the guard types it (D17).
   - The 2-minute undo, the hold and the stale rules of §22 stay as they are.
   - "Diambil" DOs are ticked out at the gate as today (no customer message; recorded for the dashboard and finance).
   - A "Centang semua" per truck, as today, for trucks carrying many DOs.
3. **Dashboard (manager/PPIC).**
   - Counters: today, out, still to send, queue, delayed.
   - Queue sorted oldest first with days late; per-driver view; history by date.
   - **HO actions** ("admin mode"): Tunda (new date or "belum pasti"), Kirim sekarang (override), Batalkan.
4. **Sales.** Today's queue as Kontrol DO shows it: driver, click-to-call driver phone, driver-change alerts, out time, sheets and m². Filtered to the rep's own SOs, or all, by role.
5. **Accounting (SPB).** As today: every DO out creates an SPB (same number) expected back for invoicing. Admin presses "SPB dikirim pabrik" when the paper leaves the factory; finance ticks "SPB diterima" with a receiver name. Counters and oldest-first lists with ageing.

### 23.6 Kabar Pesanan changes

1. **MV3 trigger.** `do.created` no longer sends "Pengiriman dijadwalkan". It sends on `do.planned`: the DO is assigned to a truck or "Diambil" for a date. Key `do.planned:{do_id}:{plan_date}`.
   - Re-planned to another date after MV3 went out: MV4 "Jadwal berubah".
   - Driver or truck changed on the same date: no customer message.
   - A DO created but never planned: nothing to the customer. It shows on the dashboard queue as "belum direncanakan" with its age.
   - A DO marked **Perlu dikirim ulang** (goods returned or rejected) and planned again: a fresh MV3 worded "**pengiriman ulang** pesanan {so} dijadwalkan keluar dari pabrik kami pada {tanggal}" (D16).
2. **MV3 wording.** "Dijadwalkan **keluar dari pabrik kami** pada {hari, tanggal}", because the commitment is the factory gate. For deliveries outside Jabodetabek, add "perjalanan ke lokasi Anda memerlukan waktu tambahan" (no fixed day count until agreed).
3. **Ekspedisi variant (MV3 and MV5).**
   - "Pesanan Anda akan diserahkan / telah diserahkan ke ekspedisi {nama} ({kontak bila ada}). Untuk jadwal tiba di lokasi Anda, silakan hubungi pihak ekspedisi."
   - Source: a separate "diserahkan ke ekspedisi" mode with the carrier's name and contact. Kontrol DO's "Ekspedisi" driver type means a hired truck that drives to the customer, which is a normal delivery, so it cannot be used for this.
4. **MV5 trigger.** The guard's **Keluar** (D13). Plate and driver come from the confirmed plan, as corrected at the gate.
5. **Tunda.** Moves from /notify Pengiriman to the Dashboard's HO actions; same message (MV4).
6. **13:00 reminder.** One message to the internal coordination group listing DOs planned for today and not yet out. Members of the group are an owner setting.
7. **Order changes.** "Ubah pesanan" stays a category of the reply agent; it is forwarded to the **sales rep only**.
8. **Status answers.** A fixed template from the latest state:
   - before planning: "sedang diproses";
   - planned: "dijadwalkan keluar {tgl}";
   - out: "sudah dikirim {tgl}, truk {plat}".

   Then the rep's contact.
9. **Recipient.** "Nama penerima" on the SO is the greeting. Either the receiver's or the buyer's phone may be on the SO (both occur).

### 23.7 Data model (additive)

| Table | Holds |
|---|---|
| `do_plan` | One row per DO per planned date: `do_ref`, `source` (selaras, manual), `plan_date`, `mode` (antar, diambil, ekspedisi), `driver_id`, `vehicle_plate`, `trip`, `ekspedisi_name`, `ekspedisi_contact`, `biaya`, `status` (planned, out, delayed, cancelled), `created_by`, `updated_at` |
| `do_plan_log` | Every change: field, from, to, who, when (feeds "Driver berubah") |
| `do_manual` | Manual DOs not in Selaras: number, customer, phone, address, items, sheets, m² |
| `drivers` | Name, type (in-house, hired, app courier), default plate, phone, vendor (for hired trucks), active. Imported from Kontrol DO after the warehouse admin's clean-up (D19) |
| `gate_guards` | Name, PIN (salted hash), active |
| `notify_departures` | Gains `guard_id` and `plan_id`; the typed `by_name` retires |
| `do_trips` | One row per truck exit (grouped DOs, driver, plate, guard, time): the record the Finance module will match hired-truck invoices against |
| `spb_returns` | `do_ref`, `out_at`, `sent_from_factory_at`, `sent_by`, `received_at`, `received_by` |

### 23.8 Excel: from daily input to fallback

| Today (Kontrol DO) | In LeadScout |
|---|---|
| The admin exports DOs to Excel, plans in it, shares it in the HO group, uploads it | DOs arrive from Selaras every 60 s; planning happens on screen |
| Customer, sales, address and quantities typed or pasted | Filled from Selaras; the admin adds only driver, truck, trip, mode |
| "Status Pengiriman" column | Set by events: planned, gate exit, re-send, cancel |
| "Biaya Ekspedisi" column decides in-house vs hired | The driver's type decides; costs move to the Finance module (D18) |

- **Emergency fallback only:** if Selaras or the mirror is down, the admin can upload today's plan in the current Excel format. It is matched to Selaras DOs when the mirror is back. Each upload is logged and shown on the dashboard, so falling back to Excel is visible, not routine.
- **Manual SOP:** the printed plan and gate checklist stay available. If LeadScout itself is down, the gate works on paper and the admin enters the exits afterwards. Exits entered later than the same day are recorded with no customer message (§22 stale rule).
- **History:** Kontrol DO's data (DOs, drivers, exits, SPB states, change log) is imported once, so the dashboard, SPB lists and metrics carry on without a gap.
- **Exports stay:** Excel exports, the monthly DO recap and the weekly trip recap per driver/vendor (today's Rekap Ekspedisi, without costs) remain as reports, read from the same data.

### 23.8a Metrics the connection makes possible

Each one needs data from both sides (Selaras and the factory flow), which is why it cannot be measured today:

| Metric | Definition |
|---|---|
| On-time departure | Share of DOs out of the gate on the date first planned |
| Planning lead time | DO created → planned; and planned → out |
| Queue age | DOs not out, by days pending (today's "Dalam antrian") |
| Re-send rate | Share of DOs marked Perlu dikirim ulang, by customer, driver and reason |
| Driver changes | Changes after planning, per day and per reason |
| SO-to-door time | Finance approval → gate exit, per customer segment |
| SPB cycle | Gate exit → SPB at the office → SPB received by finance |
| Trips per driver or vendor | Exits, DOs, sheets, m² per month (the basis for checking hired-truck invoices) |
| Customer notices | Share of deliveries where the customer got MV3 and MV5, and how far ahead |

### 23.9 Test cases before go-live (dummy SOs)

1. An SO still waiting on cutting: DO created, not planned for 5 days.
2. Planned, then re-planned to another date.
3. Driver changed on the day.
4. Ekspedisi.
5. Diambil.
6. Partial delivery.
7. DO cancelled and re-issued.
8. A manual A- DO.
9. Second trip (RIT2).
10. Wrong press undone within 2 minutes.
11. Security corrects the plate at the gate.
12. Tunda with and without a date.
13. A customer asks "sudah sampai mana?" at each stage.

### 23.10 Rollout

1. Build, then a parallel run of one week: Kontrol DO stays the system of record; LeadScout runs in shadow from the same plan and is compared daily.
2. Switch: the admin plans in LeadScout only, security uses Gerbang, finance uses SPB.
3. Retire the Lovable app (read-only for a month, then off).

### 23.11 Open items

- Which DO series are in Selaras (TO, SH, GB in 1082; TS in 1328/1334) and which are truly manual (A- series). To be checked in WP-9a.
  - **Transfers:** Kontrol DO types stock transfers as ordinary DOs ("1170-TS RIT2", "TS-1083"). LeadScout reads only 1082/1205, so until 1328/1334 are mapped, transfers do not appear on Rencana Kirim or Gerbang and the guard cannot tick them.
  - Needed from WP-9a: which 1328/1334 field matches the number the factory writes, and whether a transfer gets an SPB.
  - Transfers send no customer message.
- Finance module scope (D18): vendor list for hired trucks and the monthly invoice format.
- Coordination group members (about six; PPIC and Pak Aris named) and the HO person who holds Tunda.
- Who issues guard PINs (Pak Amin).
- MV3 notice length: truck assignment usually happens the day before. If contractors need more, a separate "siap dikirim mulai {tgl}" can be added later.
- Message to customers outside Jabodetabek: transit wording.

### 23.12 Work packages

| WP | Scope |
|---|---|
| 9a | Map every DO series to its XTable source; export Kontrol DO history (DOs, drivers, exits, SPB states, change log); warehouse admin cleans the driver list |
| 9b | Data model (§23.7); drivers and vehicles lists; manual DO |
| 9c | Rencana Kirim page from Selaras; manual DO only for non-XTable series; change log; emergency Excel fallback |
| 9d | Gerbang page with per-guard PINs (replaces `/kirim`); `do.departed` from the gate |
| 9e | Dashboard with HO actions (Tunda, kirim sekarang, batalkan) |
| 9f | Sales and Accounting (SPB) pages |
| 9g | Kabar Pesanan: MV3 on `do.planned`, new wording, ekspedisi variant, status templates, 13:00 to the group, order changes to sales only |
| 9h | Metrics (§23.8a) on the Dashboard; test cases (§23.9); parallel run; history import; switch; retire Lovable |
| 9i | §23.14 changes: C1 pending reason, C2 seen per role, C3 Kirim ulang from the gate (Barang kembali); not blocking the cut-over. **Built 13 Dec.** |

### 23.13 Build status (2026-12-13)

Built: 9b–9g, 9i (§23.14; see "Build (WP-9i)" there), the parts of 9h that need no owner input (metrics on the Dashboard, exports), and the §23.9 cases as automated tests (`apps/server/test/kontrol.test.ts`). The 13 Dec revision (D15–D19, the fuller §23.3) is built in. Not built: 9a (needs the owner), the history import (needs 9a's export), the transfer tables (needs 9a's mapping), and the 9h rollout steps.

**Where it lives.**
- One page, `/kontrol-do`, with five views: `#rencana` (admin gudang), `#gerbang` (satpam), `#dashboard` (manager/HO), `#sales` (DO Harian), `#spb` (accounting). `/kirim` now redirects to `#gerbang`.
- Each view has its own PIN, set in /notify → Konfigurasi. Guards get personal PINs from the Dashboard's Satpam tab. The /notify admin token opens every view.
- Code: `src/kontrol/` (plan, gate, Excel import, reports), `src/routes/kontrol.ts`, `src/db/migrateKontrol.ts`.

**What each page does now (against §23.3 and §23.5).**
- **Rencana Kirim.** DOs from Selaras, oldest first, with Prioritas Manager on top. Status filter: belum keluar, terkirim, perlu dikirim ulang, tanpa supir, dibatalkan, belum direncanakan, prioritas. Row actions: Rencanakan / Revisi / Tentukan supir, **Kirim ulang** (on a DO already out), Batalkan, Riwayat. A change to an existing plan takes an optional reason. **No cost field (D18).** Driver list with type (in-house, ekspedisi = hired truck, kurir aplikasi), usual plate, phone and vendor; picking a driver fills the usual plate; an app courier's plate stays empty (D17). Also: change feed with "Tandai sudah dilihat", **SPB dikirim pabrik**, exports, and the Excel import marked as an emergency fallback.
- **Gerbang.** "Selamat datang, {nama}". Trucks grouped by driver, with "Supir belum ditentukan" and "Diambil pelanggan" as their own groups; earlier DOs marked "pendingan {tanggal}"; **Centang semua** per truck; address, items and sheets per DO. An app courier's plate must be typed. Changing a planned plate or driver needs a reason. Unlike Kontrol DO today, the plate is always recorded.
- **Who pressed Keluar (17 Dec, after a guard disputed an exit recorded under his name).** Until 17 Dec:
  - every DO in a truck group started ticked;
  - the guard's PIN was asked once, when the page opened, and stayed valid while the tab was open.

  So an exit could be pressed under another guard's open session on a shared phone, or a DO could leave with a truck it was not on. Now:
  - DOs start **unticked**, and the exit dialog lists the DO numbers being let out;
  - the guard types their **own PIN on every Keluar**, and the exit is recorded under that PIN's owner;
  - each exit keeps the device (the page's own id such as "HP-AB12CD", the browser and the IP);
  - the gate page locks after 15 minutes without a touch.

  Riwayat (Dashboard rows and Cek status) shows each exit: time, who pressed, driver and plate, the DOs that left with it, the device, and whether it was undone or came back. Exits before 17 Dec have no device record.
- **Dashboard.** Counters: DO hari ini, sudah keluar, belum keluar, perlu dikirim ulang, dalam antrian, ditunda, belum ada supir, SPB belum diterima (belum dikirim pabrik / di jalan). Each counter opens its list of DOs, with the row actions (14 Dec, owner request).
- **Queue start date (14 Dec).** On the first day of real use, "Dalam antrian" showed 821 DOs. These were Selaras DOs from the last 14 days that were handled in the old Kontrol DO and never planned or ticked in LeadScout. They were not test data. The queue now leaves out a Selaras DO when all of these hold:
  - it is dated before the start date (`notify_settings.kd_queue_since`, set to 2026-12-14 by the migration);
  - it was created before the start date;
  - it was never planned or ticked out in LeadScout.

  Cek status still finds these DOs. The Dashboard says how many are hidden, and the manager can move or clear the date there. Queue tab: perlu dikirim ulang, dalam antrian (oldest first), DO pendingan, DO gantung (Tentukan supir / Batal), ditunda, planned not out, and manual DOs flagged "masukkan ke XTable". Other tabs: per driver, history by date, **pintu keluar** (today's trucks, plus the SPB list with ageing), **perubahan** (the full change feed, 30 days), **metrik** (§23.8a), satpam. HO actions per row: Tunda, Kirim hari ini, Prioritas, Batalkan, Rencanakan ulang. **Cek status DO** searches 180 days by DO, SO, customer, driver or plate, and shows "Keluar gerbang {tanggal jam} · security {nama}". Excel fallbacks used in the last 30 days show as a warning. **No list is cut off** (§23.3 "+80 lainnya").
- **SPB.** Counters: total SPB, belum diterima (sudah / belum dikirim pabrik), diterima hari ini. "Sudah dikirim pabrik" listed first, oldest first, then "belum dikirim pabrik". One checkbox per SPB, with the receiver's name typed once at the top. Search by DO or customer.
- **DO Harian (sales).** Unchanged from 10 Dec, plus the new status chips. The rep filter is a picker until Phase A auth can filter by role.

**Kabar Pesanan.**
- **D16.** A DO marked "Perlu dikirim ulang" returns to the queue. Its exit no longer counts (`returned_at`), so it can leave again. When it is planned again, the customer gets a fresh MV3: "Pengiriman ulang pesanan {so} dijadwalkan keluar dari pabrik kami pada {tanggal}". It goes out once per re-send (key `do.planned:{do}:{date}:r{n}`); the next exit sends MV5 as usual. Between the return and the new plan, a status question is answered "sedang kami proses".

**The cut-over switch (D12).**
- /notify → Konfigurasi → "Dijadwalkan dikirim saat".
- **DO dibuat** (the default, as before §23): "Pengiriman dijadwalkan" still goes out from `do.created`. Plans are recorded but tell nobody. This is the parallel-run setting.
- **DO direncanakan**: `do.created` is recorded as skipped (`awaiting_plan`), and MV3 goes out on the first plan that names a driver or truck (antar), an ekspedisi, or "Diambil". In this mode:
  - a re-plan to another date, and Tunda, send MV4;
  - Selaras `sj_date` edits are no longer swept into MV4;
  - the 13:00 reminder lists today's plans not yet out, sent to the coordination group.
- **MV5 ("sedang dikirim") comes from the guard's Keluar in both modes.** The factory /kirim button is retired.

**Excel (D15).** The importer reads Kontrol DO's own columns (Nama Supir, Status Pengiriman, No Sales Order, Nomor DO, Alamat, Qty Lembar, Qty M2, Biaya Ekspedisi, Keterangan); this was checked against those headers.
- It skips rows whose status is Terkirim or Dibatalkan.
- It reads "Diambil", "Diambi" and "di Ambil" as a pickup.
- It never plans a cost.
- Every applied upload is logged (`kd_import_log`) and shown on the Dashboard for 30 days.

**Metrics (§23.8a)**, on Dashboard → Metrik, last 30 days:
- on-time departure (the out date against the first planned date);
- DO created → planned, and planned → out;
- queue age buckets;
- re-send rate by reason, driver and customer;
- driver/plate changes per day and per reason;
- finance approval (`so.confirmed`) → gate exit, average and median;
- SPB cycle (out → dikirim pabrik → diterima);
- trips, DOs, sheets and m² per driver or vendor;
- the share of deliveries whose customer got MV3 and MV5, and how many hours ahead.

SO-to-door is not yet split by customer segment: the mirror has no segment field.

**Exports (§23.8).** All are .xlsx:
- **Daftar DO:** plan, status, gate exit, guard, prioritas, source, sheets and m².
- **Rekap DO Bulanan:** per day, plus every DO out.
- **Rekap trip per supir/vendor:** Mon–Sat by default. It is today's Rekap Ekspedisi without costs: per driver or vendor, and every trip with its DOs and destinations.

**Deviations from §23.7, each deliberate.**
- **Tables.** Tables are prefixed `kd_` (`kd_plan`, `kd_plan_log`, `kd_manual_do`, `kd_drivers`, `kd_vehicles`, `kd_guards`, `kd_access`, `kd_spb`, `kd_trips`, `kd_import_log`).
  - `kd_trips` is §23.7's `do_trips`: one row per truck per Keluar press; undoing every DO on it removes it.
  - `kd_spb` is `spb_returns`, plus `sent_from_factory_at`/`sent_by`/`receiver_name`.
- **One row per DO.** `kd_plan` keeps one current row per DO. The date history is in `kd_plan_log`, which also feeds "Driver berubah", the change feed (with `reason`, `source`, `hold_reason` and a seen mark per reader, §23.14 C2) and the on-time metric.
- **Statuses.** `kd_plan.status` adds `resend` (Perlu dikirim ulang) and `unplanned` (a DO that only carries the Prioritas Manager flag). "Tanpa supir" is a planned delivery with neither driver nor truck.
- **`biaya`.** The column stays, for the one-off history import; nothing writes it any more (D18).
- **Prioritas Manager** is set by the manager on the Dashboard, as in Kontrol DO (§23.14).
- **Gate exits without a message.** "Diambil" exits and manual DOs send no customer message. Both still create an SPB row and a trip.
- **Ekspedisi name.** The "Ekspedisi" prefix is dropped from the name in messages.
- **Transit line.** The outside-Jabodetabek line is added only when the address names a place outside Jabodetabek and nothing inside it.
- **Status answers.** They use the §23.6.8 template. They follow the existing once-per-24-hours rule for automated notices; the rep still gets every message.
- **Kontrol DO's "Hapus".** It is not rebuilt. In Kontrol DO it deletes the DO permanently with no confirmation (§23.14); Batalkan keeps the record.

**Still open (owner).** All of §23.11, plus:
- the **9a** walk-through with the warehouse admin: the three exports' contents and the transfer mapping (the buttons are answered in §23.14);
- Kontrol DO's history export, for the one-off import;
- the cleaned driver list (D19);
- picking the coordination group (Konfigurasi → "Muat grup"; the notification number must be a member);
- setting the four page PINs and the guards' PINs.

### 23.14 Kontrol DO's buttons, read from its code (13 Dec 2026), and three changes

**How this was checked.** The app's own scripts were read in the browser. No button was pressed and no data changed. This closes §23.3's "Not inspected" list, except the contents of the three exports, which stay with WP-9a.

**What each action does in Kontrol DO.**

| Action | Where | What it does | LeadScout today |
|---|---|---|---|
| Kirim ulang | Admin DO list, "DO perlu atensi", **and Security** | Asks "Alasan DO … perlu dikirim ulang?" (required), then flags the DO with that reason; the status is unchanged. Pressing it again ("Batal kirim ulang") clears the flag. The source is recorded (admin or security). | Admin and manager only. The gate cannot mark it (change C3). |
| Batalkan | Admin DO list, DO gantung | Asks "Batalkan DO …? DO akan masuk daftar 'DO batal hari ini'", then cancels. "Aktifkan lagi" puts it back to Belum keluar. | Batalkan; planning the DO again reactivates it. Same effect. |
| Hapus (DO) | Admin DO list | Deletes the DO permanently, **with no confirmation**. | Not rebuilt (deliberate). |
| Hapus (supir) | Admin driver list | Deletes the driver with no confirmation. | Drivers are deactivated, not deleted. |
| SPB dikirim pabrik | Admin, "SPB belum diterima accounting" | One click marks the paper SPB handed over, always recorded as "Admin". It can be undone. | Built, records the person's name. |
| Accounting tick | Accounting | Marks the SPB received, with the receiver name typed once at the top. It can be undone. | Built. |
| Tandai prioritas | **Manager dashboard**: a flag icon on rows in DO hari ini, Dalam Antrian and DO Pendingan | Sets or clears `is_priority`. Admin then shows "N DO prioritas dari manager… dahulukan pengirimannya". | Built on the Dashboard. Same. |
| Tandai sudah dilihat | Change feed on Manager and Admin | Marks the feed seen **separately for the manager and the admin**. | One shared mark (change C2). |

**Data facts from the code.**
- Statuses are pending (Belum keluar), keluar (dicek Security), terkirim and batal. "Perlu dikirim ulang" is a flag, not a status.
- A DO can carry a **pending reason** from a fixed list (change C1). These come from the Excel "Keterangan" column.
- Change-feed events: supir berubah, supir dilepas, pengiriman dipending, pending dilepas, DO dibatalkan, DO diaktifkan kembali. Sources: Admin, Security, Upload Excel, Sistem.
- Each gate check records the driver who carried the DO and "supir sesuai / tidak sesuai". LeadScout covers this: a changed driver or plate needs a reason.

**Change C1 — Pending reason (alasan tertunda).**
- Categories, as Kontrol DO uses them:
  - `rework`: proses rework
  - `produksi`: tunggu hasil produksi
  - `stok`: barang belum siap / stok kurang
  - `kendaraan`: kendala kendaraan / supir
  - `customer`: permintaan customer
  - `lain`: kendala lainnya, with a required note
- **Required** on Tunda and on Perlu dikirim ulang. **Optional** on any DO still in the queue past its planned date, set from the Dashboard queue.
- **Storage:** `kd_plan.hold_reason`, plus the code on the matching `kd_plan_log` row.
- **Shown on:**
  - the Dashboard queues;
  - the Gerbang "pendingan {tanggal}" line;
  - Cek status DO;
  - the Daftar DO export.
- **Internal only:** never in a customer message.
- **Metric (§23.8a):** DOs and days held per category per month, and per customer. This measures the "DO issued before the goods are ready" problem from the 10 Dec PPIC meeting.
- **Excel fallback and history import:** take Kontrol DO's category codes as they are. Free-text Keterangan is mapped by keyword (rework, produksi, stok/belum siap, kendaraan/supir, customer/permintaan), and anything else goes to `lain` with the text as the note.

**Change C2 — "Seen" per role.**
- The change feed keeps a separate seen mark for the admin and for the manager (`seen_admin_at`/`by`, `seen_manager_at`/`by` on `kd_plan_log`, replacing `seen_at`/`seen_by`).
- Each view counts and hides only its own unseen rows. Marking in one view does not clear the other.

**Change C3 — Kirim ulang from the gate.**
- Gerbang gets **Barang kembali**: the guard finds a DO that went out in the last 14 days, by DO, SO or plate.
- The guard marks it Perlu dikirim ulang with a required reason and category (C1). It is recorded under the guard's name, with source `gate`.
- The guard can also mark a DO on today's list that will not leave.
- No customer message at the mark, the same as the admin's mark. D16 applies when it is planned again.
- `/api/kd/resend` accepts the gate role with the guard's PIN identity.

**Tests to add (§23.9).**
1. Tunda without a category is refused; with `lain` it needs a note.
2. An admin mark-seen leaves the manager's unseen count unchanged.
3. A guard marks a DO that went out yesterday as Barang kembali. Result: status resend, source gate, guard's name in the change feed, and no message sent. Planning it again sends the "Pengiriman ulang" MV3.
4. The Excel fallback maps "Pending karena proses rework" to `rework`.

**Work package 9i:** C1–C3 and their tests. It does not block the cut-over.

**Build (WP-9i, 13 Dec 2026).** C1–C3 are built, with the four tests above plus the keyword mapping (`apps/server/test/kontrol.test.ts`).
- **C1.**
  - **Where it is asked:** Tunda (Dashboard) and every Kirim ulang (admin, manager, gate) take a category, plus a note for `lain`. Kirim ulang also needs a reason text, which doubles as the note.
  - **Optional reason:** "Alasan tertunda" on Dashboard queue rows that are late (in the queue since an earlier day, pendingan, ditunda or perlu dikirim ulang). It can be changed or cleared.
  - **Storage:** `kd_plan.hold_reason` and `hold_note`, and `kd_plan_log.hold_reason` on the row that set it.
  - **Shown on:** chips in the queues, the Gerbang "pendingan {tanggal} · {alasan}" line, Cek status, and the Daftar DO export ("Alasan tertunda" column).
  - **After the DO leaves:** the reason stays on it, shown as "Sempat tertunda", because the metric needs it.
  - **Metric:** Dashboard → Metrik, "Alasan tertunda", per category per month and per customer. A DO counts once from its first hold in the range. Days held run from that first hold to the gate exit, or to today.
- **C1, Excel.** Kontrol DO's codes are taken as they are. Free text is mapped by keyword only when it reads as a hold (pending, tunda, tertunda, hold, belum siap, rework, tunggu, stok kurang). Such text with no category keyword goes to `lain` with the text as the note.
  - **Deviation:** an ordinary Keterangan ("telp dulu sebelum kirim") is not made a hold. Otherwise every note would mark its DO as held.
- **C2.**
  - **Columns:** `seen_admin_at`/`by` and `seen_manager_at`/`by` replace `seen_at`/`seen_by`. The migration copies an existing shared mark to both, then drops the old columns.
  - **Who marks which:** Rencana's "Perubahan (N)" counts and marks the admin's rows; Dashboard → Perubahan counts and marks the manager's. The /notify token reads as the view it is used from.
- **C3.**
  - **Barang kembali:** Gerbang → "Barang kembali…" searches DOs out in the last 14 days by DO, SO or plate (spaces ignored). Each DO on today's list also has "Tidak jadi keluar…".
  - **Recording:** both record the guard's name with source `gate` in the change feed. Nobody is messaged at the mark.
  - **A DO that never left** goes to Perlu dikirim ulang without counting as a re-send. Planned again, the customer gets the usual date-change notice if a date was already given, not "Pengiriman ulang".
  - **Deviation:** "Batal kirim ulang" (clearing the flag) is not built. Planning the DO again clears it.
- **Source on every change.** `kd_plan_log.source` holds `admin`, `manager`, `gate` or `excel` (`system` is reserved), and the feed shows it next to the name.
- **Two fixes found while building.**
  - **Tunda to the same date:** a Tunda to the date already planned used to change the plan and then fail. It is now refused before anything changes.
  - **Tunda on a flag-only DO:** a DO that only carried Prioritas (or a reason) used to lose its flag when Tunda'd. It now keeps it.

---

## Appendix A — Selaras field reference (verified 2026-11-10)

| Table | Use | Key fields |
|---|---|---|
| `tbl_1202_SOSalesOrderNID` | SO header | `po_no` (SO no), `po_date`, `status_order` {Done, Half Done, Wating}, `customer_name` (→1054, `_label`), `customer_final`, `customer_project`, `buyer_name` (→1055), `penerima`, **`kontak_penerima`** ("Telepon"), `alamat_kirim`, `sales_name` (→1130), `sales_name_text`, **`top_limit`** ("Pembayaran"), `top_limit_value`, **`approval_new`**, `sj_no_summary`, `remarks`, `created_at`, `deleted_at`. Dead: `approval`, `invoice_no_summary` |
| `tbl_1203_SOSalesOrderDetailNID` | SO lines | `po_no`, `brand(_text)`, `warna(_text)`, `total_thickness_acp` (panel mm), `th_alu_skin` (skin), `p`, `l`, `qty_order`, `qty_delivered`, `qty_balance`, `estimate_delivery`, **`approval` ("Approval Finance")**, `summary_do`. Dead: `sj_no`, `invoice_no`, `qty_produksi`, `sn_fg`, `summary_spb` |
| `tbl_1236_DBRequestProduksiID` | Production request | `so_ms` {SO, MS, O, TRIAL}, `so_no`, `wo_no`, `no_request` (→1280), `tanggal_request`, `sticker(_text)` (brand), `warna(_text)`, `th_alu_skin` (= **panel** mm, "Tebal"), `alu` (skin), `qty_lembar`. Dead: `approval_factory_manager`, `status_request`, `po_no` |
| `tbl_1190_WOProductionOutputID` | Production output | `request_id` (→1236 id), `wo_no`, `status_automatic` {Done, Waiting}, `production_date`, `planning_qty`, `actual_qty`, `no_so` (42%) |
| `tbl_1082_SOLogisticPID` | DO / surat jalan | `so_no`, `no_sj`, **`sj_date`** (scheduled), `do_created_at`, `tanggal_spb`, `cara_kirim` (→combo; di Antar / di Ambil), `cancel_order`, `print_status`, `top`, `top_days`, `due_date`, `invoice_no`, `pembeli` (→1055), `contact_person`. Dead: `delivery_date`, `received_date`, `driver`, `no_kendaraan` |
| `tbl_1205_SOSalesOrderDeliveryNID` | DO lines | `po_no`, `so_item_no` (→1203), `sj_no` (→1082 id), `do_text`, `sj_date`, `sn_fg`, `item_details`, `qty_delivered` |
| `tbl_1054_DBCustomer` / `tbl_1055_DBCustomerPIC` | Customer / PIC | `phone_number`, `top_days`, `top_value`, `sales_name`; PIC `pic_customer`, `position`, `phone_number` |
| `tbl_1130_CRMListSalesID` | Reps | `sales_name`, `department`, `active`. **No phone** |
| `tbl_1332` / `tbl_1261` | Daily export to Accurate | `invoicenumber`, `due_date`, `paid` (always "No"). Not a paid-status source |

API: `GET {base}/table/{t}?col=val&col__gte=…&fields=…&order_by=…&limit=…&page=…`, headers `X-Secret-Key` / `X-Secret-Token`. Lookup columns also return `<col>_label`.

## Appendix B — Message templates (current, `messages.ts`)

> **Changed by §21:** MV1 gets the confirmation template with the full item list (§21.1); MV2 is removed (§21.2); MV5 gets the XTable departure template (§21.3).

- **MV1:** "Halo Bapak/Ibu {penerima}, Pesanan Anda nomor *{SO}* telah kami terima dan sedang diproses. Ringkasan: {items} … Untuk pertanyaan, silakan hubungi sales Anda, {sales} ({wa}). — PT Kencana Panelindo · _Balas STOP…_"
- **MV2:** "…Pesanan *{SO}* saat ini sedang diproduksi di pabrik kami. Item: … Kami akan mengabari Anda kembali saat jadwal pengiriman sudah ditetapkan."
- **MV3 (antar):** "…Pesanan *{SO}* telah dijadwalkan untuk dikirim. No. surat jalan: {sj} · Jadwal pengiriman: {Hari, tgl Bulan tahun} · [Alamat kirim] · Barang: … [Ini pengiriman sebagian; sisa pesanan menyusul.] Mohon periksa kondisi dan jumlah barang saat diterima."
- **MV3 (ambil):** "…Pesanan *{SO}* sudah siap diambil mulai {tanggal} (No. DO {sj}). Barang: … Silakan koordinasikan waktu pengambilan dengan sales Anda."
- **MV4 (Jadwal kirim berubah):**
  - Later or unknown date: "…Mohon maaf, pengiriman pesanan *{SO}* yang dijadwalkan {tanggal lama} *tertunda*. No. surat jalan: {sj} · Jadwal baru: {tanggal} | Jadwal pengiriman yang baru akan kami kabarkan kembali. · Mohon maaf atas ketidaknyamanannya."
  - Earlier date: "…Jadwal pengiriman pesanan *{SO}* berubah menjadi lebih awal. No. surat jalan · Jadwal sebelumnya · Jadwal baru."
  - Customer never got a date for this DO: "…Jadwal pengiriman pesanan *{SO}* sudah ditetapkan. No. surat jalan · Jadwal pengiriman · [Alamat] · Barang" (no date: "…sedang kami siapkan untuk dikirim … Jadwal pengiriman akan kami kabarkan kembali.").
  - Pickups say "pengambilan" and "No. DO".
- **MV5 (Barang dikirim):** "…Pesanan *{SO}* sedang dalam perjalanan ke alamat Anda hari ini. No. surat jalan: {sj} · [Alamat kirim] · Barang: … [sebagian] · Mohon periksa kondisi dan jumlah barang saat diterima."
- **Reminder (to reps / logistics):** "⏰ *Kabar Pesanan* — Pengiriman belum ditandai · Surat jalan berikut dijadwalkan dikirim hari ini ({tanggal}), tetapi belum ditandai *Berangkat* atau *Ditunda*: • {sj} — {SO} — {pelanggan} … Pelanggan belum menerima kabar pengiriman."
- **Sales CC:** "📋 *Salinan Kabar Pesanan* — {langkah} · Pelanggan: {nama} ({nomor}) · SO … · — Pesan yang dikirim ke pelanggan — {teks}"
- **Later:**
  - Diterima.
  - Menunggu pembayaran (official account + anti-fraud line).
  - R1 due reminder: "…tagihan untuk pengiriman {sj} ({invoice}) akan jatuh tempo pada {due_date}… Abaikan pesan ini apabila pembayaran telah dilakukan."

## Appendix C — Configuration

Moved to §19.1–19.3, so there is one table to keep current.

## Appendix D — Built API

| Area | Routes |
|---|---|
| Test pipeline | `GET/PUT /api/notify/config`, `GET /api/notify/order?so_no=`, `POST /api/notify/test` [token], `GET /api/notify/ledger?mode=&status=&so_no=` |
| Live and outbox (WP-6) | `GET/PUT /api/notify/live` [PUT: token], `GET /api/notify/outbox?view=pending\|held\|problems\|recent`, `POST /api/notify/outbox/:id/action` (`send_now`, `release`, `cancel`, `grade`) [token] |
| People | `GET/PUT /api/notify/sales-contacts[/:id]`, `GET/PUT /api/notify/overrides[/:customerId]`, `GET /api/notify/customers?q=` [PUT: token] |
| Shadow, replies | `GET /api/notify/shadow?days=`, `GET /api/notify/inbound` |
| Pesan tab | `GET /api/notify/chats?q=` (with the latest agent case), `GET /api/notify/chats/:phone` (with `cases`), `POST /api/notify/chats/:phone/read`, `POST /api/notify/chats/:phone/reply` [token], `POST /api/notify/cases/:id/handled` {handled} [token], `GET /api/notify/media/:id` |
| Gateway | `POST /api/notify/wa-events` (gateway secret); `GET /api/notify/gateway/pair`, `GET /api/notify/gateway/pair-svg`, `POST /api/notify/gateway/pair-phone` [token] |
| Pengiriman (§20, §21) | `GET /api/notify/dispatch?date=` (rows + settings), `POST /api/notify/dispatch/mark` {doIds, action: delayed, date?} [token], `POST /api/notify/dispatch/undo` {doId} [token], `PUT /api/notify/dispatch/settings` (partial: remindHour, remindNumbers, scheduleSource, coordGroupJid, coordGroupName, morningNotice, morningHour, salesAdminNumber, warehouseNumber, escalationNumber, replyAgent, replyDebounceS) [token], `POST /api/notify/holds/:id/keep` [token] |
| Kontrol DO (§23) | `GET /kontrol-do` (page; `/kirim` redirects to `#gerbang`), `GET /api/kd/status`. Role views send `x-kd-role` + `x-kd-pin`; writes record `x-kd-actor`; the admin token opens all; 8 wrong PINs per IP per 10 min → 429. **Admin/manager:** `GET /api/kd/queue?date=`, `GET /api/kd/log?doRef=`, `POST /api/kd/plan` {doRefs, date, mode, driver?, driverPhone?, plate?, trip?, ekspedisiName?, ekspedisiContact?, note?, reason?}, `POST /api/kd/manual`, `POST /api/kd/drivers` {name, phone?, kind?, defaultPlate?, vendor?, active?}, `POST /api/kd/vehicles`, `POST /api/kd/import?date=&apply=1` (multipart; without `apply` = preview; applied uploads logged), `POST /api/kd/tunda` {doRef, date\|null}, `POST /api/kd/kirim-sekarang` {doRef}, `POST /api/kd/batal` {doRef, reason?}, `POST /api/kd/resend` {doRef, reason}, `GET /api/kd/feed?days=&all=1`, `POST /api/kd/feed/seen` {ids\|all}, `GET /api/kd/dash?date=`, `GET /api/kd/export?kind=do\|bulanan\|trip&from=&to=` (.xlsx, ≤ 3 months). **Admin/manager/sales:** `GET /api/kd/find?q=`. **Manager:** `GET/POST /api/kd/guards`, `POST /api/kd/priority` {doRef, on}, `GET /api/kd/metrics?from=&to=`. **Admin:** `POST /api/kd/spb/sent` {doRefs, sent}. **Accounting:** `GET/POST /api/kd/spb` {doRef, received, receiverName?}. **Gate** (guard's own PIN in `x-kd-pin`): `GET /api/kd/gate`, `POST /api/kd/gate/exit` {planIds, plate?, driver?, reason?}, `POST /api/kd/gate/undo/:departureId`. **Token:** `PUT /api/kd/access` {role, pin\|null}, `GET /api/notify/groups` |
| Order backbone | `GET /api/orders/events?so_no=&type=`, `GET /api/orders/sync-status`, `GET /api/orders/do-timing` (aggregate DO timing, counts only) [token], `POST /api/erp/webhook` (HMAC) |
| wa-gateway | `POST /send` (text, `image_b64`, or `contact: {name, phone}`; `to_pn` may be a group JID `…@g.us` for internal messages), `GET /groups`, `POST /check`, `GET /health`, `GET /pair`, `POST /pair/phone`, `GET /healthz` — see `apps/wa-gateway/README.md` |

## Appendix E — Decision log

| Date | Decision | By |
|---|---|---|
| 2026-11-10 | Customer notifications as a LeadScout module | Owner |
| 2026-11-10 | MVP without Finance approval; 3 movements | Owner |
| 2026-11-10 | whatsmeow (linked device, LID-aware) over BSP / Qontak | Owner |
| 2026-11-10 | Recipient = `kontak_penerima`; delivery wording "dijadwalkan kirim" | Owner |
| 2026-11-10 | Sales CC in MVP; stub-first test pipeline | Owner |
| 2026-11-10 | Event backbone + outbox architecture (§5) | Spec |
| 2026-11-10 | ERP verified by full sweep; auto-ontology not run (no NVIDIA key) | Spec |
| 2026-11-10 | Selaras is the single source of truth: send on ERP movement (webhook when available, 60 s poll until then); rep = Selaras sales on the SO, vertical-agnostic | Owner |
| 2026-11-12 | Pesan tab on /notify: WhatsApp-style conversations; admins may reply, only to numbers that wrote in | Owner |
| 2026-11-12 | The platform receives photos: stored, shown in Pesan, forwarded to the rep as photos | Owner |
| 2026-11-17 | "Dijadwalkan" and "dikirimkan" are separate phases. Customers are told when goods leave and when a delivery slips (MV4, MV5) | Owner |
| 2026-11-17 | Departure and delays are marked by staff on the Pengiriman tab (the ERP has no signal, §20); unmarked deliveries only trigger a staff reminder, never a customer message | Owner |
| 2026-11-23 | First message on Finance approval (`approval_new` = Approved), with a DO-first fallback; wording says "dikonfirmasi", never "dibayar" (§21.1) | Owner |
| 2026-11-23 | D10: CBD, COD and Tempo all get the confirmation on approval; Finance approval is the "cleared" point | Owner |
| 2026-11-23 | Production milestone removed (§21.2) | Owner |
| 2026-11-23 | Delivery is two steps, both from XTable: Dijadwalkan (new DO, `sj_date`) and Sedang dikirim (warehouse fills `no_kendaraan`/`driver`/`delivery_date` at departure). Berangkat button removed; 08:00 "dikirim hari ini" as interim. Supersedes the 2026-11-17 departure row (§21.3) | Owner; warehouse process and field-edit checks pending |
| 2026-11-23 | Customer replies are classified by an agent and routed to the rep with a summary; the customer gets an automated-service notice plus the rep's contact card; the agent never answers or agrees to anything (§21.4) | Owner |
| 2026-11-23 | Reschedule requests: routed as `ubah_jadwal`, predictive messages held, new date confirmed only by an XTable `sj_date` edit (Tunda as fallback) (§21.5) | Owner; `sj_date` edit check pending |
| 2026-12-04 | "Sedang dikirim" only after the factory confirms the goods HAVE LEFT: a "Sudah dikirim" button on a separate phone page /kirim with its own PIN; plate number required, driver optional, "Truk sudah keluar gerbang?" confirmation; 2-minute undo. XTable vehicle/driver fields no longer trigger it. The 08:00 "dikirim hari ini" message is turned off. Supersedes the 2026-11-23 departure row (§22) | Owner |
| 2026-12-10 | D11: Kontrol DO (Lovable) is rebuilt inside LeadScout with full functionality, fed by Selaras, wired to Kabar Pesanan; the Lovable app retires after a parallel run (§23) | Owner |
| 2026-12-10 | D12: "Pengiriman dijadwalkan" is sent when the warehouse admin assigns the DO to a truck/driver for a date, not when the DO is created (§23.6) | Owner |
| 2026-12-10 | D13: Security presses the exit at the gate against the pre-filled plan and corrects it if different; supersedes the factory typing plate/driver (§22) | Owner |
| 2026-12-10 | D14: One PIN per guard; the PIN identifies the guard (§23.5) | Owner |
| 2026-12-10 | Order changes forwarded to sales only; 13:00 reminder to one internal group; Tunda is one HO action; status answers are templates; "tanggal belum pasti" internal only (§23.2) | PPIC session |
| 2026-12-10 | §23 built behind a switch: "Dijadwalkan" stays on DO creation until the owner flips Konfigurasi to "DO direncanakan" at the cut-over; the gate's Keluar replaces /kirim at once (§23.13) | Build |
| 2026-12-13 | Kontrol DO's workflow is the factory SOP: the rebuild keeps its steps, screens and statuses and changes only the data plumbing (§23.1) | Owner |
| 2026-12-13 | D15: XTable is the source of the DO list; no daily Excel upload; Excel only as an emergency fallback and for history import (§23.8) | Owner |
| 2026-12-13 | D16: re-sent goods get a fresh "Pengiriman dijadwalkan" marked pengiriman ulang; D17: guard types the plate for app couriers; D18: hired-truck costs leave planning and go to a later Finance module matched against recorded trips; D19: warehouse admin cleans the driver list (§23.2) | Owner |
| 2026-12-13 | Revised §23 built: statuses incl. Perlu dikirim ulang and Prioritas Manager, driver types, no cost in planning, gate reasons and Centang semua, trips, SPB dikirim pabrik, change feed, Cek status, metrics, exports, Excel fallback logged (§23.13) | Build |
| 2026-12-13 | Kontrol DO's buttons read from its code (§23.14). Changes C1 (pending reason, six categories), C2 (seen per role) and C3 (Kirim ulang from the gate) added as WP-9i | PM |
| 2026-12-13 | WP-9i built: pending reason with six categories (required on Tunda and Kirim ulang, shown on queue, gate, Cek status, export and metrics), seen per role, Barang kembali and "Tidak jadi keluar" at the gate (§23.14 "Build") | Build |
| 2026-12-23 | D12 switch set to "DO direncanakan" (schedule_source = plan) while still in shadow: the pre-cap audit found "Dijadwalkan" on Selaras' DO date announced a day later than Kontrol DO's plan for 9 of 132 DOs, and 11 DO numbers changed in Selaras after the message. Gateway caps raised to 150/hour, 1,500/day; automated replies to customers now only when live | Owner |
