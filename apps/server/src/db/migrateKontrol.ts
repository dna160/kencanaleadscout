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
}
