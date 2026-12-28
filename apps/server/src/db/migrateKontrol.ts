/**
 * Kontrol DO inside LeadScout (PRD §23.7). Additive only.
 *
 * kd_plan holds the CURRENT plan of each DO (one row per DO, `do_ref`); every
 * change to it (date, driver, truck, trip, mode, status) is a row in
 * kd_plan_log, which is also where "Driver berubah (A → B)" comes from. A DO
 * is either a Selaras DO (`do_ref` = erp_do_header.id) or a manual one typed
 * in by the warehouse admin (`do_ref` = 'm:' || kd_manual_do.id).
 */
import type { Sql } from "./client.js";

export async function runKontrolMigrations(db: Sql): Promise<void> {
  await db`
    create table if not exists kd_drivers (
      id         bigserial primary key,
      name       text not null,
      phone_e164 text,
      active     boolean not null default true,
      created_at timestamptz not null default now()
    )`;
  await db`create unique index if not exists kd_drivers_name_idx on kd_drivers (lower(name))`;
  await db`
    create table if not exists kd_vehicles (
      id         bigserial primary key,
      plate      text not null,
      owner      text not null default 'own',   -- own | hired
      note       text,
      active     boolean not null default true,
      created_at timestamptz not null default now()
    )`;
  await db`create unique index if not exists kd_vehicles_plate_idx on kd_vehicles (plate)`;
  // One PIN per guard (D14): the PIN identifies the guard. Salted SHA-256.
  await db`
    create table if not exists kd_guards (
      id         bigserial primary key,
      name       text not null,
      pin_hash   text not null,
      pin_salt   text not null,
      active     boolean not null default true,
      created_at timestamptz not null default now()
    )`;
  // A PIN per page (admin, manager, sales, accounting) until LeadScout 2.0 auth.
  await db`
    create table if not exists kd_access (
      role       text primary key,
      pin_hash   text not null,
      pin_salt   text not null,
      updated_at timestamptz not null default now()
    )`;
  await db`
    create table if not exists kd_manual_do (
      id           bigserial primary key,
      no_do        text not null,
      so_no        text,
      customer     text,
      phone        text,
      address      text,
      items        text,
      sheets       numeric,
      m2           numeric,
      created_by   text,
      created_at   timestamptz not null default now(),
      cancelled_at timestamptz
    )`;
  await db`create unique index if not exists kd_manual_do_no_idx on kd_manual_do (no_do) where cancelled_at is null`;
  await db`
    create table if not exists kd_plan (
      id                bigserial primary key,
      do_ref            text not null unique,
      source            text not null,              -- selaras | manual
      no_do             text not null,
      so_no             text,
      plan_date         date,                       -- null while delayed without a date
      mode              text not null default 'antar', -- antar | diambil | ekspedisi
      driver_id         bigint,
      driver_name       text,
      driver_phone      text,
      vehicle_plate     text,
      trip              int not null default 1,
      ekspedisi_name    text,
      ekspedisi_contact text,
      biaya             numeric,
      status            text not null default 'planned', -- planned | out | delayed | cancelled
      note              text,
      created_by        text,
      created_at        timestamptz not null default now(),
      updated_by        text,
      updated_at        timestamptz not null default now(),
      out_at            timestamptz,
      out_by            text,
      departure_id      bigint
    )`;
  await db`create index if not exists kd_plan_date_idx on kd_plan (plan_date)`;
  await db`
    create table if not exists kd_plan_log (
      id      bigserial primary key,
      plan_id bigint not null,
      do_ref  text not null,
      field   text not null,
      from_v  text,
      to_v    text,
      by_name text,
      at      timestamptz not null default now()
    )`;
  await db`create index if not exists kd_plan_log_plan_idx on kd_plan_log (plan_id, at)`;
  // Accounting (§23.5.5): every DO marked out expects its SPB back.
  await db`
    create table if not exists kd_spb (
      id             bigserial primary key,
      do_ref         text not null unique,
      plan_id        bigint,
      no_do          text not null,
      so_no          text,
      expected_since timestamptz not null default now(),
      received_at    timestamptz,
      received_by    text
    )`;
  // The gate (D13): which guard let the truck out, against which plan.
  await db`alter table notify_departures alter column plate drop not null`;
  await db`alter table notify_departures add column if not exists guard_id bigint`;
  await db`alter table notify_departures add column if not exists plan_id  bigint`;
  await db`alter table notify_departures add column if not exists mode     text`;
  // D12: "dijadwalkan" from the plan ('plan') or, as before §23, from DO creation
  // ('do_created'). Starts as before; switched to 'plan' at the cut-over (§23.10).
  await db`alter table notify_settings add column if not exists schedule_source text not null default 'do_created'`;
  // §23.6.6: the 13:00 reminder to one internal WhatsApp group (its JID, e.g. 1203…@g.us).
  await db`alter table notify_settings add column if not exists coord_group_jid  text`;
  await db`alter table notify_settings add column if not exists coord_group_name text`;

  // ── Revised §23 (13 Dec 2026) ──────────────────────────────────────────────
  // §23.7 drivers: type (D17 app couriers have no plate until the gate), default
  // plate, vendor for hired trucks (the Finance module's grouping, D18).
  await db`alter table kd_drivers add column if not exists kind          text not null default 'inhouse'`; // inhouse | hired | app
  await db`alter table kd_drivers add column if not exists default_plate text`;
  await db`alter table kd_drivers add column if not exists vendor        text`;
  // D16: goods returned or rejected ("Perlu dikirim ulang"); the plan goes back to
  // the queue as status 'resend' and resend_n counts how often. "Prioritas Manager".
  await db`alter table kd_plan add column if not exists resend_n int not null default 0`;
  await db`alter table kd_plan add column if not exists priority boolean not null default false`;
  // The change feed (§23.3 "Perubahan Pengiriman Terbaru"): a reason per change, "Tandai sudah dilihat".
  await db`alter table kd_plan_log add column if not exists reason  text`;
  await db`create index if not exists kd_plan_log_at_idx on kd_plan_log (at desc)`;
  // A departure that came back (Perlu dikirim ulang) no longer blocks the next exit.
  await db`alter table notify_departures add column if not exists returned_at timestamptz`;
  await db`alter table notify_departures add column if not exists trip_id     bigint`;
  // §23.7 do_trips: one row per truck exit — what the Finance module matches
  // hired-truck invoices against (driver/vendor, DOs, sheets, m²).
  await db`
    create table if not exists kd_trips (
      id         bigserial primary key,
      out_at     timestamptz not null,
      out_date   date not null,
      mode       text not null,
      driver_id  bigint,
      driver     text,
      plate      text,
      trip       int not null default 1,
      ekspedisi  text,
      guard_id   bigint,
      guard_name text,
      n_do       int not null default 0,
      sheets     numeric not null default 0,
      m2         numeric not null default 0,
      undone_at  timestamptz
    )`;
  await db`create index if not exists kd_trips_date_idx on kd_trips (out_date)`;
  // §23.5.5: the admin presses "SPB dikirim pabrik" when the paper leaves the factory;
  // finance ticks it received with the receiver's name.
  await db`alter table kd_spb add column if not exists sent_from_factory_at timestamptz`;
  await db`alter table kd_spb add column if not exists sent_by             text`;
  await db`alter table kd_spb add column if not exists receiver_name       text`;
  // D15: Excel is an emergency fallback; every upload applied is logged and shown on the dashboard.
  await db`
    create table if not exists kd_import_log (
      id        bigserial primary key,
      at        timestamptz not null default now(),
      by_name   text,
      plan_date date,
      file_name text,
      rows_read int not null default 0,
      rows_ok   int not null default 0
    )`;
  // §23.14 C1: why a DO is held ("alasan tertunda"), from Kontrol DO's fixed list; internal only.
  await db`alter table kd_plan add column if not exists hold_reason text`;
  await db`alter table kd_plan add column if not exists hold_note   text`;
  await db`alter table kd_plan_log add column if not exists hold_reason text`;
  // Who made the change: admin, manager, gate, excel or system (Kontrol DO's "sumber").
  await db`alter table kd_plan_log add column if not exists source text`;
  // §23.14 C2: the change feed is marked seen separately by the admin and the manager.
  await db`alter table kd_plan_log add column if not exists seen_admin_at   timestamptz`;
  await db`alter table kd_plan_log add column if not exists seen_admin_by   text`;
  await db`alter table kd_plan_log add column if not exists seen_manager_at timestamptz`;
  await db`alter table kd_plan_log add column if not exists seen_manager_by text`;
  // The one shared mark (seen_at/seen_by, 13 Dec) counts as seen by both, then goes.
  await db.unsafe(`
    do $$ begin
      if exists (select 1 from information_schema.columns
                  where table_schema = current_schema() and table_name = 'kd_plan_log' and column_name = 'seen_at') then
        update kd_plan_log set seen_admin_at = seen_at, seen_admin_by = seen_by,
                               seen_manager_at = seen_at, seen_manager_by = seen_by
         where seen_at is not null;
        alter table kd_plan_log drop column seen_at;
        alter table kd_plan_log drop column if exists seen_by;
      end if;
    end $$`);
  // Queue start (14 Dec 2026): Selaras DOs dated before LeadScout's Kontrol DO went
  // into use, and never planned or ticked out here, were handled in the old Kontrol
  // DO; they stay out of the queue (Cek status still finds them). Set once, when the
  // column is added; the manager can move it on the Dashboard.
  await db.unsafe(`
    do $$ begin
      if not exists (select 1 from information_schema.columns
                      where table_schema = current_schema() and table_name = 'notify_settings' and column_name = 'kd_queue_since') then
        alter table notify_settings add column kd_queue_since date;
        update notify_settings set kd_queue_since = date '2026-12-14' where id = 1;
      end if;
    end $$`);
  // Who pressed Keluar, provably (17 Dec): the guard re-types their PIN on every
  // exit, and the device it came from is kept for investigations.
  await db`alter table notify_departures add column if not exists client_ip  text`;
  await db`alter table notify_departures add column if not exists user_agent text`;
  await db`alter table notify_departures add column if not exists device_id  text`;
  await applyDriverCleanup(db);
  await applyManualM2Fix(db);
}

/**
 * Manual DOs whose m² an Excel upload read 1,000 times too big ("2,977" as
 * thousands), and the trips that added them up. Once, recorded in kd_data_fixes.
 */
export async function applyManualM2Fix(db: Sql, fix = "2026-12-28-manual-m2"): Promise<string[] | null> {
  return db.begin(async (tx: any) => {
    const [claimed] = await tx`insert into kd_data_fixes (id) values (${fix}) on conflict (id) do nothing returning id`;
    if (!claimed) return null;
    const rows = await tx`
      update kd_manual_do set m2 = m2 / 1000
       where sheets > 0 and m2 / sheets > 20 and m2 / 1000 / sheets <= 20
      returning id::text, no_do, m2 * 999 as excess`;
    for (const r of rows) {
      await tx`
        update kd_trips t set m2 = greatest(t.m2 - ${r.excess}, 0)
          from notify_departures x
         where x.do_id = ${`m:${r.id}`} and x.undone_at is null and t.id = x.trip_id and t.undone_at is null`;
    }
    const fixed = rows.map((r: { no_do: string }) => r.no_do);
    await tx`update kd_data_fixes set detail = ${tx.json({ fixed })} where id = ${fix}`;
    console.info(`[kontrol] manual DO m² fix ${fix}: ${JSON.stringify(fixed)}`);
    return fixed;
  });
}

/**
 * D19, the warehouse admin's cleaned driver list (23 Dec 2026): names marked
 * "Hapus" (typos and duplicates). Applied once, recorded in kd_data_fixes. A
 * name never used on a plan or trip is deleted; one that was is deactivated,
 * so history keeps it but the picker no longer offers it.
 */
export const DRIVERS_HAPUS_2026_12_23 = ["Ferdiansyah", "Juhandi", "Sasro Picku", "Sasro pickup", "sasro tim"];

export async function applyDriverCleanup(
  db: Sql,
  fix = "2026-12-23-drivers-hapus",
  names: string[] = DRIVERS_HAPUS_2026_12_23,
): Promise<{ deleted: string[]; deactivated: string[] } | null> {
  await db`
    create table if not exists kd_data_fixes (
      id         text primary key,
      applied_at timestamptz not null default now(),
      detail     jsonb
    )`;
  const keys = names.map((n) => n.trim().replace(/\s+/g, " ").toLowerCase());
  return db.begin(async (tx: any) => {
    const [claimed] = await tx`insert into kd_data_fixes (id) values (${fix}) on conflict (id) do nothing returning id`;
    if (!claimed) return null;
    const rows = await tx<{ id: string; name: string; used: boolean }[]>`
      select d.id::text, d.name,
             (exists (select 1 from kd_plan p where p.driver_id = d.id) or exists (select 1 from kd_trips t where t.driver_id = d.id)) as used
        from kd_drivers d
       where lower(regexp_replace(trim(d.name), '[[:space:]]+', ' ', 'g')) = any(${keys})`;
    const deleted = rows.filter((r: { used: boolean }) => !r.used).map((r: { name: string }) => r.name);
    const deactivated = rows.filter((r: { used: boolean }) => r.used).map((r: { name: string }) => r.name);
    const unused = rows.filter((r: { used: boolean }) => !r.used).map((r: { id: string }) => r.id);
    const used = rows.filter((r: { used: boolean }) => r.used).map((r: { id: string }) => r.id);
    if (unused.length) await tx`delete from kd_drivers where id = any(${unused}::bigint[])`;
    if (used.length) await tx`update kd_drivers set active = false where id = any(${used}::bigint[])`;
    const detail = { deleted, deactivated, notFound: names.filter((n, i) => !rows.some((r: { name: string }) => r.name.trim().replace(/\s+/g, " ").toLowerCase() === keys[i])) };
    await tx`update kd_data_fixes set detail = ${tx.json(detail)} where id = ${fix}`;
    console.info(`[kontrol] driver cleanup ${fix}: ${JSON.stringify(detail)}`);
    return { deleted, deactivated };
  });
}
