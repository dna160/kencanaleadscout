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
export type PlanStatus = "planned" | "out" | "delayed" | "cancelled";
/** How far back a live Selaras DO that never went out is still in the queue. */
export const QUEUE_LOOKBACK_DAYS = 14;
/** Planning ahead: DOs due up to this many days after the day shown are offered. */
export const QUEUE_AHEAD_DAYS = 2;
const SENT = ["sent", "queued", "stubbed"];
const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** A standard ACP sheet (1220 × 2440 mm), as Kontrol DO counts m². */
export const SHEET_M2 = 2.98;

export const isManualRef = (ref: string) => ref.startsWith("m:");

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
  biaya: string | null;
  status: PlanStatus;
  note: string | null;
  out_at: Date | null;
  out_by: string | null;
  departure_id: string | null;
}

const PLAN_COLS = `id::text, do_ref, source, no_do, so_no, to_char(plan_date, 'YYYY-MM-DD') as plan_date, mode,
  driver_id::text, driver_name, driver_phone, vehicle_plate, trip, ekspedisi_name, ekspedisi_contact,
  biaya::text, status, note, out_at, out_by, departure_id::text`;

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
  biaya: string | null;
  status: PlanStatus | "unplanned";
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
}

/**
 * Every DO relevant to `date`: live DOs not out yet (due up to QUEUE_AHEAD_DAYS
 * after `date`, back to QUEUE_LOOKBACK_DAYS before), plus anything planned
 * for or let out on `date`.
 */
export async function queue(db: AnySql, date: string): Promise<QueueRow[]> {
  const from = addDaysIso(date, -QUEUE_LOOKBACK_DAYS);
  const to = addDaysIso(date, QUEUE_AHEAD_DAYS);
  return db<QueueRow[]>`
    with sel as (
      select d.id as do_ref, 'selaras'::text as source, coalesce(d.no_sj, d.id) as no_do, d.so_no,
             d.sj_date, d.cara_kirim, null::text as m_customer, null::text as m_address, null::text as m_items,
             null::numeric as m_sheets, null::numeric as m_m2
        from erp_do_header d
       where d.deleted_at is null and lower(coalesce(d.cancel_order, '')) <> 'yes'
         and (d.sj_date between ${from}::date and ${to}::date
              or exists (select 1 from kd_plan p where p.do_ref = d.id and p.status <> 'cancelled'))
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
           p.vehicle_plate, p.trip, p.ekspedisi_name, p.ekspedisi_contact, p.biaya::text, coalesce(p.status, 'unplanned') as status,
           p.note, coalesce(p.out_at, legacy.departed_at) as out_at, coalesce(p.out_by, legacy.by_name) as out_by,
           coalesce(p.departure_id, legacy.id)::text as departure_id,
           chg.change as driver_change, msg.status as msg_status,
           (${date}::date - u.sj_date) as age_days
      from u
      left join kd_plan p on p.do_ref = u.do_ref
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
             (coalesce(p.status, 'unplanned') in ('unplanned', 'planned', 'delayed') and legacy.id is null)
             -- or it belongs to this day
             or p.plan_date = ${date}::date
             or ((coalesce(p.out_at, legacy.departed_at) at time zone 'Asia/Jakarta')::date = ${date}::date)
           )
     order by u.sj_date nulls last, u.no_do
  `;
}

// ── Lists: drivers, vehicles ─────────────────────────────────────────────────

export async function drivers(db: AnySql): Promise<{ id: string; name: string; phone_e164: string | null; active: boolean }[]> {
  return db`select id::text, name, phone_e164, active from kd_drivers order by active desc, name`;
}

export async function vehicles(db: AnySql): Promise<{ id: string; plate: string; owner: string; note: string | null; active: boolean }[]> {
  return db`select id::text, plate, owner, note, active from kd_vehicles order by active desc, plate`;
}

/** Find or add a driver by name (the Excel and the plan form both type names). */
export async function ensureDriver(db: AnySql, name: string, phone: string | null): Promise<{ id: string; name: string; phone: string | null }> {
  const clean = name.trim().replace(/\s+/g, " ").slice(0, 60);
  phone = phone ? normalizeNumber(phone) : null;
  const [d] = await db<{ id: string; name: string; phone_e164: string | null }[]>`
    insert into kd_drivers (name, phone_e164) values (${clean}, ${phone})
    on conflict (lower(name)) do update set phone_e164 = coalesce(kd_drivers.phone_e164, excluded.phone_e164), active = true
    returning id::text, name, phone_e164`;
  return { id: d!.id, name: d!.name, phone: d!.phone_e164 };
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

export async function addManualDo(db: AnySql, m: ManualInput): Promise<{ doRef: string }> {
  const no = m.noDo.trim().replace(/^:+\s*/, "").slice(0, 60);
  if (!no) throw new DispatchError("No. DO wajib diisi.");
  const [dup] = await db`select id from kd_manual_do where no_do = ${no} and cancelled_at is null`;
  if (dup) throw new DispatchError(`DO manual ${no} sudah ada.`, 409);
  const sheets = m.sheets != null && Number.isFinite(m.sheets) ? m.sheets : null;
  const m2 = m.m2 != null && Number.isFinite(m.m2) ? m.m2 : sheets != null ? Math.round(sheets * SHEET_M2 * 100) / 100 : null;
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
  biaya?: number | null;
  note?: string | null;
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

async function logChange(tx: AnySql, plan: { id: string; do_ref: string }, field: string, from: unknown, to: unknown, by: string): Promise<void> {
  const f = from == null || from === "" ? null : String(from);
  const t = to == null || to === "" ? null : String(to);
  if (f === t) return;
  await tx`insert into kd_plan_log (plan_id, do_ref, field, from_v, to_v, by_name) values (${plan.id}, ${plan.do_ref}, ${field}, ${f}, ${t}, ${by})`;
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
  const biaya = input.biaya == null || (input.biaya as unknown) === "" ? null : Number(input.biaya);
  if (biaya !== null && (!Number.isFinite(biaya) || biaya < 0)) throw new DispatchError("Biaya harus angka ≥ 0.");

  const out = await db.begin(async (tx: AnySql) => {
    const facts = await loadDo(tx, input.doRef);
    let driver: { id: string | null; name: string | null; phone: string | null } = { id: null, name: null, phone: null };
    if (input.mode === "antar" && input.driver?.trim()) {
      const d = await ensureDriver(tx, input.driver, input.driverPhone?.trim() || null);
      driver = { id: d.id, name: d.name, phone: d.phone };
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
      biaya,
      note: input.note?.trim().slice(0, 200) || null,
    };
    const [cur] = (await tx.unsafe(`select ${PLAN_COLS} from kd_plan where do_ref = $1 for update`, [input.doRef])) as PlanRow[];
    if (cur?.status === "out") throw new DispatchError(`${facts.noDo} sudah keluar gerbang; rencananya tidak bisa diubah.`, 409);
    let plan: PlanRow;
    if (!cur) {
      const [p] = (await tx.unsafe(
        `insert into kd_plan (do_ref, source, no_do, so_no, plan_date, mode, driver_id, driver_name, driver_phone, vehicle_plate,
                              trip, ekspedisi_name, ekspedisi_contact, biaya, note, status, created_by, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'planned', $16, $16)
         returning ${PLAN_COLS}`,
        [input.doRef, facts.source, facts.noDo, facts.soNo, fields.plan_date, fields.mode, fields.driver_id, fields.driver_name,
         fields.driver_phone, fields.vehicle_plate, fields.trip, fields.ekspedisi_name, fields.ekspedisi_contact, fields.biaya,
         fields.note, input.by],
      )) as PlanRow[];
      plan = p!;
      await logChange(tx, plan, "rencana", null, `${fields.plan_date} · ${fields.mode}`, input.by);
      if (fields.driver_name) await logChange(tx, plan, "driver", null, fields.driver_name, input.by);
    } else {
      await logChange(tx, cur, "tanggal", cur.status === "delayed" ? "belum pasti" : cur.plan_date, fields.plan_date, input.by);
      await logChange(tx, cur, "cara", cur.mode, fields.mode, input.by);
      await logChange(tx, cur, "driver", cur.driver_name, fields.driver_name, input.by);
      await logChange(tx, cur, "plat", cur.vehicle_plate, fields.vehicle_plate, input.by);
      await logChange(tx, cur, "rit", cur.trip, fields.trip, input.by);
      await logChange(tx, cur, "ekspedisi", cur.ekspedisi_name, fields.ekspedisi_name, input.by);
      await logChange(tx, cur, "biaya", cur.biaya == null ? null : Number(cur.biaya), fields.biaya, input.by);
      if (cur.status === "cancelled") await logChange(tx, cur, "status", "cancelled", "planned", input.by);
      const [p] = (await tx.unsafe(
        `update kd_plan set plan_date = $2, mode = $3, driver_id = $4, driver_name = $5, driver_phone = $6, vehicle_plate = $7,
                trip = $8, ekspedisi_name = $9, ekspedisi_contact = $10, biaya = $11, note = $12, status = 'planned',
                updated_by = $13, updated_at = now()
          where id = $1 returning ${PLAN_COLS}`,
        [cur.id, fields.plan_date, fields.mode, fields.driver_id, fields.driver_name, fields.driver_phone, fields.vehicle_plate,
         fields.trip, fields.ekspedisi_name, fields.ekspedisi_contact, fields.biaya, fields.note, input.by],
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
  if (!(await wasAnnounced(db, doId))) {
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
            event_key: `do.planned:${doId}:${plan.plan_date}`,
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
export async function tunda(db: AnySql, input: { doRef: string; toDate: string | null; by: string; now: Date }): Promise<{ told: boolean }> {
  const today = wibDate(input.now);
  if (input.toDate !== null && (!ISO.test(input.toDate) || input.toDate < today)) {
    throw new DispatchError("Tanggal baru tidak valid (paling cepat hari ini).");
  }
  const facts = await db.begin(async (tx: AnySql) => {
    const f = await loadDo(tx, input.doRef);
    let [cur] = (await tx.unsafe(`select ${PLAN_COLS} from kd_plan where do_ref = $1 for update`, [input.doRef])) as PlanRow[];
    if (cur?.status === "out") throw new DispatchError(`${f.noDo} sudah keluar gerbang.`, 409);
    if (!cur) {
      [cur] = (await tx.unsafe(
        `insert into kd_plan (do_ref, source, no_do, so_no, plan_date, status, created_by, updated_by)
         values ($1, $2, $3, $4, null, 'delayed', $5, $5) returning ${PLAN_COLS}`,
        [input.doRef, f.source, f.noDo, f.soNo, input.by],
      )) as PlanRow[];
    }
    await logChange(tx, cur!, "tanggal", cur!.status === "delayed" ? "belum pasti" : cur!.plan_date, input.toDate ?? "belum pasti", input.by);
    await tx`
      update kd_plan set plan_date = ${input.toDate}, status = ${input.toDate ? "planned" : "delayed"},
             driver_id = null, driver_name = null, driver_phone = null, vehicle_plate = null, trip = 1,
             updated_by = ${input.by}, updated_at = now()
       where id = ${cur!.id}`;
    if (cur!.driver_name) await logChange(tx, cur!, "driver", cur!.driver_name, null, input.by);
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

export async function planLog(db: AnySql, doRef: string): Promise<{ field: string; from_v: string | null; to_v: string | null; by_name: string | null; at: Date }[]> {
  return db`select field, from_v, to_v, by_name, at from kd_plan_log where do_ref = ${doRef} order by at desc, id desc limit 50`;
}
