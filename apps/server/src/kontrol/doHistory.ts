/**
 * Read-only history for the Laporan DO Harian (YTD and the yearly recap).
 *
 * The order-lane mirror starts ERP_ORDER_BACKFILL_DAYS back, so DOs older than
 * that are not in `erp_do_header`. Widening the lane's cursor would re-write
 * old DOs into the mirror and let the event deriver see them, so history goes
 * into its own tables instead, which nothing but the report reads:
 *
 *   kd_do_hist  ← tbl_1082 (DO headers) from 1 Jan last year
 *   kd_so_hist  ← tbl_1202 (SO headers), for the rep of old DOs
 *
 * Filled once by `backfillHistory()` (Konfigurasi → "Isi riwayat DO", or the
 * API). Run again any time: rows upsert by id. Once the mirror covers a DO the
 * report prefers the mirror's copy.
 */
import { normalizeNumber } from "@kencana/core";
import type { Sql } from "../db/client.js";
import { adaptSoHeaderRow, fetchRawPage, formatMirroredDatetime, type RawPageOptions, type RawPageResult } from "../erp/selarasClient.js";
import { adaptDoHeaderRow } from "../erp/orderTables.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

export async function runDailyReportMigrations(db: AnySql): Promise<void> {
  await db`
    create table if not exists kd_do_hist (
      id                 text primary key,
      so_no              text,
      no_sj              text,
      sj_date            date,
      cara_kirim         text,
      cancel_order       text,
      customer_name_text text,
      total_lembar       numeric,
      total_m2           numeric,
      deleted_at         timestamptz,
      fetched_at         timestamptz not null default now()
    )`;
  await db`create index if not exists kd_do_hist_date_idx on kd_do_hist (sj_date)`;
  await db`
    create table if not exists kd_so_hist (
      po_no              text primary key,
      customer_name_text text,
      sales_name_text    text,
      sales_name_id      text,
      po_date            date,
      fetched_at         timestamptz not null default now()
    )`;
  // Laporan DO Harian settings live with the other Kabar Pesanan settings.
  await db`alter table notify_settings add column if not exists report_enabled  boolean not null default false`;
  await db`alter table notify_settings add column if not exists report_time     text not null default '17:30'`;
  await db`alter table notify_settings add column if not exists report_numbers  text[] not null default '{}'`;
  await db`alter table notify_settings add column if not exists report_group_jid  text`;
  await db`alter table notify_settings add column if not exists report_group_name text`;
  await db`alter table notify_settings add column if not exists report_smile_account text`;
  await db`alter table notify_settings add column if not exists report_send_file boolean not null default true`;
  await db`alter table notify_settings add column if not exists report_skip_sunday boolean not null default true`;
  await db`alter table notify_settings add column if not exists report_sent_on   date`;
  await db`alter table notify_settings add column if not exists report_last      jsonb`;
  // Which number sends: the Kabar Pesanan number (its WhatsApp gateway, the default) or a Smile number.
  await db`alter table notify_settings add column if not exists report_via text not null default 'kabar'`;
  await db`alter table notify_settings add column if not exists report_numbers_seeded boolean not null default false`;
  // The one-time test send asked for through LAPORAN_DO_TEST_TO: its last outcome.
  await db`alter table notify_settings add column if not exists report_test jsonb`;
  await seedReportRecipients(db);
}

/**
 * First recipients from the environment (LAPORAN_DO_NUMBERS, comma-separated),
 * so they are set without the numbers living in the code. Applied once: after
 * that, Konfigurasi owns the list (clearing it there is not undone on restart).
 * Setting recipients sends nothing; the report stays off until switched on.
 */
export async function seedReportRecipients(db: AnySql, env: Record<string, string | undefined> = process.env): Promise<string[]> {
  const raw = env["LAPORAN_DO_NUMBERS"]?.trim();
  if (!raw) return [];
  const numbers = [...new Set(raw.split(/[,;\n]/).map((n) => normalizeNumber(n.trim())).filter((n): n is string => Boolean(n)))].slice(0, 10);
  if (!numbers.length) return [];
  const r = await db`
    update notify_settings set report_numbers = ${numbers}, report_numbers_seeded = true
     where id = 1 and not report_numbers_seeded and report_numbers = '{}' returning id`;
  if (!r.length) await db`update notify_settings set report_numbers_seeded = true where id = 1 and not report_numbers_seeded`;
  return r.length ? numbers : [];
}

type Fetch = (table: "do_header" | "so_header", opts: RawPageOptions) => Promise<RawPageResult>;

export interface BackfillResult {
  dos: number;
  sos: number;
  pages: number;
  error: string | null;
}

/**
 * Pulls DO and SO headers created from `from` (default 1 Jan last year) up to
 * today. Paged by created_at, the filter the order lane already
 * relies on, so no new Selaras behaviour is assumed.
 */
export async function backfillHistory(
  db: AnySql,
  opts: { from?: string; until?: string; pageSize?: number; maxPages?: number; fetch?: Fetch; now?: Date } = {},
): Promise<BackfillResult> {
  const now = opts.now ?? new Date();
  const from = opts.from ?? `${now.getUTCFullYear() - 1}-01-01`;
  const fetch: Fetch = opts.fetch ?? ((t, o) => fetchRawPage(t, o));
  const limit = opts.pageSize ?? 200;
  const maxPages = opts.maxPages ?? 500;
  // Up to today, not to where the mirror seems to begin: its oldest DO can be a
  // stray (one dated Dec 2025 left Dec 2025 – Sep 2026 out of YTD). Overlap is
  // harmless: the report reads a history row only when the mirror lacks that DO.
  const until = opts.until ?? new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
  const res: BackfillResult = { dos: 0, sos: 0, pages: 0, error: null };
  // The ERP reads naive WIB wall-clock digits: send "YYYY-MM-DD 00:00:00" as is.
  const since = formatMirroredDatetime(new Date(`${from}T00:00:00Z`));

  const run = async (table: "do_header" | "so_header", write: (rows: unknown[]) => Promise<{ n: number; past: boolean }>) => {
    for (let page = 1; page <= maxPages; page++) {
      const r = await fetch(table, { params: { created_at__gte: since, order_by: "created_at", order_dir: "asc" }, page, limit });
      if (!r.ok) {
        res.error = `${table}: ${r.error}`;
        return;
      }
      res.pages += 1;
      const { past } = await write(r.rows);
      if (past || r.rows.length < limit || (r.totalPages !== null && page >= r.totalPages)) return;
    }
  };

  await run("do_header", async (raw) => {
    const rows = raw.map(adaptDoHeaderRow).filter((x): x is NonNullable<typeof x> => Boolean(x));
    const keep = rows.filter((r) => r.sj_date && r.sj_date >= from && r.sj_date <= until);
    if (keep.length) {
      await db`
        insert into kd_do_hist ${db(
          keep.map((r) => ({
            id: r.id, so_no: r.so_no, no_sj: r.no_sj, sj_date: r.sj_date, cara_kirim: r.cara_kirim, cancel_order: r.cancel_order,
            customer_name_text: r.customer_name_text, total_lembar: r.total_lembar, total_m2: r.total_m2, deleted_at: r.deleted_at,
          })),
        )}
        on conflict (id) do update set so_no = excluded.so_no, no_sj = excluded.no_sj, sj_date = excluded.sj_date,
          cara_kirim = excluded.cara_kirim, cancel_order = excluded.cancel_order, customer_name_text = excluded.customer_name_text,
          total_lembar = excluded.total_lembar, total_m2 = excluded.total_m2, deleted_at = excluded.deleted_at, fetched_at = now()`;
      res.dos += keep.length;
    }
    // Created well after `until`: the mirror holds the rest.
    const past = rows.length > 0 && rows.every((r) => (r.sj_date ?? "") > until);
    return { n: keep.length, past };
  });
  if (res.error) return res;

  await run("so_header", async (raw) => {
    const rows = raw.map(adaptSoHeaderRow).filter((x): x is NonNullable<typeof x> => Boolean(x && x.po_no));
    const keep = rows.filter((r) => !r.po_date || r.po_date <= until);
    if (keep.length) {
      const byPo = new Map(keep.map((r) => [r.po_no!, r]));
      await db`
        insert into kd_so_hist ${db(
          [...byPo.values()].map((r) => ({
            po_no: r.po_no, customer_name_text: r.customer_name_text, sales_name_text: r.sales_name_text,
            sales_name_id: r.sales_name_id, po_date: r.po_date,
          })),
        )}
        on conflict (po_no) do update set customer_name_text = excluded.customer_name_text, sales_name_text = excluded.sales_name_text,
          sales_name_id = excluded.sales_name_id, po_date = excluded.po_date, fetched_at = now()`;
      res.sos += byPo.size;
    }
    const past = rows.length > 0 && rows.every((r) => (r.po_date ?? "") > until);
    return { n: keep.length, past };
  });
  return res;
}
