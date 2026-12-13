/**
 * Kabar Pesanan — the factory's "Sudah dikirim" confirmation (PRD §22).
 *
 * "Sedang dikirim" goes to the customer only when someone at the factory says
 * the goods HAVE LEFT: on the /kirim page they press "Sudah dikirim" on the
 * surat jalan and type the truck's plate number. Nothing else triggers it
 * (the XTable fields of §21.3 no longer do).
 *
 * "Not before" is enforced as far as software can: only deliveries due today
 * or earlier are listed and accepted, the plate is required, and the page asks
 * "Truk sudah keluar gerbang?" first. The message waits NOTIFY_HOLD_DEPARTED_MIN
 * (2 min) so a wrong tap can be undone before the customer hears anything.
 *
 * Each press is a row in notify_departures and an order event
 * `do.departed:{do_id}:f{departure id}` (source `factory`); the planner turns
 * it into the delivery_departed message like any other event.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Sql } from "../db/client.js";
import { insertEvents } from "../events/store.js";
import { DispatchError } from "./dispatch.js";
import { addDaysIso } from "./messages.js";
import { wibDate } from "./rules.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

const SENT = ["sent", "queued", "stubbed"];
/** How far back an unconfirmed delivery is still offered (a truck that left a day late). */
export const FACTORY_LOOKBACK_DAYS = 3;

/** "b 9012  kcn" → "B 9012 KCN"; null when it does not look like an Indonesian plate. */
export function normalizePlate(raw: string | null | undefined): string | null {
  const compact = (raw ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const m = /^([A-Z]{1,2})(\d{1,4})([A-Z]{0,3})$/.exec(compact);
  if (!m) return null;
  return [m[1], m[2], m[3]].filter(Boolean).join(" ");
}

// ── PIN ──────────────────────────────────────────────────────────────────────

export function hashPin(pin: string, salt: string): string {
  return createHash("sha256").update(`${salt}:${pin}`).digest("hex");
}

export function newPinRecord(pin: string): { hash: string; salt: string } {
  const salt = randomBytes(16).toString("hex");
  return { hash: hashPin(pin, salt), salt };
}

export async function checkPin(db: AnySql, pin: string | undefined): Promise<"ok" | "wrong" | "unset"> {
  const [s] = await db<{ h: string | null; salt: string | null }[]>`
    select factory_pin_hash as h, factory_pin_salt as salt from notify_settings where id = 1`;
  if (!s?.h || !s.salt) return "unset";
  if (!pin) return "wrong";
  const a = Buffer.from(hashPin(pin, s.salt), "hex");
  const b = Buffer.from(s.h, "hex");
  return a.length === b.length && timingSafeEqual(a, b) ? "ok" : "wrong";
}

// ── The list ─────────────────────────────────────────────────────────────────

export interface FactoryRow {
  do_id: string;
  no_sj: string | null;
  so_no: string | null;
  customer: string | null;
  address: string | null;
  eff_date: string | null;
  tbd: boolean;
  departure_id: string | null;
  plate: string | null;
  driver: string | null;
  by_name: string | null;
  departed_at: Date | null;
  msg_status: string | null;
}

/**
 * Deliveries the factory may confirm today: due today, or up to 3 days late
 * and not yet confirmed, or delayed with no date yet. Never one due later
 * ("not before"). Confirmed ones of today stay listed, with their state.
 * Pickups (di Ambil) are not deliveries.
 */
export async function factoryList(db: AnySql, today: string): Promise<FactoryRow[]> {
  const from = addDaysIso(today, -FACTORY_LOOKBACK_DAYS);
  return db<FactoryRow[]>`
    with base as (
      select d.id as do_id, d.no_sj, d.so_no,
             case when s.do_id is null then d.sj_date when s.tbd then null else s.sched_date end as eff,
             coalesce(s.tbd, false) as tbd
        from erp_do_header d
        left join notify_dispatch s on s.do_id = d.id
       where d.deleted_at is null and lower(coalesce(d.cancel_order, '')) <> 'yes'
         and coalesce(d.cara_kirim, '') !~* 'ambil'
         and (d.sj_date between ${from}::date and ${today}::date or s.do_id is not null)
    )
    select b.do_id, b.no_sj, b.so_no, h.customer_name_text as customer, h.alamat_kirim as address,
           to_char(b.eff, 'YYYY-MM-DD') as eff_date, b.tbd,
           dep.id::text as departure_id, dep.plate, dep.driver, dep.by_name, dep.departed_at,
           msg.status as msg_status
      from base b
      left join lateral (
        select customer_name_text, alamat_kirim from erp_so_header
         where po_no = b.so_no order by erp_updated_at desc nulls last limit 1) h on true
      left join lateral (
        select * from notify_departures where do_id = b.do_id and undone_at is null and returned_at is null limit 1) dep on true
      left join lateral (
        select status from notify_ledger
         where dep.event_id is not null and event_id = dep.event_id and recipient_role = 'customer'
         order by id desc limit 1) msg on true
     where (dep.id is null and (b.tbd or b.eff between ${from}::date and ${today}::date))
        or (dep.id is not null and (dep.departed_at at time zone 'Asia/Jakarta')::date = ${today}::date)
     order by dep.id is not null, b.eff nulls first, h.customer_name_text, b.no_sj
  `;
}

// ── Pressing the button ──────────────────────────────────────────────────────

export interface SentInput {
  doId: string;
  plate: string;
  driver?: string | null;
  by: string | null;
  now: Date;
}

export async function markSent(db: AnySql, input: SentInput): Promise<{ departureId: string; plate: string }> {
  const plate = normalizePlate(input.plate);
  if (!plate) throw new DispatchError("No. polisi truk wajib diisi, contoh: B 9012 KCN.");
  const driver = input.driver?.trim().slice(0, 60) || null;
  const today = wibDate(input.now);
  return db.begin(async (tx: AnySql) => {
    const [d] = await tx<{ id: string; so_no: string | null; no_sj: string | null; sj: string | null; ambil: boolean; live: boolean }[]>`
      select id, so_no, no_sj, to_char(sj_date, 'YYYY-MM-DD') as sj, coalesce(cara_kirim, '') ~* 'ambil' as ambil,
             (deleted_at is null and lower(coalesce(cancel_order, '')) <> 'yes') as live
        from erp_do_header where id = ${input.doId} for update`;
    if (!d) throw new DispatchError("Surat jalan tidak ditemukan.", 404);
    const label = d.no_sj ?? input.doId;
    if (!d.live) throw new DispatchError(`${label} sudah dibatalkan di Selaras.`, 409);
    if (d.ambil) throw new DispatchError(`${label} diambil sendiri oleh pelanggan, bukan dikirim.`);
    await tx`
      insert into notify_dispatch (do_id, so_no, sched_date, erp_seen_date)
      values (${d.id}, ${d.so_no}, ${d.sj}, ${d.sj}) on conflict (do_id) do nothing`;
    const [s] = await tx<{ eff: string | null; tbd: boolean }[]>`
      select to_char(sched_date, 'YYYY-MM-DD') as eff, tbd from notify_dispatch where do_id = ${d.id} for update`;
    // "Not before": a delivery due later cannot be confirmed as sent.
    if (!s?.tbd && s?.eff && s.eff > today) {
      throw new DispatchError(`${label} dijadwalkan ${s.eff}, belum hari ini. Tekan hanya setelah truk berangkat.`, 409);
    }
    const [live] = await tx<{ id: string }[]>`
      select id::text from notify_departures where do_id = ${d.id} and undone_at is null and returned_at is null`;
    if (live) throw new DispatchError(`${label} sudah ditandai terkirim.`, 409);

    const [dep] = await tx<{ id: string }[]>`
      insert into notify_departures (do_id, so_no, no_sj, plate, driver, by_name, departed_at)
      values (${d.id}, ${d.so_no}, ${d.no_sj}, ${plate}, ${driver}, ${input.by}, ${input.now})
      returning id::text`;
    await tx`
      update notify_dispatch set departed_on = ${today}, departed_at = ${input.now}, departed_plate = ${plate},
             departed_driver = ${driver}, departed_by = ${input.by}, tbd = false, updated_by = ${input.by}, updated_at = now()
       where do_id = ${d.id}`;
    let eventId: string | null = null;
    if (d.so_no) {
      const [ev] = await insertEvents(
        tx,
        [
          {
            event_key: `do.departed:${d.id}:f${dep!.id}`,
            event_type: "do.departed",
            so_no: d.so_no,
            subject_ref: label,
            // Mirror clock convention (WIB digits stored as UTC).
            occurred_at: new Date(input.now.getTime() + 7 * 3_600_000),
            payload: {
              do_id: d.id,
              no_sj: d.no_sj,
              sj_date: d.sj,
              departure_id: dep!.id,
              no_kendaraan: plate,
              driver,
              source: "factory",
              marked_on: today,
              by: input.by,
            },
          },
        ],
        "manual",
      );
      eventId = ev?.id ?? null;
    }
    await tx`update notify_departures set event_id = ${eventId} where id = ${dep!.id}`;
    return { departureId: dep!.id, plate };
  });
}

/** Undo a press while its message has not started going out (the 2-minute hold). */
export async function undoSent(db: AnySql, departureId: string, by: string | null, now: Date): Promise<void> {
  await db.begin(async (tx: AnySql) => {
    const [dep] = await tx<{ id: string; do_id: string; event_id: string | null; undone: boolean }[]>`
      select id::text, do_id, event_id::text, undone_at is not null as undone
        from notify_departures where id = ${departureId} for update`;
    if (!dep || dep.undone) throw new DispatchError("Tanda ini sudah dibatalkan.", 409);
    if (dep.event_id) {
      const rows = await tx<{ status: string }[]>`
        select status from notify_ledger where event_id = ${dep.event_id} and recipient_role = 'customer'`;
      if (rows.some((r: { status: string }) => SENT.includes(r.status) || r.status === "sending")) {
        throw new DispatchError("Pesan \"sedang dikirim\" sudah terkirim ke pelanggan; tidak bisa dibatalkan.", 409);
      }
      await tx`
        update notify_ledger set status = 'cancelled', cancel_reason = 'undone', leased_until = null
         where event_id = ${dep.event_id} and status in ('pending', 'held')`;
    }
    await tx`update notify_departures set undone_at = ${now}, undone_by = ${by} where id = ${dep.id}`;
    await tx`
      update notify_dispatch set departed_on = null, departed_at = null, departed_plate = null, departed_driver = null,
             departed_by = null, updated_by = ${by}, updated_at = now()
       where do_id = ${dep.do_id}`;
  });
}
