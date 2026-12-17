/**
 * Kontrol DO — the gate (PRD §23.5.2, D13/D14) and the SPB checklist (§23.5.5).
 *
 * Security sees today's plan grouped by truck (driver, plate, trip), ticks the
 * DOs actually on the truck, corrects the plate or driver when different (a
 * logged plan change), confirms "Truk sudah keluar gerbang" and presses
 * Keluar. Each DO let out is a `notify_departures` row (guard, plan) and, for
 * a Selaras delivery, the event `do.departed:{do_id}:g{departure id}` (source
 * `gate`) that tells the customer "sedang dikirim" after the 2-minute hold.
 * A pickup (Diambil) is ticked out too but tells the customer nothing.
 *
 * Every DO let out expects its SPB (signed delivery receipt) back; Finance
 * ticks it received.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Sql } from "../db/client.js";
import { insertEvents } from "../events/store.js";
import { DispatchError } from "../notify/dispatch.js";
import { normalizePlate } from "../notify/factory.js";
import { addDaysIso } from "../notify/messages.js";
import { wibDate } from "../notify/rules.js";
import { ensureDriver, ensureVehicle, isManualRef, SHEET_M2, type DriverKind, type HoldCode, type PlanMode } from "./plan.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

const SENT = ["sent", "queued", "stubbed"];

// ── PINs ─────────────────────────────────────────────────────────────────────

export const ROLES = ["admin", "manager", "sales", "accounting"] as const;
export type Role = (typeof ROLES)[number];
export const PIN_RE = /^\d{4,8}$/;

const hash = (pin: string, salt: string) => createHash("sha256").update(`${salt}:${pin}`).digest("hex");
const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function setRolePin(db: AnySql, role: Role, pin: string | null): Promise<void> {
  if (pin === null) {
    await db`delete from kd_access where role = ${role}`;
    return;
  }
  if (!PIN_RE.test(pin)) throw new DispatchError("PIN harus 4–8 angka.");
  const salt = randomBytes(16).toString("hex");
  await db`
    insert into kd_access (role, pin_hash, pin_salt) values (${role}, ${hash(pin, salt)}, ${salt})
    on conflict (role) do update set pin_hash = excluded.pin_hash, pin_salt = excluded.pin_salt, updated_at = now()`;
}

export async function rolesSet(db: AnySql): Promise<Record<Role, boolean>> {
  const rows = await db<{ role: Role }[]>`select role from kd_access`;
  const set = new Set(rows.map((r: { role: Role }) => r.role));
  return Object.fromEntries(ROLES.map((r) => [r, set.has(r)])) as Record<Role, boolean>;
}

export async function checkRolePin(db: AnySql, role: Role, pin: string | undefined): Promise<"ok" | "wrong" | "unset"> {
  const [a] = await db<{ h: string; s: string }[]>`select pin_hash as h, pin_salt as s from kd_access where role = ${role}`;
  if (!a) return "unset";
  if (!pin) return "wrong";
  return sameHash(hash(pin, a.s), a.h) ? "ok" : "wrong";
}

export interface Guard {
  id: string;
  name: string;
}

/** D14: the PIN says who the guard is. */
export async function guardByPin(db: AnySql, pin: string | undefined): Promise<Guard | null> {
  if (!pin) return null;
  const guards = await db<{ id: string; name: string; h: string; s: string }[]>`
    select id::text, name, pin_hash as h, pin_salt as s from kd_guards where active`;
  for (const g of guards) if (sameHash(hash(pin, g.s), g.h)) return { id: g.id, name: g.name };
  return null;
}

export async function listGuards(db: AnySql): Promise<{ id: string; name: string; active: boolean }[]> {
  return db`select id::text, name, active from kd_guards order by active desc, name`;
}

/** Add a guard or change a guard's PIN. PINs must differ between active guards (the PIN is the identity). */
export async function saveGuard(db: AnySql, g: { id?: string | null; name: string; pin?: string | null; active?: boolean }): Promise<{ id: string }> {
  const name = g.name.trim().replace(/\s+/g, " ").slice(0, 60);
  if (!name) throw new DispatchError("Nama satpam wajib diisi.");
  if (g.pin != null && !PIN_RE.test(g.pin)) throw new DispatchError("PIN harus 4–8 angka.");
  if (g.pin) {
    const other = await guardByPin(db, g.pin);
    if (other && other.id !== g.id) throw new DispatchError("PIN ini sudah dipakai satpam lain. Pilih PIN lain.", 409);
  }
  if (!g.id) {
    if (!g.pin) throw new DispatchError("PIN wajib diisi untuk satpam baru.");
    const salt = randomBytes(16).toString("hex");
    const [r] = await db<{ id: string }[]>`
      insert into kd_guards (name, pin_hash, pin_salt) values (${name}, ${hash(g.pin, salt)}, ${salt}) returning id::text`;
    return { id: r!.id };
  }
  if (g.pin) {
    const salt = randomBytes(16).toString("hex");
    await db`update kd_guards set pin_hash = ${hash(g.pin, salt)}, pin_salt = ${salt} where id = ${g.id}`;
  }
  await db`update kd_guards set name = ${name}, active = ${g.active ?? true} where id = ${g.id}`;
  return { id: g.id };
}

// ── The gate list ────────────────────────────────────────────────────────────

export interface GateDo {
  plan_id: string;
  do_ref: string;
  no_do: string;
  so_no: string | null;
  customer: string | null;
  address: string | null;
  plan_date: string;
  mode: PlanMode;
  driver_name: string | null;
  driver_phone: string | null;
  driver_kind: DriverKind | null;
  vehicle_plate: string | null;
  trip: number;
  ekspedisi_name: string | null;
  sheets: number;
  items: string | null;
  priority: boolean;
  resend_n: number;
  /** §23.14 C1: why it was held, for the "pendingan" line (internal). */
  hold_reason: HoldCode | null;
  hold_note: string | null;
  status: "planned" | "out";
  out_at: Date | null;
  out_by: string | null;
  departure_id: string | null;
  msg_status: string | null;
}

export interface Truck {
  key: string;
  mode: PlanMode;
  driver: string | null;
  driverPhone: string | null;
  /** D17: "app" = an app courier; the guard types the plate. */
  driverKind: DriverKind | null;
  plate: string | null;
  trip: number;
  ekspedisi: string | null;
  dos: GateDo[];
}

/** Today's plan at the gate: planned for today or earlier and not out, plus what went out today. */
export async function gateList(db: AnySql, today: string): Promise<Truck[]> {
  const rows = await db<GateDo[]>`
    select p.id::text as plan_id, p.do_ref, p.no_do, p.so_no,
           coalesce(m.customer, h.customer_name_text) as customer, coalesce(m.address, h.alamat_kirim) as address,
           to_char(p.plan_date, 'YYYY-MM-DD') as plan_date, p.mode, p.driver_name, p.driver_phone, dr.kind as driver_kind,
           p.vehicle_plate, p.trip, p.ekspedisi_name, coalesce(m.sheets, ln.sheets, 0)::float8 as sheets, coalesce(m.items, ln.items) as items,
           p.priority, p.resend_n, p.hold_reason, p.hold_note, p.status, p.out_at, p.out_by, p.departure_id::text, msg.status as msg_status
      from kd_plan p
      left join kd_drivers dr on dr.id = p.driver_id
      left join kd_manual_do m on p.source = 'manual' and m.id::text = substr(p.do_ref, 3)
      left join lateral (
        select customer_name_text, alamat_kirim from erp_so_header
         where po_no = p.so_no order by erp_updated_at desc nulls last limit 1) h on p.source = 'selaras'
      left join lateral (
        select sum(l.qty_delivered) as sheets,
               string_agg(nullif(trim(coalesce(l.item_details, '')), '') || ' × ' || trim(to_char(l.qty_delivered, 'FM999999990.##')), '; ' order by l.id) as items
          from erp_do_line l where l.sj_id = p.do_ref and l.deleted_at is null) ln on p.source = 'selaras'
      left join lateral (
        select l.status from notify_departures x join notify_ledger l on l.event_id = x.event_id and l.recipient_role = 'customer'
         where x.id = p.departure_id order by l.id desc limit 1) msg on true
     where (p.status = 'planned' and p.plan_date <= ${today}::date)
        or (p.status = 'out' and (p.out_at at time zone 'Asia/Jakarta')::date = ${today}::date)
     order by p.mode, p.driver_name nulls first, p.vehicle_plate nulls last, p.trip, p.priority desc, p.plan_date, p.no_do`;
  const trucks = new Map<string, Truck>();
  for (const r of rows) {
    const key =
      r.mode === "diambil"
        ? "diambil"
        : r.mode === "ekspedisi"
          ? `eks:${(r.ekspedisi_name ?? "").toLowerCase()}`
          : `antar:${(r.driver_name ?? "").toLowerCase()}|${r.vehicle_plate ?? ""}|${r.trip}`;
    let t = trucks.get(key);
    if (!t) {
      t = {
        key, mode: r.mode, driver: r.driver_name, driverPhone: r.driver_phone, driverKind: r.driver_kind,
        plate: r.vehicle_plate, trip: r.trip, ekspedisi: r.ekspedisi_name, dos: [],
      };
      trucks.set(key, t);
    }
    t.dos.push(r);
  }
  return [...trucks.values()];
}

// ── Keluar ───────────────────────────────────────────────────────────────────

/** How far back the gate's "Barang kembali" looks for a DO that went out (§23.14 C3). */
export const RETURN_LOOKBACK_DAYS = 14;

export interface ReturnRow {
  do_ref: string;
  no_do: string;
  so_no: string | null;
  customer: string | null;
  driver_name: string | null;
  vehicle_plate: string | null;
  out_at: Date;
  out_by: string | null;
}

/**
 * "Barang kembali" (§23.14 C3): DOs that went out in the last 14 days, by DO,
 * SO or plate (spaces ignored, so "B9012KCN" finds "B 9012 KCN").
 */
export async function returnable(db: AnySql, q: string, today: string): Promise<ReturnRow[]> {
  const needle = q.trim().slice(0, 40);
  if (needle.length < 3) return [];
  const like = `%${needle.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const bare = `%${needle.replace(/\s+/g, "").replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const from = addDaysIso(today, -RETURN_LOOKBACK_DAYS);
  return db<ReturnRow[]>`
    select p.do_ref, p.no_do, p.so_no, coalesce(m.customer, h.customer_name_text) as customer,
           p.driver_name, p.vehicle_plate, p.out_at, p.out_by
      from kd_plan p
      left join kd_manual_do m on p.source = 'manual' and m.id::text = substr(p.do_ref, 3)
      left join lateral (
        select customer_name_text from erp_so_header where po_no = p.so_no order by erp_updated_at desc nulls last limit 1) h on p.source = 'selaras'
     where p.status = 'out' and (p.out_at at time zone 'Asia/Jakarta')::date >= ${from}::date
       and (p.no_do ilike ${like} or p.so_no ilike ${like} or replace(coalesce(p.vehicle_plate, ''), ' ', '') ilike ${bare})
     order by p.out_at desc
     limit 20`;
}

export interface ExitRecord {
  id: string;
  departed_at: Date;
  by_name: string | null;
  plate: string | null;
  driver: string | null;
  trip_id: string | null;
  /** The other DOs let out with the same press (same truck). */
  with_dos: string | null;
  client_ip: string | null;
  user_agent: string | null;
  device_id: string | null;
  undone_at: Date | null;
  undone_by: string | null;
  returned_at: Date | null;
}

/** Every gate exit of a DO, with who pressed, the device and what left with it (for Riwayat). */
export async function exitsOf(db: AnySql, doRef: string): Promise<ExitRecord[]> {
  return db<ExitRecord[]>`
    select x.id::text, x.departed_at, x.by_name, x.plate, x.driver, x.trip_id::text,
           (select string_agg(y.no_sj, ', ' order by y.id) from notify_departures y
             where y.trip_id = x.trip_id and y.id <> x.id and y.undone_at is null) as with_dos,
           x.client_ip, x.user_agent, x.device_id, x.undone_at, x.undone_by, x.returned_at
      from notify_departures x
     where x.do_id = ${doRef}
     order by x.departed_at desc, x.id desc`;
}

export interface ExitInput {
  guard: Guard;
  planIds: string[];
  /** Corrections at the gate; applied to every DO let out with this press. */
  plate?: string | null;
  driver?: string | null;
  /** Why the plate or driver differs from the plan (the change feed). */
  reason?: string | null;
  /** The device the press came from (IP, browser, the page's own device id). */
  client?: { ip?: string | null; ua?: string | null; device?: string | null };
  now: Date;
}

export interface ExitResult {
  planId: string;
  noDo: string;
  departureId: string;
  /** True when the customer will hear "sedang dikirim". */
  notify: boolean;
}

export async function gateExit(db: AnySql, input: ExitInput): Promise<ExitResult[]> {
  const ids = [...new Set(input.planIds)].filter((x) => /^\d+$/.test(x));
  if (!ids.length) throw new DispatchError("Centang surat jalan yang ada di truk.");
  if (ids.length > 60) throw new DispatchError("Paling banyak 60 surat jalan sekali keluar.");
  let fixPlate: string | null = null;
  if (input.plate != null && input.plate.trim()) {
    fixPlate = normalizePlate(input.plate);
    if (!fixPlate) throw new DispatchError(`No. polisi "${input.plate}" tidak dikenali. Contoh: B 9012 KCN.`);
  }
  const fixDriver = input.driver?.trim().replace(/\s+/g, " ").slice(0, 60) || null;
  const today = wibDate(input.now);
  const by = input.guard.name;
  const reason = input.reason?.trim().slice(0, 200) || null;

  return db.begin(async (tx: AnySql) => {
    const out: ExitResult[] = [];
    // §23.7 do_trips: one row per truck let out with this press.
    const trips = new Map<string, string>();
    for (const id of ids) {
      const [p] = await tx<{
        id: string; do_ref: string; source: string; no_do: string; so_no: string | null; plan_date: string | null; mode: PlanMode;
        driver_id: string | null; driver_name: string | null; vehicle_plate: string | null; ekspedisi_name: string | null;
        ekspedisi_contact: string | null; status: string; trip: number;
      }[]>`
        select id::text, do_ref, source, no_do, so_no, to_char(plan_date, 'YYYY-MM-DD') as plan_date, mode,
               driver_id::text, driver_name, vehicle_plate, ekspedisi_name, ekspedisi_contact, status, trip
          from kd_plan where id = ${id} for update`;
      if (!p) throw new DispatchError("Rencana tidak ditemukan.", 404);
      if (p.status === "out") throw new DispatchError(`${p.no_do} sudah keluar.`, 409);
      if (p.status !== "planned" || !p.plan_date) throw new DispatchError(`${p.no_do} tidak ada di rencana kirim.`, 409);
      // "Not before": only what is planned for today or earlier can leave.
      if (p.plan_date > today) throw new DispatchError(`${p.no_do} direncanakan ${p.plan_date}, belum hari ini.`, 409);
      if (p.source === "selaras") {
        const [d] = await tx<{ live: boolean }[]>`
          select (deleted_at is null and lower(coalesce(cancel_order, '')) <> 'yes') as live from erp_do_header where id = ${p.do_ref}`;
        if (!d?.live) throw new DispatchError(`${p.no_do} sudah dibatalkan di Selaras. Jangan dimuat.`, 409);
      }
      const [already] = await tx`select id from notify_departures where do_id = ${p.do_ref} and undone_at is null and returned_at is null`;
      if (already) throw new DispatchError(`${p.no_do} sudah tercatat keluar.`, 409);

      // Corrections at the gate are plan changes, logged like any other.
      const plate = p.mode === "diambil" ? (fixPlate ?? null) : (fixPlate ?? p.vehicle_plate);
      let driver = p.mode === "antar" ? (fixDriver ?? p.driver_name) : null;
      let driverId = p.mode === "antar" ? p.driver_id : null;
      if (p.mode === "antar" && !plate) throw new DispatchError(`${p.no_do}: no. polisi truk wajib diisi.`);
      if (p.mode === "antar" && fixDriver && fixDriver !== p.driver_name) {
        const d = await ensureDriver(tx, fixDriver, null);
        driver = d.name;
        driverId = d.id;
        await tx`insert into kd_plan_log (plan_id, do_ref, field, from_v, to_v, by_name, reason, source)
                 values (${p.id}, ${p.do_ref}, 'driver', ${p.driver_name}, ${d.name}, ${`${by} (gerbang)`}, ${reason}, 'gate')`;
        await tx`update kd_plan set driver_id = ${d.id}, driver_name = ${d.name}, driver_phone = ${d.phone} where id = ${p.id}`;
      }
      if (p.mode !== "diambil" && plate && plate !== p.vehicle_plate) {
        await ensureVehicle(tx, plate);
        // An app courier's plate (D17) is typed here for the first time: not a correction.
        const typedFirst = p.vehicle_plate === null;
        await tx`insert into kd_plan_log (plan_id, do_ref, field, from_v, to_v, by_name, reason, source)
                 values (${p.id}, ${p.do_ref}, 'plat', ${p.vehicle_plate}, ${plate}, ${`${by} (gerbang)`}, ${typedFirst ? null : reason}, 'gate')`;
        await tx`update kd_plan set vehicle_plate = ${plate} where id = ${p.id}`;
      }

      // The trip this DO leaves on (one per truck per press).
      const tripKey = `${p.mode}|${(driver ?? "").toLowerCase()}|${plate ?? ""}|${p.mode === "antar" ? p.trip : 1}|${(p.ekspedisi_name ?? "").toLowerCase()}`;
      let tripId = trips.get(tripKey);
      if (!tripId) {
        const [t] = await tx<{ id: string }[]>`
          insert into kd_trips (out_at, out_date, mode, driver_id, driver, plate, trip, ekspedisi, guard_id, guard_name)
          values (${input.now}, ${today}, ${p.mode}, ${driverId}, ${driver}, ${plate}, ${p.mode === "antar" ? p.trip : 1},
                  ${p.ekspedisi_name}, ${input.guard.id}, ${by})
          returning id::text`;
        tripId = t!.id;
        trips.set(tripKey, t!.id);
      }
      const [q] = await tx<{ sheets: number; m2: number }[]>`
        select coalesce(sum(l.qty_delivered), 0)::float8 as sheets,
               coalesce(sum(l.qty_delivered * case when coalesce(sl.th_panel, 0) > 0 then ${SHEET_M2}::numeric else 0 end), 0)::float8 as m2
          from erp_do_line l left join erp_so_line sl on sl.id = l.so_item_no
         where l.sj_id = ${p.do_ref} and l.deleted_at is null`;
      const [mq] = p.source === "manual"
        ? await tx<{ sheets: number; m2: number }[]>`
            select coalesce(sheets, 0)::float8 as sheets, coalesce(m2, 0)::float8 as m2 from kd_manual_do where id = ${p.do_ref.slice(2)}`
        : [q];
      await tx`update kd_trips set n_do = n_do + 1, sheets = sheets + ${mq?.sheets ?? 0}, m2 = m2 + ${mq?.m2 ?? 0} where id = ${tripId}`;

      const [dep] = await tx<{ id: string }[]>`
        insert into notify_departures (do_id, so_no, no_sj, plate, driver, by_name, departed_at, guard_id, plan_id, mode, trip_id,
                                       client_ip, user_agent, device_id)
        values (${p.do_ref}, ${p.so_no}, ${p.no_do}, ${plate}, ${driver}, ${by}, ${input.now}, ${input.guard.id}, ${p.id}, ${p.mode}, ${tripId},
                ${input.client?.ip?.slice(0, 64) ?? null}, ${input.client?.ua?.slice(0, 300) ?? null}, ${input.client?.device?.slice(0, 40) ?? null})
        returning id::text`;
      await tx`update kd_plan set status = 'out', out_at = ${input.now}, out_by = ${by}, departure_id = ${dep!.id},
                      updated_by = ${by}, updated_at = now() where id = ${p.id}`;
      await tx`insert into kd_plan_log (plan_id, do_ref, field, from_v, to_v, by_name, source)
               values (${p.id}, ${p.do_ref}, 'status', 'planned', 'out', ${by}, 'gate')`;
      await tx`
        insert into kd_spb (do_ref, plan_id, no_do, so_no, expected_since) values (${p.do_ref}, ${p.id}, ${p.no_do}, ${p.so_no}, ${input.now})
        on conflict (do_ref) do update set plan_id = excluded.plan_id, expected_since = excluded.expected_since, received_at = null,
               received_by = null, receiver_name = null, sent_from_factory_at = null, sent_by = null`;

      let eventId: string | null = null;
      if (p.source === "selaras") {
        await tx`
          insert into notify_dispatch (do_id, so_no, departed_on, departed_at, departed_plate, departed_driver, departed_by, tbd)
          values (${p.do_ref}, ${p.so_no}, ${today}, ${input.now}, ${plate}, ${driver}, ${by}, false)
          on conflict (do_id) do update set departed_on = excluded.departed_on, departed_at = excluded.departed_at,
                 departed_plate = excluded.departed_plate, departed_driver = excluded.departed_driver,
                 departed_by = excluded.departed_by, tbd = false, updated_by = excluded.departed_by, updated_at = now()`;
        // A pickup tells the customer nothing (they are the one moving the goods).
        if (p.so_no && p.mode !== "diambil") {
          const [ev] = await insertEvents(
            tx,
            [
              {
                event_key: `do.departed:${p.do_ref}:g${dep!.id}`,
                event_type: "do.departed",
                so_no: p.so_no,
                subject_ref: p.no_do,
                occurred_at: new Date(input.now.getTime() + 7 * 3_600_000),
                payload: {
                  do_id: p.do_ref,
                  no_sj: p.no_do,
                  departure_id: dep!.id,
                  plan_id: p.id,
                  mode: p.mode,
                  no_kendaraan: plate,
                  driver,
                  ekspedisi_name: p.ekspedisi_name,
                  ekspedisi_contact: p.ekspedisi_contact,
                  source: "gate",
                  marked_on: today,
                  by,
                },
              },
            ],
            "manual",
          );
          eventId = ev?.id ?? null;
        }
      }
      await tx`update notify_departures set event_id = ${eventId} where id = ${dep!.id}`;
      out.push({ planId: p.id, noDo: p.no_do, departureId: dep!.id, notify: Boolean(eventId) });
    }
    return out;
  });
}

/** Undo a gate exit while its "sedang dikirim" has not started going out (the 2-minute hold). */
export async function gateUndo(db: AnySql, departureId: string, by: string): Promise<void> {
  await db.begin(async (tx: AnySql) => {
    const [dep] = await tx<{ id: string; do_id: string; event_id: string | null; plan_id: string | null; trip_id: string | null; undone: boolean }[]>`
      select id::text, do_id, event_id::text, plan_id::text, trip_id::text, undone_at is not null as undone
        from notify_departures where id = ${departureId} for update`;
    if (!dep || dep.undone) throw new DispatchError("Tanda keluar ini sudah dibatalkan.", 409);
    if (dep.event_id) {
      const rows = await tx<{ status: string }[]>`
        select status from notify_ledger where event_id = ${dep.event_id} and recipient_role = 'customer'`;
      if (rows.some((r: { status: string }) => SENT.includes(r.status) || r.status === "sending")) {
        throw new DispatchError("Pesan \"sedang dikirim\" sudah terkirim ke pelanggan; tidak bisa dibatalkan.", 409);
      }
      await tx`update notify_ledger set status = 'cancelled', cancel_reason = 'undone', leased_until = null
                where event_id = ${dep.event_id} and status in ('pending', 'held')`;
    }
    const [spb] = await tx<{ received: boolean }[]>`select received_at is not null as received from kd_spb where do_ref = ${dep.do_id}`;
    if (spb?.received) throw new DispatchError("SPB-nya sudah diterima Finance; tidak bisa dibatalkan.", 409);
    await tx`update notify_departures set undone_at = now(), undone_by = ${by} where id = ${dep.id}`;
    await tx`delete from kd_spb where do_ref = ${dep.do_id}`;
    if (dep.trip_id) {
      await tx`update kd_trips set n_do = greatest(n_do - 1, 0) where id = ${dep.trip_id}`;
      await tx`update kd_trips t set undone_at = now(), sheets = 0, m2 = 0 where t.id = ${dep.trip_id}
                 and not exists (select 1 from notify_departures x where x.trip_id = t.id and x.undone_at is null)`;
    }
    if (dep.plan_id) {
      await tx`update kd_plan set status = 'planned', out_at = null, out_by = null, departure_id = null,
                      updated_by = ${by}, updated_at = now() where id = ${dep.plan_id}`;
      await tx`insert into kd_plan_log (plan_id, do_ref, field, from_v, to_v, by_name, source)
               values (${dep.plan_id}, ${dep.do_id}, 'status', 'out', 'planned (batal keluar)', ${by}, 'gate')`;
    }
    if (!isManualRef(dep.do_id)) {
      await tx`update notify_dispatch set departed_on = null, departed_at = null, departed_plate = null, departed_driver = null,
                      departed_by = null, updated_by = ${by}, updated_at = now() where do_id = ${dep.do_id}`;
    }
  });
}

// ── SPB ──────────────────────────────────────────────────────────────────────

export interface SpbRow {
  do_ref: string;
  no_do: string;
  so_no: string | null;
  customer: string | null;
  expected_since: Date;
  sent_from_factory_at: Date | null;
  sent_by: string | null;
  received_at: Date | null;
  received_by: string | null;
  receiver_name: string | null;
  driver_name: string | null;
  mode: string | null;
  days_out: number;
}

/**
 * §23.5.5: every DO let out expects its SPB back. Outstanding SPBs split into
 * "sudah dikirim pabrik" (the admin handed the paper to the office; listed
 * first, oldest first) and "belum dikirim pabrik".
 */
export async function spbList(
  db: AnySql,
  today: string,
): Promise<{ outstanding: SpbRow[]; receivedToday: SpbRow[]; counts: { total: number; out: number; sent: number; notSent: number; received: number; receivedToday: number } }> {
  const rows = await db<SpbRow[]>`
    select s.do_ref, s.no_do, s.so_no, coalesce(m.customer, h.customer_name_text) as customer,
           s.expected_since, s.sent_from_factory_at, s.sent_by, s.received_at, s.received_by, s.receiver_name, p.driver_name, p.mode,
           (${today}::date - (s.expected_since at time zone 'Asia/Jakarta')::date) as days_out
      from kd_spb s
      left join kd_plan p on p.id = s.plan_id
      left join kd_manual_do m on s.do_ref like 'm:%' and m.id::text = substr(s.do_ref, 3)
      left join lateral (
        select customer_name_text from erp_so_header where po_no = s.so_no order by erp_updated_at desc nulls last limit 1) h on true
     where s.received_at is null or (s.received_at at time zone 'Asia/Jakarta')::date = ${today}::date
     order by s.received_at nulls first, (s.sent_from_factory_at is null), s.expected_since`;
  const [c] = await db<{ total: number; received: number; sent: number }[]>`
    select count(*)::int as total, count(received_at)::int as received,
           count(*) filter (where received_at is null and sent_from_factory_at is not null)::int as sent from kd_spb`;
  const outstanding = rows.filter((r: SpbRow) => !r.received_at);
  const receivedToday = rows.filter((r: SpbRow) => r.received_at);
  const total = c?.total ?? 0;
  const out = total - (c?.received ?? 0);
  return {
    outstanding,
    receivedToday,
    counts: { total, out, sent: c?.sent ?? 0, notSent: out - (c?.sent ?? 0), received: c?.received ?? 0, receivedToday: receivedToday.length },
  };
}

/** Finance ticks an SPB received (optionally with who received the paper), or un-ticks it. */
export async function spbReceive(db: AnySql, doRef: string, received: boolean, by: string, receiverName: string | null = null): Promise<void> {
  const name = receiverName?.trim().slice(0, 60) || null;
  const r = await db`
    update kd_spb set received_at = case when ${received} then now() end, received_by = ${received ? by : null},
           receiver_name = ${received ? name : null}
     where do_ref = ${doRef} returning id`;
  if (!r.length) throw new DispatchError("SPB tidak ditemukan.", 404);
}

/** The admin presses "SPB dikirim pabrik" when the paper SPBs leave the factory for the office. */
export async function spbSent(db: AnySql, doRefs: string[], sent: boolean, by: string): Promise<number> {
  if (!doRefs.length) throw new DispatchError("Pilih SPB.");
  const r = await db`
    update kd_spb set sent_from_factory_at = case when ${sent} then coalesce(sent_from_factory_at, now()) end,
           sent_by = case when ${sent} then coalesce(sent_by, ${by}) end
     where do_ref = any(${doRefs}) and received_at is null returning id`;
  return r.length;
}

// ── Gate activity ────────────────────────────────────────────────────────────

export interface TripRow {
  id: string;
  out_at: Date;
  out_date: string;
  mode: string;
  driver: string | null;
  plate: string | null;
  trip: number;
  ekspedisi: string | null;
  guard_name: string | null;
  n_do: number;
  sheets: number;
  m2: number;
  dos: string | null;
}

/** "Aktivitas pintu keluar": every truck let out on a day, with its DOs. */
export async function tripsOn(db: AnySql, date: string): Promise<TripRow[]> {
  return db<TripRow[]>`
    select t.id::text, t.out_at, to_char(t.out_date, 'YYYY-MM-DD') as out_date, t.mode, t.driver, t.plate, t.trip, t.ekspedisi,
           t.guard_name, t.n_do, t.sheets::float8, t.m2::float8,
           (select string_agg(x.no_sj, ', ' order by x.id) from notify_departures x where x.trip_id = t.id and x.undone_at is null) as dos
      from kd_trips t
     where t.out_date = ${date}::date and t.undone_at is null
     order by t.out_at desc`;
}
