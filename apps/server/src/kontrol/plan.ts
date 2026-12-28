/**
 * Kontrol DO — the delivery plan (PRD §23, WP-9b/9c/9e).
 *
 * Every live Selaras DO (and every manual DO the admin types in) is either
 * unplanned ("belum direncanakan"), planned for a date (driver + truck + trip,
 * or Diambil, or Ekspedisi), delayed without a date, out (the gate let it
 * through), or cancelled from the plan by HO.
 *
 * D12: the customer hears "Pengiriman dijadwalkan" when a Selaras DO is
 * planned, not when it is created: the first plan of a DO is an order event
 * `do.planned:{do_id}:{date}`; a plan moved to another date after that is a
 * `do.rescheduled` (the Tunda path of §20), which tells the customer the
 * schedule changed. A new driver or truck on the same date tells nobody; it
 * is logged and shows as "Driver berubah" for sales.
 *
 * Manual DOs (A-, TS, TO series) are not in Selaras, have no SO there, and so
 * never message a customer; they are planned, ticked out and tracked for SPB
 * like any other.
 */
import { normalizeNumber } from "@kencana/core";
import type { Sql } from "../db/client.js";
import { insertEvents } from "../events/store.js";
import { DispatchError, markDispatch } from "../notify/dispatch.js";
import { normalizePlate } from "../notify/factory.js";
import { addDaysIso } from "../notify/messages.js";
import { wibDate } from "../notify/rules.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

export const MODES = ["antar", "diambil", "ekspedisi"] as const;
export type PlanMode = (typeof MODES)[number];
/**
 * planned · out · delayed (Tunda) · cancelled (Batal) · resend ("Perlu dikirim
 * ulang": it went out and came back, D16) · unplanned (a row that only carries
 * the "Prioritas Manager" flag). "Tanpa supir" is a planned delivery with
 * neither driver nor truck.
 */
export type PlanStatus = "planned" | "out" | "delayed" | "cancelled" | "resend" | "unplanned";
export const DRIVER_KINDS = ["inhouse", "hired", "app"] as const;
export type DriverKind = (typeof DRIVER_KINDS)[number];
/** How far back a live Selaras DO that never went out is still in the queue. */
export const QUEUE_LOOKBACK_DAYS = 14;
/** Planning ahead: DOs due up to this many days after the day shown are offered. */
export const QUEUE_AHEAD_DAYS = 2;
const SENT = ["sent", "queued", "stubbed"];
const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** A standard ACP sheet (1220 × 2440 mm), as Kontrol DO counts m². */
export const SHEET_M2 = 2.98;

export const isManualRef = (ref: string) => ref.startsWith("m:");

// ── §23.14 C1: why a DO is held ("alasan tertunda") ──────────────────────────

/** Kontrol DO's fixed list. Internal only: never in a customer message. */
export const HOLD_REASONS = {
  rework: "Proses rework",
  produksi: "Tunggu hasil produksi",
  stok: "Barang belum siap / stok kurang",
  kendaraan: "Kendala kendaraan / supir",
  customer: "Permintaan customer",
  lain: "Kendala lainnya",
} as const;
export type HoldCode = keyof typeof HOLD_REASONS;
export interface Hold {
  code: HoldCode;
  note: string | null;
}
export const isHoldCode = (c: unknown): c is HoldCode => typeof c === "string" && Object.hasOwn(HOLD_REASONS, c);

/** Validates a category (+ note). `lain` needs a note. */
export function parseHold(code: unknown, note: unknown): Hold {
  const c = typeof code === "string" ? code.trim().toLowerCase() : "";
  if (!isHoldCode(c)) throw new DispatchError("Pilih alasan tertunda (rework, produksi, stok, kendaraan, customer, atau lainnya).");
  const n = typeof note === "string" ? note.trim().slice(0, 200) || null : null;
  if (c === "lain" && !n) throw new DispatchError("Alasan \"lainnya\": tulis keterangannya.");
  return { code: c, note: n };
}

/** Words that mark a Keterangan as a hold at all (an ordinary note such as "telp dulu" is not). */
const HOLD_TEXT = /pending|tunda|tertunda|hold|belum\s*siap|rework|tunggu|kurang\s*stok|stok\s*kurang/i;
const HOLD_WORDS: [HoldCode, RegExp][] = [
  ["rework", /rework/i],
  ["produksi", /produksi/i],
  ["stok", /stok|stock|belum\s*siap/i],
  ["kendaraan", /kendaraan|supir|sopir|armada|truk|truck/i],
  ["customer", /customer|pelanggan|konsumen|permintaan/i],
];

/**
 * Excel fallback and history import: Kontrol DO's own codes are taken as they
 * are; free text that reads as a hold is mapped by keyword, else `lain` with the
 * text as the note. Anything else is not a hold (null).
 */
export function holdFromText(text: string | null | undefined): Hold | null {
  const t = text?.trim();
  if (!t) return null;
  if (isHoldCode(t.toLowerCase())) return { code: t.toLowerCase() as HoldCode, note: null };
  if (!HOLD_TEXT.test(t)) return null;
  const hit = HOLD_WORDS.find(([, re]) => re.test(t));
  return hit ? { code: hit[0], note: t.slice(0, 200) } : { code: "lain", note: t.slice(0, 200) };
}

export const holdLabel = (code: string | null | undefined, note?: string | null): string | null =>
  code ? `${HOLD_REASONS[code as HoldCode] ?? code}${note ? `: ${note}` : ""}` : null;

/** Who made a change (Kontrol DO's "sumber"). */
export type ChangeSource = "admin" | "manager" | "gate" | "excel" | "system";
/** The change feed's two readers (§23.14 C2). */
export type FeedRole = "admin" | "manager";

export interface PlanRow {
  id: string;
  do_ref: string;
  source: "selaras" | "manual";
  no_do: string;
  so_no: string | null;
  plan_date: string | null;
  mode: PlanMode;
  driver_id: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  vehicle_plate: string | null;
  trip: number;
  ekspedisi_name: string | null;
  ekspedisi_contact: string | null;
  status: PlanStatus;
  note: string | null;
  out_at: Date | null;
  out_by: string | null;
  departure_id: string | null;
  resend_n: number;
  priority: boolean;
  hold_reason: HoldCode | null;
  hold_note: string | null;
}

const PLAN_COLS = `id::text, do_ref, source, no_do, so_no, to_char(plan_date, 'YYYY-MM-DD') as plan_date, mode,
  driver_id::text, driver_name, driver_phone, vehicle_plate, trip, ekspedisi_name, ekspedisi_contact,
  status, note, out_at, out_by, departure_id::text, resend_n, priority, hold_reason, hold_note`;

// ── The DO universe ──────────────────────────────────────────────────────────

export interface QueueRow {
  do_ref: string;
  source: "selaras" | "manual";
  no_do: string;
  so_no: string | null;
  sj_date: string | null;
  customer: string | null;
  address: string | null;
  sales: string | null;
  cara_kirim: string | null;
  sheets: number;
  m2: number;
  items: string | null;
  plan_id: string | null;
  plan_date: string | null;
  mode: PlanMode | null;
  driver_name: string | null;
  driver_phone: string | null;
  vehicle_plate: string | null;
  trip: number | null;
  ekspedisi_name: string | null;
  ekspedisi_contact: string | null;
  status: PlanStatus;
  note: string | null;
  out_at: Date | null;
  out_by: string | null;
  departure_id: string | null;
  /** The latest driver change on this plan ("A → B"), for sales. */
  driver_change: string | null;
  /** The customer's message status for "dijadwalkan" / "sedang dikirim" (latest). */
  msg_status: string | null;
  /** Days since the DO's own date (sj_date or the manual DO's day), for the queue. */
  age_days: number | null;
  /** The planned driver's type (D17: "app" = the guard types the plate). */
  driver_kind: DriverKind | null;
  resend_n: number;
  priority: boolean;
  /** §23.14 C1: why it is held (internal). */
  hold_reason: HoldCode | null;
  hold_note: string | null;
}

/**
 * The queue's start date: unplanned Selaras DOs dated (and created) before it
 * were handled in the old Kontrol DO and stay out of the queue. Null = no cut.
 */
export async function queueSince(db: AnySql): Promise<string | null> {
  const [s] = await db<{ v: string | null }[]>`select to_jsonb(s) ->> 'kd_queue_since' as v from notify_settings s where id = 1`;
  return s?.v && ISO.test(s.v) ? s.v : null;
}

export async function setQueueSince(db: AnySql, date: string | null): Promise<void> {
  if (date !== null && !ISO.test(date)) throw new DispatchError("Tanggal harus berformat YYYY-MM-DD.");
  await db`update notify_settings set kd_queue_since = ${date}::date where id = 1`;
}

/**
 * How many live Selaras DOs in the queue's window the start date hides
 * (never planned, never out in LeadScout), for the Dashboard's note.
 */
export async function hiddenByQueueSince(db: AnySql, date: string): Promise<{ since: string | null; n: number }> {
  const since = await queueSince(db);
  if (!since) return { since, n: 0 };
  const [r] = await db<{ n: number }[]>`
    select count(*)::int as n from erp_do_header d
     where d.deleted_at is null and lower(coalesce(d.cancel_order, '')) <> 'yes'
       and d.sj_date between ${addDaysIso(date, -QUEUE_LOOKBACK_DAYS)}::date and ${addDaysIso(date, QUEUE_AHEAD_DAYS)}::date
       and d.sj_date < ${since}::date
       and (coalesce(d.do_created_at, d.erp_created_at) at time zone 'UTC')::date < ${since}::date
       and not exists (select 1 from kd_plan p where p.do_ref = d.id)
       and not exists (select 1 from notify_departures x where x.do_id = d.id and x.undone_at is null)`;
  return { since, n: r?.n ?? 0 };
}

/**
 * Every DO relevant to `date`: live DOs not out yet (due up to QUEUE_AHEAD_DAYS
 * after `date`, back to QUEUE_LOOKBACK_DAYS before), plus anything planned
 * for or let out on `date`.
 */
export async function queue(db: AnySql, date: string): Promise<QueueRow[]> {
  const from = addDaysIso(date, -QUEUE_LOOKBACK_DAYS);
  const to = addDaysIso(date, QUEUE_AHEAD_DAYS);
  const since = await queueSince(db);
  return db<QueueRow[]>`
    with sel as (
      select d.id as do_ref, 'selaras'::text as source, coalesce(d.no_sj, d.id) as no_do, d.so_no,
             d.sj_date, d.cara_kirim, null::text as m_customer, null::text as m_address, null::text as m_items,
             null::numeric as m_sheets, null::numeric as m_m2
        from erp_do_header d
       where d.deleted_at is null and lower(coalesce(d.cancel_order, '')) <> 'yes'
         and (d.sj_date between ${from}::date and ${to}::date
              or exists (select 1 from kd_plan p where p.do_ref = d.id and p.status <> 'cancelled'))
         -- Before the queue's start date and never touched here: handled in the old Kontrol DO.
         and (${since}::date is null or d.sj_date >= ${since}::date
              or (coalesce(d.do_created_at, d.erp_created_at) at time zone 'UTC')::date >= ${since}::date
              or exists (select 1 from kd_plan p where p.do_ref = d.id)
              or exists (select 1 from notify_departures x where x.do_id = d.id and x.undone_at is null))
    ), man as (
      select 'm:' || m.id as do_ref, 'manual'::text as source, m.no_do, m.so_no,
             (m.created_at at time zone 'Asia/Jakarta')::date as sj_date, null::text as cara_kirim,
             m.customer as m_customer, m.address as m_address, m.items as m_items, m.sheets as m_sheets, m.m2 as m_m2
        from kd_manual_do m
       where m.cancelled_at is null
    ), u as (select * from sel union all select * from man)
    select u.do_ref, u.source, u.no_do, u.so_no, to_char(u.sj_date, 'YYYY-MM-DD') as sj_date,
           coalesce(u.m_customer, h.customer_name_text) as customer, coalesce(u.m_address, h.alamat_kirim) as address,
           h.sales_name_text as sales, u.cara_kirim,
           coalesce(u.m_sheets, ln.sheets, 0)::float8 as sheets, coalesce(u.m_m2, ln.m2, 0)::float8 as m2,
           coalesce(u.m_items, ln.items) as items,
           p.id::text as plan_id, to_char(p.plan_date, 'YYYY-MM-DD') as plan_date, p.mode, p.driver_name, p.driver_phone,
           p.vehicle_plate, p.trip, p.ekspedisi_name, p.ekspedisi_contact, coalesce(p.status, 'unplanned') as status,
           p.note, coalesce(p.out_at, legacy.departed_at) as out_at, coalesce(p.out_by, legacy.by_name) as out_by,
           coalesce(p.departure_id, legacy.id)::text as departure_id,
           chg.change as driver_change, msg.status as msg_status,
           (${date}::date - u.sj_date) as age_days,
           dr.kind as driver_kind, coalesce(p.resend_n, 0) as resend_n, coalesce(p.priority, false) as priority,
           p.hold_reason, p.hold_note
      from u
      left join kd_plan p on p.do_ref = u.do_ref
      left join kd_drivers dr on dr.id = p.driver_id
      left join lateral (
        select customer_name_text, alamat_kirim, sales_name_text from erp_so_header
         where po_no = u.so_no order by erp_updated_at desc nulls last limit 1) h on u.source = 'selaras'
      left join lateral (
        select sum(l.qty_delivered) as sheets,
               round(sum(l.qty_delivered * case when coalesce(sl.th_panel, 0) > 0 then ${SHEET_M2}::numeric else 0 end)::numeric, 2) as m2,
               string_agg(nullif(trim(coalesce(l.item_details, '')), '') || ' × ' || trim(to_char(l.qty_delivered, 'FM999999990.##')), '; ' order by l.id) as items
          from erp_do_line l left join erp_so_line sl on sl.id = l.so_item_no
         where l.sj_id = u.do_ref and l.deleted_at is null) ln on u.source = 'selaras'
      -- §22 presses on /kirim before Kontrol DO existed count as out.
      left join lateral (
        select x.id, x.departed_at, x.by_name from notify_departures x
         where x.do_id = u.do_ref and x.undone_at is null and x.plan_id is null limit 1) legacy on p.id is null
      left join lateral (
        -- A change, not the first assignment: the latest log row that replaced a named driver.
        select g.from_v || ' → ' || coalesce(g.to_v, 'Belum ada supir') as change
          from kd_plan_log g where g.plan_id = p.id and g.field = 'driver' and g.from_v is not null
         order by g.at desc, g.id desc limit 1) chg on true
      left join lateral (
        select l.status from notify_ledger l
         where u.source = 'selaras' and l.subject_ref = u.do_ref and l.recipient_role = 'customer'
           and l.milestone in ('delivery_scheduled', 'delivery_changed', 'delivery_departed')
         order by l.id desc limit 1) msg on true
     where (
             -- not out yet (and not dropped from the plan)
             (coalesce(p.status, 'unplanned') in ('unplanned', 'planned', 'delayed', 'resend') and legacy.id is null)
             -- or it belongs to this day
             or p.plan_date = ${date}::date
             or ((coalesce(p.out_at, legacy.departed_at) at time zone 'Asia/Jakarta')::date = ${date}::date)
           )
     order by u.sj_date nulls last, u.no_do
  `;
}

/**
 * "Cek status DO" (§23.3): any DO, any date, by DO, SO, customer or driver.
 * Selaras DOs from the last 180 days plus every manual DO.
 */
export async function findDo(db: AnySql, q: string, today: string): Promise<QueueRow[]> {
  const needle = q.trim().slice(0, 60);
  if (needle.length < 3) return [];
  const like = `%${needle.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const from = addDaysIso(today, -180);
  return db<QueueRow[]>`
    with u as (
      select d.id as do_ref, 'selaras'::text as source, coalesce(d.no_sj, d.id) as no_do, d.so_no, d.sj_date, d.cara_kirim,
             null::text as m_customer, null::text as m_address, (d.deleted_at is not null or lower(coalesce(d.cancel_order, '')) = 'yes') as dead
        from erp_do_header d
       where d.sj_date >= ${from}::date
      union all
      select 'm:' || m.id, 'manual', m.no_do, m.so_no, (m.created_at at time zone 'Asia/Jakarta')::date, null,
             m.customer, m.address, m.cancelled_at is not null
        from kd_manual_do m
    )
    select u.do_ref, u.source, u.no_do, u.so_no, to_char(u.sj_date, 'YYYY-MM-DD') as sj_date,
           coalesce(u.m_customer, h.customer_name_text) as customer, coalesce(u.m_address, h.alamat_kirim) as address,
           h.sales_name_text as sales, u.cara_kirim, 0::float8 as sheets, 0::float8 as m2, null::text as items,
           p.id::text as plan_id, to_char(p.plan_date, 'YYYY-MM-DD') as plan_date, p.mode, p.driver_name, p.driver_phone,
           p.vehicle_plate, p.trip, p.ekspedisi_name, p.ekspedisi_contact,
           case when u.dead then 'cancelled' else coalesce(p.status, case when x.id is not null then 'out' else 'unplanned' end) end as status,
           p.note, coalesce(p.out_at, x.departed_at) as out_at, coalesce(p.out_by, x.by_name) as out_by,
           coalesce(p.departure_id, x.id)::text as departure_id, null::text as driver_change, null::text as msg_status,
           (${today}::date - u.sj_date) as age_days, null::text as driver_kind,
           coalesce(p.resend_n, 0) as resend_n, coalesce(p.priority, false) as priority, p.hold_reason, p.hold_note
      from u
      left join kd_plan p on p.do_ref = u.do_ref
      left join lateral (
        select customer_name_text, alamat_kirim, sales_name_text from erp_so_header
         where po_no = u.so_no order by erp_updated_at desc nulls last limit 1) h on u.source = 'selaras'
      left join lateral (
        select y.id, y.departed_at, y.by_name from notify_departures y
         where y.do_id = u.do_ref and y.undone_at is null and y.returned_at is null order by y.id desc limit 1) x on p.id is null
     where u.no_do ilike ${like} or u.so_no ilike ${like} or coalesce(u.m_customer, h.customer_name_text) ilike ${like}
        or p.driver_name ilike ${like} or p.vehicle_plate ilike ${like}
     order by u.sj_date desc nulls last
     limit 30`;
}

// ── Lists: drivers, vehicles ─────────────────────────────────────────────────

export interface DriverRow {
  id: string;
  name: string;
  phone_e164: string | null;
  kind: DriverKind;
  default_plate: string | null;
  vendor: string | null;
  active: boolean;
}

export async function drivers(db: AnySql): Promise<DriverRow[]> {
  return db`select id::text, name, phone_e164, kind, default_plate, vendor, active from kd_drivers order by active desc, name`;
}

/** Kontrol DO's placeholders for app couriers ("Aplikasi", "Aplikasi2", "Deliveree") are app drivers (D17). */
export function guessDriverKind(name: string): DriverKind | null {
  return /^(aplikasi\s*\d*|deliveree|lalamove|gojek|grab|go-?box|maxim)\b/i.test(name.trim()) ? "app" : null;
}

export async function vehicles(db: AnySql): Promise<{ id: string; plate: string; owner: string; note: string | null; active: boolean }[]> {
  return db`select id::text, plate, owner, note, active from kd_vehicles order by active desc, plate`;
}

/** Find or add a driver by name (the Excel and the plan form both type names). */
export async function ensureDriver(
  db: AnySql,
  name: string,
  phone: string | null,
): Promise<{ id: string; name: string; phone: string | null; kind: DriverKind; defaultPlate: string | null }> {
  const clean = name.trim().replace(/\s+/g, " ").slice(0, 60);
  phone = phone ? normalizeNumber(phone) : null;
  const kind = guessDriverKind(clean) ?? "inhouse";
  const [d] = await db<{ id: string; name: string; phone_e164: string | null; kind: DriverKind; default_plate: string | null }[]>`
    insert into kd_drivers (name, phone_e164, kind) values (${clean}, ${phone}, ${kind})
    on conflict (lower(name)) do update set phone_e164 = coalesce(kd_drivers.phone_e164, excluded.phone_e164), active = true
    returning id::text, name, phone_e164, kind, default_plate`;
  return { id: d!.id, name: d!.name, phone: d!.phone_e164, kind: d!.kind, defaultPlate: d!.default_plate };
}

export async function ensureVehicle(db: AnySql, plate: string): Promise<void> {
  await db`insert into kd_vehicles (plate) values (${plate}) on conflict (plate) do update set active = true`;
}

// ── Manual DOs ───────────────────────────────────────────────────────────────

export interface ManualInput {
  noDo: string;
  soNo?: string | null;
  customer?: string | null;
  phone?: string | null;
  address?: string | null;
  items?: string | null;
  sheets?: number | null;
  m2?: number | null;
  by: string;
}

/** More than any panel's m² per sheet (the largest are under 10). */
export const MAX_M2_PER_SHEET = 20;

/**
 * m² for a manual DO. "2,977" and "14,884" (three decimals) read as thousands
 * come out 1,000 times too big; the sheet count tells the two apart.
 */
export function plausibleM2(sheets: number | null, m2: number | null): number | null {
  if (m2 == null || sheets == null || sheets <= 0 || m2 / sheets <= MAX_M2_PER_SHEET) return m2;
  return m2 / 1000 / sheets <= MAX_M2_PER_SHEET ? m2 / 1000 : m2;
}

export async function addManualDo(db: AnySql, m: ManualInput): Promise<{ doRef: string }> {
  const no = m.noDo.trim().replace(/^:+\s*/, "").slice(0, 60);
  if (!no) throw new DispatchError("No. DO wajib diisi.");
  const [dup] = await db`select id from kd_manual_do where no_do = ${no} and cancelled_at is null`;
  if (dup) throw new DispatchError(`DO manual ${no} sudah ada.`, 409);
  const sheets = m.sheets != null && Number.isFinite(m.sheets) ? m.sheets : null;
  const m2 = m.m2 != null && Number.isFinite(m.m2) ? plausibleM2(sheets, m.m2) : sheets != null ? Math.round(sheets * SHEET_M2 * 100) / 100 : null;
  const [r] = await db<{ id: string }[]>`
    insert into kd_manual_do (no_do, so_no, customer, phone, address, items, sheets, m2, created_by)
    values (${no}, ${m.soNo?.trim() || null}, ${m.customer?.trim() || null}, ${m.phone?.trim() || null},
            ${m.address?.trim() || null}, ${m.items?.trim() || null}, ${sheets}, ${m2}, ${m.by})
    returning id::text`;
  return { doRef: `m:${r!.id}` };
}

// ── Plans ────────────────────────────────────────────────────────────────────

export interface PlanInput {
  doRef: string;
  date: string;
  mode: PlanMode;
  /** antar: the driver's name (picked or typed; added to the list). */
  driver?: string | null;
  driverPhone?: string | null;
  plate?: string | null;
  trip?: number | null;
  ekspedisiName?: string | null;
  ekspedisiContact?: string | null;
  note?: string | null;
  /** Why it changed (the change feed); optional. Costs are not entered here (D18). */
  reason?: string | null;
  by: string;
  now: Date;
}

interface DoFacts {
  doRef: string;
  source: "selaras" | "manual";
  noDo: string;
  soNo: string | null;
  sjDate: string | null;
}

async function loadDo(tx: AnySql, doRef: string): Promise<DoFacts> {
  if (isManualRef(doRef)) {
    const [m] = await tx<{ no_do: string; so_no: string | null; cancelled: boolean }[]>`
      select no_do, so_no, cancelled_at is not null as cancelled from kd_manual_do where id = ${doRef.slice(2)}`;
    if (!m || m.cancelled) throw new DispatchError("DO manual tidak ditemukan.", 404);
    return { doRef, source: "manual", noDo: m.no_do, soNo: m.so_no, sjDate: null };
  }
  const [d] = await tx<{ no_sj: string | null; so_no: string | null; sj: string | null; live: boolean }[]>`
    select no_sj, so_no, to_char(sj_date, 'YYYY-MM-DD') as sj,
           (deleted_at is null and lower(coalesce(cancel_order, '')) <> 'yes') as live
      from erp_do_header where id = ${doRef} for update`;
  if (!d) throw new DispatchError("Surat jalan tidak ditemukan.", 404);
  if (!d.live) throw new DispatchError(`${d.no_sj ?? doRef} sudah dibatalkan di Selaras.`, 409);
  return { doRef, source: "selaras", noDo: d.no_sj ?? doRef, soNo: d.so_no, sjDate: d.sj };
}

export async function logChange(
  tx: AnySql,
  plan: { id: string; do_ref: string },
  field: string,
  from: unknown,
  to: unknown,
  by: string,
  reason: string | null = null,
  extra: { source?: ChangeSource | null; hold?: HoldCode | null } = {},
): Promise<void> {
  const f = from == null || from === "" ? null : String(from);
  const t = to == null || to === "" ? null : String(to);
  if (f === t) return;
  await tx`insert into kd_plan_log (plan_id, do_ref, field, from_v, to_v, by_name, reason, source, hold_reason)
           values (${plan.id}, ${plan.do_ref}, ${field}, ${f}, ${t}, ${by}, ${reason?.trim().slice(0, 200) || null},
                   ${extra.source ?? null}, ${extra.hold ?? null})`;
}

/** True when a plan is complete enough to tell the customer (D12). */
export function announceable(p: { mode: PlanMode; driver_name: string | null; vehicle_plate: string | null; ekspedisi_name: string | null }): boolean {
  if (p.mode === "diambil") return true;
  if (p.mode === "ekspedisi") return Boolean(p.ekspedisi_name);
  return Boolean(p.driver_name || p.vehicle_plate);
}

export interface SaveResult {
  planId: string;
  doRef: string;
  /** What the customer will hear: "scheduled", "changed", or null (nothing). */
  told: "scheduled" | "changed" | null;
}

/** Create or change a DO's plan; logs every field that changed, then tells the customer when due. */
export async function savePlan(db: AnySql, input: PlanInput): Promise<SaveResult> {
  const today = wibDate(input.now);
  if (!ISO.test(input.date)) throw new DispatchError("Tanggal harus berformat YYYY-MM-DD.");
  if (input.date < today) throw new DispatchError("Tanggal rencana tidak boleh sebelum hari ini.");
  if (!MODES.includes(input.mode)) throw new DispatchError("Cara kirim harus antar, diambil, atau ekspedisi.");
  let plate: string | null = null;
  if (input.plate != null && input.plate.trim()) {
    plate = normalizePlate(input.plate);
    if (!plate) throw new DispatchError(`No. polisi "${input.plate}" tidak dikenali. Contoh: B 9012 KCN.`);
  }
  const trip = input.trip == null ? 1 : Math.trunc(Number(input.trip));
  if (!Number.isFinite(trip) || trip < 1 || trip > 9) throw new DispatchError("Rit harus 1–9.");
  const exName = input.ekspedisiName?.trim().slice(0, 80) || null;
  if (input.mode === "ekspedisi" && !exName) throw new DispatchError("Nama ekspedisi wajib diisi.");
  const reason = input.reason?.trim().slice(0, 200) || null;

  const out = await db.begin(async (tx: AnySql) => {
    const facts = await loadDo(tx, input.doRef);
    let driver: { id: string | null; name: string | null; phone: string | null } = { id: null, name: null, phone: null };
    if (input.mode === "antar" && input.driver?.trim()) {
      const d = await ensureDriver(tx, input.driver, input.driverPhone?.trim() || null);
      driver = { id: d.id, name: d.name, phone: d.phone };
      // D17: an app courier's plate is unknown until it arrives; the guard types it at the gate.
      if (d.kind === "app") plate = null;
      // A driver with a usual truck: that truck unless another is given.
      else if (!plate && d.defaultPlate) plate = d.defaultPlate;
    }
    if (plate) await ensureVehicle(tx, plate);
    const fields = {
      plan_date: input.date,
      mode: input.mode,
      driver_id: driver.id,
      driver_name: driver.name,
      driver_phone: driver.phone,
      vehicle_plate: input.mode === "diambil" ? null : plate,
      trip: input.mode === "antar" ? trip : 1,
      ekspedisi_name: input.mode === "ekspedisi" ? exName : null,
      ekspedisi_contact: input.mode === "ekspedisi" ? input.ekspedisiContact?.trim().slice(0, 60) || null : null,
      note: input.note?.trim().slice(0, 200) || null,
    };
    const [cur] = (await tx.unsafe(`select ${PLAN_COLS} from kd_plan where do_ref = $1 for update`, [input.doRef])) as PlanRow[];
    if (cur?.status === "out") throw new DispatchError(`${facts.noDo} sudah keluar gerbang; rencananya tidak bisa diubah.`, 409);
    let plan: PlanRow;
    if (!cur) {
      const [p] = (await tx.unsafe(
        `insert into kd_plan (do_ref, source, no_do, so_no, plan_date, mode, driver_id, driver_name, driver_phone, vehicle_plate,
                              trip, ekspedisi_name, ekspedisi_contact, note, status, created_by, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'planned', $15, $15)
         returning ${PLAN_COLS}`,
        [input.doRef, facts.source, facts.noDo, facts.soNo, fields.plan_date, fields.mode, fields.driver_id, fields.driver_name,
         fields.driver_phone, fields.vehicle_plate, fields.trip, fields.ekspedisi_name, fields.ekspedisi_contact,
         fields.note, input.by],
      )) as PlanRow[];
      plan = p!;
      await logChange(tx, plan, "rencana", null, `${fields.plan_date} · ${fields.mode}`, input.by, reason);
      if (fields.driver_name) await logChange(tx, plan, "driver", null, fields.driver_name, input.by, reason);
    } else {
      const wasDate = cur.status === "delayed" ? "belum pasti" : cur.status === "unplanned" ? null : cur.plan_date;
      if (cur.status === "unplanned") await logChange(tx, cur, "rencana", null, `${fields.plan_date} · ${fields.mode}`, input.by, reason);
      else await logChange(tx, cur, "tanggal", wasDate, fields.plan_date, input.by, reason);
      await logChange(tx, cur, "cara", cur.status === "unplanned" ? null : cur.mode, fields.mode, input.by, reason);
      await logChange(tx, cur, "driver", cur.driver_name, fields.driver_name, input.by, reason);
      await logChange(tx, cur, "plat", cur.vehicle_plate, fields.vehicle_plate, input.by, reason);
      await logChange(tx, cur, "rit", cur.trip, fields.trip, input.by, reason);
      await logChange(tx, cur, "ekspedisi", cur.ekspedisi_name, fields.ekspedisi_name, input.by, reason);
      if (cur.status === "cancelled" || cur.status === "resend") {
        await logChange(tx, cur, "status", cur.status === "resend" ? "perlu dikirim ulang" : "cancelled", "planned", input.by, reason);
      }
      const [p] = (await tx.unsafe(
        `update kd_plan set plan_date = $2, mode = $3, driver_id = $4, driver_name = $5, driver_phone = $6, vehicle_plate = $7,
                trip = $8, ekspedisi_name = $9, ekspedisi_contact = $10, note = $11, status = 'planned',
                updated_by = $12, updated_at = now()
          where id = $1 returning ${PLAN_COLS}`,
        [cur.id, fields.plan_date, fields.mode, fields.driver_id, fields.driver_name, fields.driver_phone, fields.vehicle_plate,
         fields.trip, fields.ekspedisi_name, fields.ekspedisi_contact, fields.note, input.by],
      )) as PlanRow[];
      plan = p!;
    }
    return { plan, facts };
  });
  const told = await announce(db, out.plan, out.facts, input.by, input.now);
  return { planId: out.plan.id, doRef: input.doRef, told };
}

/** Has the customer been given a date for this Selaras DO (by any path)? */
async function wasAnnounced(db: AnySql, doId: string): Promise<boolean> {
  const [r] = await db<{ yes: boolean }[]>`
    select exists (select 1 from order_events where event_type = 'do.planned' and payload->>'do_id' = ${doId})
        or exists (select 1 from notify_dispatch where do_id = ${doId} and last_mark_id is not null)
        or exists (select 1 from notify_ledger where subject_ref = ${doId} and recipient_role = 'customer'
                     and milestone in ('delivery_scheduled', 'delivery_changed') and status = any(${SENT})) as yes`;
  return Boolean(r?.yes);
}

async function resendAnnounced(db: AnySql, doId: string, n: number): Promise<boolean> {
  const [r] = await db<{ yes: boolean }[]>`
    select exists (select 1 from order_events where event_type = 'do.planned' and payload->>'do_id' = ${doId}
                    and payload->>'resend' = ${String(n)}) as yes`;
  return Boolean(r?.yes);
}

/** D12 switch. Read through to_jsonb so callers work before the §23 migration ran. */
export async function scheduleSource(db: AnySql): Promise<"plan" | "do_created"> {
  const [s] = await db<{ v: string | null }[]>`select to_jsonb(s) ->> 'schedule_source' as v from notify_settings s where id = 1`;
  return s?.v === "plan" ? "plan" : "do_created";
}

/**
 * D12: tell the customer about a Selaras DO's plan. The first plan is a
 * `do.planned` event ("dijadwalkan keluar dari pabrik kami pada …"); a later
 * plan on a different date is a reschedule ("jadwal berubah"). Same date, a
 * new driver or truck: nothing.
 */
async function announce(db: AnySql, plan: PlanRow, facts: DoFacts, by: string, now: Date): Promise<SaveResult["told"]> {
  if (facts.source !== "selaras" || !facts.soNo || !plan.plan_date) return null;
  if (!announceable(plan)) return null;
  if ((await scheduleSource(db)) !== "plan") return null;
  const doId = facts.doRef;
  // D16: goods that came back and are planned again get a fresh "dijadwalkan", marked pengiriman ulang.
  const resend = plan.resend_n > 0 && !(await resendAnnounced(db, doId, plan.resend_n)) ? plan.resend_n : 0;
  if (resend || !(await wasAnnounced(db, doId))) {
    await db.begin(async (tx: AnySql) => {
      // A staff mark made before this plan (e.g. a §20 Tunda) does not supersede it; a later one does.
      const [prior] = await tx<{ m: string | null }[]>`select last_mark_id::text as m from notify_dispatch where do_id = ${doId}`;
      await tx`
        insert into notify_dispatch (do_id, so_no, sched_date, erp_seen_date, tbd, updated_by)
        values (${doId}, ${facts.soNo}, ${plan.plan_date}, ${facts.sjDate}, false, ${by})
        on conflict (do_id) do update set sched_date = excluded.sched_date, tbd = false, updated_by = excluded.updated_by, updated_at = now()`;
      await insertEvents(
        tx,
        [
          {
            event_key: `do.planned:${doId}:${plan.plan_date}${resend ? `:r${resend}` : ""}`,
            event_type: "do.planned",
            so_no: facts.soNo,
            subject_ref: facts.noDo,
            // Mirror clock convention (WIB digits stored as UTC).
            occurred_at: new Date(now.getTime() + 7 * 3_600_000),
            payload: {
              do_id: doId,
              no_sj: facts.noDo,
              plan_id: plan.id,
              plan_date: plan.plan_date,
              mode: plan.mode,
              ekspedisi_name: plan.ekspedisi_name,
              ekspedisi_contact: plan.ekspedisi_contact,
              source: "plan",
              resend,
              after_mark: prior?.m ?? null,
              by,
            },
          },
        ],
        "manual",
      );
    });
    return "scheduled";
  }
  const [st] = await db<{ sched: string | null; tbd: boolean }[]>`
    select to_char(sched_date, 'YYYY-MM-DD') as sched, tbd from notify_dispatch where do_id = ${doId}`;
  if (st && !st.tbd && st.sched === plan.plan_date) return null;
  const r = await markDispatch(db, { doId, action: "rescheduled", toDate: plan.plan_date, source: "staff", by, now });
  return r.notify ? "changed" : null;
}

// ── HO actions (Dashboard) ───────────────────────────────────────────────────

/**
 * Tunda: a new date, or "belum pasti" (date unknown). The customer and the rep
 * hear it once (the §20 path) — but only if the customer was already given a
 * date; a DO never announced is moved silently.
 */
export async function tunda(
  db: AnySql,
  input: { doRef: string; toDate: string | null; hold: Hold; by: string; source?: ChangeSource; now: Date },
): Promise<{ told: boolean }> {
  const today = wibDate(input.now);
  const hold = parseHold(input.hold?.code, input.hold?.note);
  if (input.toDate !== null && (!ISO.test(input.toDate) || input.toDate < today)) {
    throw new DispatchError("Tanggal baru tidak valid (paling cepat hari ini).");
  }
  const facts = await db.begin(async (tx: AnySql) => {
    const f = await loadDo(tx, input.doRef);
    let [cur] = (await tx.unsafe(`select ${PLAN_COLS} from kd_plan where do_ref = $1 for update`, [input.doRef])) as PlanRow[];
    if (cur?.status === "out") throw new DispatchError(`${f.noDo} sudah keluar gerbang.`, 409);
    if (cur?.status === "planned" && input.toDate && cur.plan_date === input.toDate) {
      throw new DispatchError("Tanggal baru sama dengan rencana sekarang. Untuk mencatat alasan saja, pakai \"Alasan tertunda\".");
    }
    // A flag-only row (Prioritas, alasan) is kept and becomes the plan, so its log stays attached.
    if (!cur) {
      [cur] = (await tx.unsafe(
        `insert into kd_plan (do_ref, source, no_do, so_no, plan_date, status, created_by, updated_by)
         values ($1, $2, $3, $4, null, 'delayed', $5, $5) returning ${PLAN_COLS}`,
        [input.doRef, f.source, f.noDo, f.soNo, input.by],
      )) as PlanRow[];
    }
    const src = { source: input.source ?? null, hold: hold.code };
    await logChange(tx, cur!, "tanggal", cur!.status === "delayed" ? "belum pasti" : cur!.plan_date, input.toDate ?? "belum pasti", input.by,
      holdLabel(hold.code, hold.note), src);
    await tx`
      update kd_plan set plan_date = ${input.toDate}, status = ${input.toDate ? "planned" : "delayed"},
             driver_id = null, driver_name = null, driver_phone = null, vehicle_plate = null, trip = 1,
             hold_reason = ${hold.code}, hold_note = ${hold.note},
             updated_by = ${input.by}, updated_at = now()
       where id = ${cur!.id}`;
    if (cur!.driver_name) await logChange(tx, cur!, "driver", cur!.driver_name, null, input.by, null, src);
    return f;
  });
  if (facts.source !== "selaras" || !(await wasAnnounced(db, facts.doRef))) return { told: false };
  const r = await markDispatch(db, { doId: facts.doRef, action: "rescheduled", toDate: input.toDate, source: "staff", by: input.by, now: input.now });
  return { told: r.notify };
}

/** Batalkan: drop the DO from the plan (no customer message; sales handle the customer). */
export async function cancelPlan(db: AnySql, input: { doRef: string; reason: string | null; by: string }): Promise<void> {
  await db.begin(async (tx: AnySql) => {
    const [cur] = (await tx.unsafe(`select ${PLAN_COLS} from kd_plan where do_ref = $1 for update`, [input.doRef])) as PlanRow[];
    let plan = cur;
    if (!plan) {
      const f = await loadDo(tx, input.doRef);
      [plan] = (await tx.unsafe(
        `insert into kd_plan (do_ref, source, no_do, so_no, status, created_by, updated_by)
         values ($1, $2, $3, $4, 'cancelled', $5, $5) returning ${PLAN_COLS}`,
        [input.doRef, f.source, f.noDo, f.soNo, input.by],
      )) as PlanRow[];
    } else if (plan.status === "out") {
      throw new DispatchError(`${plan.no_do} sudah keluar gerbang.`, 409);
    }
    await logChange(tx, plan!, "status", cur ? cur.status : "unplanned", "cancelled", input.by);
    await tx`update kd_plan set status = 'cancelled', note = ${input.reason?.trim().slice(0, 200) || null},
                    updated_by = ${input.by}, updated_at = now() where id = ${plan!.id}`;
    if (isManualRef(input.doRef)) await tx`update kd_manual_do set cancelled_at = now() where id = ${input.doRef.slice(2)}`;
  });
}

export async function planLog(
  db: AnySql,
  doRef: string,
): Promise<{ field: string; from_v: string | null; to_v: string | null; by_name: string | null; reason: string | null;
  source: ChangeSource | null; hold_reason: HoldCode | null; at: Date }[]> {
  return db`select field, from_v, to_v, by_name, reason, source, hold_reason, at from kd_plan_log
             where do_ref = ${doRef} order by at desc, id desc`;
}

/**
 * "Perlu dikirim ulang" (D16): the goods went out and came back (returned or
 * rejected), or — from the gate — a DO on today's list will not leave. The DO
 * goes back to the queue with a reason and a category (§23.14 C1). Nobody is
 * messaged at the mark; planned again, a DO that had gone out gets a fresh
 * "dijadwalkan" marked pengiriman ulang.
 */
export async function markResend(
  db: AnySql,
  input: { doRef: string; reason: string | null; code?: unknown; by: string; source?: ChangeSource; allowNotOut?: boolean },
): Promise<{ wasOut: boolean }> {
  const reason = input.reason?.trim().slice(0, 200) || null;
  if (!reason) throw new DispatchError("Tulis alasannya (mis. barang ditolak, alamat salah).");
  const hold = parseHold(input.code, reason);
  return db.begin(async (tx: AnySql) => {
    const [cur] = (await tx.unsafe(`select ${PLAN_COLS} from kd_plan where do_ref = $1 for update`, [input.doRef])) as PlanRow[];
    const notOut = input.allowNotOut && cur?.status === "planned";
    if (!cur || (cur.status !== "out" && !notOut)) {
      throw new DispatchError(
        input.allowNotOut
          ? "Hanya DO di daftar gerbang atau yang sudah keluar yang bisa ditandai perlu dikirim ulang."
          : "Hanya DO yang sudah keluar gerbang yang bisa dikirim ulang.",
        409,
      );
    }
    const extra = { source: input.source ?? null, hold: hold.code };
    if (notOut) {
      // It never left: no departure to undo and no "pengiriman ulang" for the customer.
      await tx`update kd_plan set status = 'resend', hold_reason = ${hold.code}, hold_note = ${hold.note},
                      updated_by = ${input.by}, updated_at = now() where id = ${cur.id}`;
      await logChange(tx, cur, "status", "belum keluar", "perlu dikirim ulang", input.by, reason, extra);
      return { wasOut: false };
    }
    if (cur.departure_id) await tx`update notify_departures set returned_at = now() where id = ${cur.departure_id}`;
    await tx`update kd_plan set status = 'resend', resend_n = resend_n + 1, out_at = null, out_by = null, departure_id = null,
                    hold_reason = ${hold.code}, hold_note = ${hold.note},
                    updated_by = ${input.by}, updated_at = now() where id = ${cur.id}`;
    await logChange(tx, cur, "status", "terkirim", "perlu dikirim ulang", input.by, reason, extra);
    if (!isManualRef(input.doRef)) {
      await tx`update notify_dispatch set departed_on = null, departed_at = null, departed_plate = null, departed_driver = null,
                      departed_by = null, updated_by = ${input.by}, updated_at = now() where do_id = ${input.doRef}`;
    }
    return { wasOut: true };
  });
}

/**
 * §23.14 C1, optional: the reason a DO in the queue is late, set from the
 * Dashboard. `code` null clears it.
 */
export async function setHold(
  db: AnySql,
  input: { doRef: string; code: unknown; note: unknown; by: string; source?: ChangeSource },
): Promise<void> {
  const hold = input.code == null || input.code === "" ? null : parseHold(input.code, input.note);
  await db.begin(async (tx: AnySql) => {
    let [cur] = (await tx.unsafe(`select ${PLAN_COLS} from kd_plan where do_ref = $1 for update`, [input.doRef])) as PlanRow[];
    if (cur && (cur.status === "out" || cur.status === "cancelled")) {
      throw new DispatchError(`${cur.no_do} ${cur.status === "out" ? "sudah keluar gerbang" : "sudah dibatalkan"}.`, 409);
    }
    if (!cur) {
      if (!hold) return;
      const f = await loadDo(tx, input.doRef);
      [cur] = (await tx.unsafe(
        `insert into kd_plan (do_ref, source, no_do, so_no, status, created_by, updated_by)
         values ($1, $2, $3, $4, 'unplanned', $5, $5) returning ${PLAN_COLS}`,
        [input.doRef, f.source, f.noDo, f.soNo, input.by],
      )) as PlanRow[];
    }
    const was = holdLabel(cur!.hold_reason, cur!.hold_note);
    const now = hold ? holdLabel(hold.code, hold.note) : null;
    if (was === now) return;
    await tx`update kd_plan set hold_reason = ${hold?.code ?? null}, hold_note = ${hold?.note ?? null},
                    updated_by = ${input.by}, updated_at = now() where id = ${cur!.id}`;
    await logChange(tx, cur!, "alasan", was, now, input.by, null, { source: input.source ?? null, hold: hold?.code ?? null });
  });
}

/** "Prioritas Manager": a flag the manager sets; it sorts the DO first in every list and at the gate. */
export async function setPriority(db: AnySql, input: { doRef: string; on: boolean; by: string }): Promise<void> {
  await db.begin(async (tx: AnySql) => {
    const [cur] = await tx<{ id: string; do_ref: string; priority: boolean }[]>`
      select id::text, do_ref, priority from kd_plan where do_ref = ${input.doRef} for update`;
    if (!cur) {
      if (!input.on) return;
      const f = await loadDo(tx, input.doRef);
      const [p] = await tx<{ id: string; do_ref: string }[]>`
        insert into kd_plan (do_ref, source, no_do, so_no, status, priority, created_by, updated_by)
        values (${input.doRef}, ${f.source}, ${f.noDo}, ${f.soNo}, 'unplanned', true, ${input.by}, ${input.by})
        returning id::text, do_ref`;
      await logChange(tx, p!, "prioritas", null, "ya", input.by);
      return;
    }
    if (cur.priority === input.on) return;
    await tx`update kd_plan set priority = ${input.on}, updated_by = ${input.by}, updated_at = now() where id = ${cur.id}`;
    await logChange(tx, cur, "prioritas", cur.priority ? "ya" : null, input.on ? "ya" : null, input.by);
  });
}

export interface FeedRow {
  id: string;
  do_ref: string;
  no_do: string;
  so_no: string | null;
  field: string;
  from_v: string | null;
  to_v: string | null;
  by_name: string | null;
  reason: string | null;
  source: ChangeSource | null;
  hold_reason: HoldCode | null;
  at: Date;
  /** This reader's own mark (§23.14 C2). */
  seen_at: Date | null;
  seen_by: string | null;
}

/**
 * "Perubahan Pengiriman Terbaru" (§23.3): changes to a plan after it was made —
 * driver, truck, date, cancellations, re-sends, hold reasons — newest first,
 * all of them (no "+80 lainnya" cut-off). The admin and the manager each mark
 * it seen on their own (§23.14 C2); `unseenOnly` hides what this reader marked.
 */
export async function changeFeed(db: AnySql, days: number, unseenOnly: boolean, role: FeedRole = "admin"): Promise<FeedRow[]> {
  const mgr = role === "manager";
  return db<FeedRow[]>`
    select g.id::text, g.do_ref, p.no_do, p.so_no, g.field, g.from_v, g.to_v, g.by_name, g.reason, g.source, g.hold_reason, g.at,
           case when ${mgr} then g.seen_manager_at else g.seen_admin_at end as seen_at,
           case when ${mgr} then g.seen_manager_by else g.seen_admin_by end as seen_by
      from kd_plan_log g join kd_plan p on p.id = g.plan_id
     where g.at >= now() - make_interval(days => ${days})
       and g.from_v is not null
       and g.field in ('driver', 'plat', 'tanggal', 'status', 'cara', 'ekspedisi', 'alasan')
       and (${!unseenOnly} or (case when ${mgr} then g.seen_manager_at else g.seen_admin_at end) is null)
     order by g.at desc, g.id desc`;
}

/** "Tandai sudah dilihat": the given rows, or every unseen one — for this reader only. */
export async function markSeen(db: AnySql, ids: string[] | "all", by: string, role: FeedRole = "admin"): Promise<number> {
  const only = ids === "all" ? null : ids.filter((x) => /^\d+$/.test(x));
  if (only && !only.length) return 0;
  const r = role === "manager"
    ? await db`update kd_plan_log set seen_manager_at = now(), seen_manager_by = ${by}
                where seen_manager_at is null and from_v is not null and (${only === null} or id = any(${only ?? []}::bigint[])) returning id`
    : await db`update kd_plan_log set seen_admin_at = now(), seen_admin_by = ${by}
                where seen_admin_at is null and from_v is not null and (${only === null} or id = any(${only ?? []}::bigint[])) returning id`;
  return r.length;
}
