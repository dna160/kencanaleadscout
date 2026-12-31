/**
 * Laporan DO Harian — the end-of-day DO report for management (Pak Aswan,
 * Yudi, Nico). Replaces the hand-built "Rekap Sales Marketing" workbook that
 * the admin re-types from XTable every day.
 *
 * Source of truth is Selaras (XTable), read from the order-lane mirror:
 *   - DOs:      erp_do_header (sj_date = Tanggal DO, total_lembar, total_m2)
 *   - SOs:      erp_so_header + erp_so_line ("SO masuk" = orders taken that day)
 *   - reps:     erp_so_header.sales_name_* → erp_sales (department = tim)
 * plus the factory side from Kontrol DO when its tables exist (gate exits and
 * the queue). The mirror only reaches back ERP_ORDER_BACKFILL_DAYS, so the YTD
 * and the yearly recap also read `kd_do_hist` / `kd_so_hist`: a read-only copy
 * of older DOs and SO headers filled once by `backfillHistory()` (doHistory.ts).
 * Nothing here writes to the mirror, so no order event can fire from it.
 *
 * Output: one .xlsx (Ringkasan with product lines, Per Sales)
 * and one short WhatsApp text.
 *
 * m² comes from the DO lines, as Kontrol DO counts it: each line's sheets
 * delivered × the panel's size on its SO line (p × l, mm), or a standard sheet
 * (1220 × 2440 = 2.9768 m²) for a panel without a size; non-panel lines add
 * sheets but no m². A DO without lines in the mirror, and every history DO
 * (headers only), counts total_lembar × 2.9768. Selaras' own header
 * `total_m2` is not used: its values are not square metres (23 Dec 2026: about
 * 700 per sheet).
 */
import ExcelJS from "exceljs";
import type { Sql } from "../db/client.js";
import { addDaysIso } from "../notify/messages.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

// ── Shape ────────────────────────────────────────────────────────────────────

export interface Qty {
  dos: number;
  lembar: number;
  m2: number;
}

export interface SalesRow {
  tim: string;
  sales: string;
  today: number;
  yesterday: number;
  mtd: number;
  prevMtd: number;
  ytd: number;
  dosMtd: number;
}

export interface DoRow {
  no_sj: string;
  so_no: string | null;
  customer: string;
  sales: string;
  tim: string;
  cara_kirim: string;
  lembar: number;
  m2: number;
  gate: string;
}

export interface QueueItem {
  no_sj: string;
  sj_date: string | null;
  age_days: number;
  customer: string;
  sales: string;
  status: string;
  driver: string;
  m2: number;
  note: string;
  /** The day it was planned for; null when not planned (or held without a date). */
  plan_date?: string | null;
}

export interface MatrixRow {
  tim: string;
  sales: string;
  customer: string;
  months: number[]; // 12, m²
  weeks: number[]; // 5, m², the report's month
  total: number;
}

export interface ProductLine {
  line: string;
  today: Qty;
  mtd: { lembar: number; m2: number };
}

/** "MACO" / "alcopan" → "Maco" / "Alcopan"; no brand → "Lainnya". */
export function productLineName(brand: string | null | undefined): string {
  const b = brand?.trim();
  if (!b) return "Lainnya";
  return b.toLowerCase().replace(/(^|[\s/-])(\p{L})/gu, (_m, sep: string, c: string) => sep + c.toUpperCase());
}

/** Where a DO ships from: null = the factory, else the satellite warehouse's name. */
export type Gudang = string | null;

const GUDANG_CODE: Record<string, string> = { GB: "Bekasi", GSBY: "Surabaya", GMDN: "Medan" };

/**
 * The DO number carries the warehouse: KP/DO-GB-… Bekasi, KP/DO-GSBY-… Surabaya,
 * plain KP/DO-… the factory. Another G… code is a new warehouse, shown by its
 * code. Medan has no code of its own: a plain DO of the Branch Medan team is
 * Medan's, unless Kontrol DO at the factory has planned it or let it out.
 */
export function gudangOf(noSj: string, tim: string, atFactory: boolean): Gudang {
  const code = /DO-(G[A-Z]+)-/i.exec(noSj)?.[1]?.toUpperCase();
  if (code) return GUDANG_CODE[code] ?? code;
  return /^branch medan$/i.test(tim.trim()) && !atFactory ? "Medan" : null;
}

export interface SatelitRow {
  gudang: string;
  today: Qty;
  mtd: Qty;
  /** DOs with no recorded exit: these warehouses do not use Kontrol DO yet. */
  untracked: number | null;
}

export interface DailyReport {
  date: string;
  generatedAt: Date;
  /** Since when the data runs without a missing month (a stray older DO does not count). */
  coverageFrom: string | null;
  today: Qty & { antar: Qty; ambil: Qty };
  yesterday: Qty;
  /** "kemarin", or the weekday name when the previous working day was not yesterday. */
  yesterdayLabel: string;
  /** Kontrol DO gate exits on the day; null when Kontrol DO is not installed. */
  gate: Qty | null;
  /** The factory's share of today and the month. */
  pabrik: { today: Qty & { antar: Qty; ambil: Qty }; mtd: Qty };
  /** The satellite warehouses with DOs this month or still open, largest first. */
  satelit: SatelitRow[];
  so: Qty;
  mtd: Qty & { prevM2: number; lyM2: number | null };
  ytd: Qty & { lyM2: number | null };
  /** Factory DOs only: the satellite warehouses do not record exits. */
  queue: { total: number; overdue2: number; items: QueueItem[] } | null;
  bySales: SalesRow[];
  byTim: { tim: string; today: number; mtd: number; prevMtd: number; ytd: number }[];
  topCustomers: { customer: string; sales: string; m2: number }[];
  /** Sheets and m² per product line (SO line brand), today and month to date. */
  productLines: ProductLine[];
  dos: DoRow[];
  matrix: MatrixRow[];
}

// ── Dates ────────────────────────────────────────────────────────────────────

const MONTHS_ID = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
const MON3 = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const DAYS_ID = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];

export function longDateId(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${DAYS_ID[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS_ID[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The same day-of-month one month earlier, clamped to that month's last day. */
export function sameDayPrevMonth(iso: string): { from: string; to: string } {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return { from: `${py}-${pad(pm)}-01`, to: `${py}-${pad(pm)}-${pad(Math.min(d, last))}` };
}

function minusYear(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y - 1, m, 0)).getUTCDate();
  return `${y - 1}-${String(m).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

/**
 * The start of the unbroken run of months ending at the latest date: walking
 * back, the first month without a single DO ends it.
 */
export function contiguousFrom(dates: string[]): string | null {
  const first = new Map<string, string>();
  for (const d of dates) {
    const m = d.slice(0, 7);
    const f = first.get(m);
    if (!f || d < f) first.set(m, d);
  }
  let from: string | null = null;
  for (let m = [...first.keys()].sort().pop(); m && first.has(m); m = addDaysIso(`${m}-01`, -1).slice(0, 7)) from = first.get(m)!;
  return from;
}

/** Data from `cov` covers a period starting `iso` (a week's grace: no DOs on New Year's days). */
export const coversFrom = (cov: string | null, iso: string): boolean => cov !== null && cov <= addDaysIso(iso, 7);

/** Week of the month as the old recap counts it: days 1–7, 8–14, 15–21, 22–28, 29–31. */
export const weekOfMonth = (day: number) => Math.min(4, Math.floor((day - 1) / 7));

// ── Gather ───────────────────────────────────────────────────────────────────

const has = async (db: AnySql, table: string): Promise<boolean> => {
  const [r] = await db.unsafe(`select to_regclass($1) is not null as yes`, [table]);
  return Boolean(r?.yes);
};

/** A standard ACP sheet, 1220 × 2440 mm, in m². */
const SHEET = 2.9768;

/** m² of one sheet on a DO line: the panel's size, else a standard sheet for a panel, else none (accessories). */
const LINE_M2 = `(case when coalesce(sl.p, 0) > 0 and coalesce(sl.l, 0) > 0 then sl.p * sl.l / 1e6
                       when coalesce(sl.th_panel, 0) > 0 then ${SHEET} else 0 end)`;

/** Sheets and m² per DO from its lines (see the header comment). */
const DO_LINES_SQL = `
  select l.sj_id, sum(l.qty_delivered) as lembar, count(*) as n,
         sum(l.qty_delivered * ${LINE_M2}) as m2
    from erp_do_line l left join erp_so_line sl on sl.id = l.so_item_no
   where l.deleted_at is null
   group by l.sj_id`;

/**
 * Every live DO the report can see: the mirror, plus history rows the mirror
 * does not hold. One row per DO with its rep and tim resolved.
 */
function doAllSql(withHist: boolean, withSoHist: boolean): string {
  const hist = withHist
    ? `union all
       select h.id, h.so_no, h.no_sj, h.sj_date, h.customer_name_text, h.cara_kirim, h.total_lembar,
              coalesce(h.total_lembar, 0) * ${SHEET}
         from kd_do_hist h
        where h.deleted_at is null and lower(coalesce(h.cancel_order, '')) <> 'yes'
          and not exists (select 1 from erp_do_header x where x.id = h.id)`
    : "";
  const soHist = withSoHist
    ? `left join kd_so_hist sh on so.po_no is null and sh.po_no = d.so_no`
    : `left join (select null::text as po_no, null::text as sales_name_text, null::text as sales_name_id, null::text as customer_name_text) sh on false`;
  return `
    with ln as (${DO_LINES_SQL}),
    d as (
      select h.id, h.so_no, h.no_sj, h.sj_date, h.customer_name_text, h.cara_kirim,
             coalesce(ln.lembar, h.total_lembar) as total_lembar,
             case when ln.n > 0 then ln.m2 else coalesce(h.total_lembar, 0) * ${SHEET} end as total_m2
        from erp_do_header h left join ln on ln.sj_id = h.id
       where h.deleted_at is null and lower(coalesce(h.cancel_order, '')) <> 'yes'
      ${hist}
    )
    select d.id, d.so_no, coalesce(d.no_sj, d.id) as no_sj, d.sj_date,
           coalesce(nullif(trim(d.customer_name_text), ''), so.customer_name_text, sh.customer_name_text, '(tanpa nama)') as customer,
           coalesce(nullif(trim(coalesce(so.sales_name_text, sh.sales_name_text)), ''), '(tanpa sales)') as sales,
           coalesce(nullif(trim(s.department), ''), 'Lainnya') as tim,
           coalesce(d.cara_kirim, '') as cara_kirim,
           coalesce(d.total_lembar, 0)::float8 as lembar, coalesce(d.total_m2, 0)::float8 as m2
      from d
      left join lateral (select po_no, sales_name_text, sales_name_id, customer_name_text from erp_so_header
                          where po_no = d.so_no order by erp_updated_at desc nulls last limit 1) so on true
      ${soHist}
      left join lateral (select department from erp_sales e
                          where e.id = coalesce(so.sales_name_id, sh.sales_name_id)
                             or (coalesce(so.sales_name_id, sh.sales_name_id) is null
                                 and lower(trim(e.sales_name)) = lower(trim(coalesce(so.sales_name_text, sh.sales_name_text))))
                          order by (e.id = coalesce(so.sales_name_id, sh.sales_name_id)) desc nulls last limit 1) s on true`;
}

interface RawDo {
  id: string;
  so_no: string | null;
  no_sj: string;
  sj_date: string;
  customer: string;
  sales: string;
  tim: string;
  cara_kirim: string;
  lembar: number;
  m2: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const sumQ = (rows: { lembar: number; m2: number }[]): Qty => ({
  dos: rows.length,
  lembar: Math.round(rows.reduce((a, r) => a + r.lembar, 0)),
  m2: r2(rows.reduce((a, r) => a + r.m2, 0)),
});
const isAmbil = (c: string) => /ambil/i.test(c);

export async function gatherDailyReport(db: AnySql, date: string, now = new Date()): Promise<DailyReport> {
  const [withHist, withSoHist, withKd, withDep] = await Promise.all([
    has(db, "kd_do_hist"), has(db, "kd_so_hist"), has(db, "kd_plan"), has(db, "notify_departures"),
  ]);
  const year = Number(date.slice(0, 4));
  const from = `${year - 1}-01-01`; // last year too, for the YoY lines

  const rows = (await db.unsafe(
    `select x.id, x.so_no, x.no_sj, to_char(x.sj_date, 'YYYY-MM-DD') as sj_date, x.customer, x.sales, x.tim, x.cara_kirim, x.lembar, x.m2
       from (${doAllSql(withHist, withSoHist)}) x
      where x.sj_date between $1::date and $2::date`,
    [from, date],
  )) as RawDo[];

  const coverageFrom = contiguousFrom(rows.map((r) => r.sj_date));

  // The previous working day: Monday compares with Saturday, not an empty Sunday.
  const yday = addDaysIso(date, new Date(`${date}T00:00:00Z`).getUTCDay() === 1 ? -2 : -1);
  const monthFrom = `${date.slice(0, 7)}-01`;
  const prev = sameDayPrevMonth(date);
  const lyTo = minusYear(date);
  const lyMonthFrom = `${lyTo.slice(0, 7)}-01`;
  const yearFrom = `${year}-01-01`;
  const lyYearFrom = `${year - 1}-01-01`;
  const covers = (iso: string) => coversFrom(coverageFrom, iso);

  const inRange = (a: string, b: string) => rows.filter((r) => r.sj_date >= a && r.sj_date <= b);
  const todayRows = rows.filter((r) => r.sj_date === date);
  const mtdRows = inRange(monthFrom, date);
  const ytdRows = inRange(yearFrom, date);

  // Gate exits on the day (Kontrol DO), with Selaras m² where the DO is in the mirror.
  let gate: Qty | null = null;
  const exits = new Map<string, string>(); // do_id → "HH:MI"
  if (withDep) {
    // m² as for the DOs above; a manual DO (Kontrol DO) brings its own sheets and m².
    const manual = withKd ? `left join kd_manual_do m on x.do_id like 'm:%' and m.id::text = substr(x.do_id, 3)` : `left join (select null::numeric as sheets, null::numeric as m2) m on false`;
    const g = (await db.unsafe(
      `with ln as (${DO_LINES_SQL})
       select x.do_id, to_char(x.departed_at at time zone 'Asia/Jakarta', 'HH24:MI') as at,
              coalesce(m.sheets, ln.lembar, d.total_lembar, 0)::float8 as lembar,
              coalesce(m.m2, case when ln.n > 0 then ln.m2 end, coalesce(d.total_lembar, 0) * ${SHEET}, 0)::float8 as m2
         from notify_departures x left join erp_do_header d on d.id = x.do_id
         left join ln on ln.sj_id = x.do_id
         ${manual}
        where x.undone_at is null and (x.departed_at at time zone 'Asia/Jakarta')::date = $1::date`,
      [date],
    )) as { do_id: string; at: string; lembar: number; m2: number }[];
    for (const e of g) exits.set(e.do_id, e.at);
    gate = sumQ(g);
  }

  // Factory or satellite warehouse. Medan's DOs carry no code, so ask Kontrol DO which ones the factory handled.
  const medan = rows.filter((r) => gudangOf(r.no_sj, r.tim, false) === "Medan").map((r) => r.id);
  const atFactory = new Set<string>();
  for (const [on, sql] of [
    [withKd, "select do_ref as id from kd_plan where do_ref = any($1::text[])"],
    [withDep, "select do_id as id from notify_departures where undone_at is null and do_id = any($1::text[])"],
  ] as const) {
    if (on && medan.length) for (const x of (await db.unsafe(sql, [medan])) as { id: string }[]) atFactory.add(x.id);
  }
  const gudang = (r: RawDo): Gudang => gudangOf(r.no_sj, r.tim, atFactory.has(r.id));

  // Plan status for today's DOs that have not left.
  const planStatus = new Map<string, string>();
  if (withKd) {
    const ps = (await db.unsafe(
      `select do_ref, status, coalesce(driver_name, case mode when 'diambil' then 'Diambil' when 'ekspedisi' then 'Ekspedisi' end) as driver
         from kd_plan where source = 'selaras' and do_ref = any($1::text[])`,
      [todayRows.map((r) => r.id)],
    )) as { do_ref: string; status: string; driver: string | null }[];
    for (const p of ps) planStatus.set(p.do_ref, `${STATUS_ID[p.status] ?? p.status}${p.driver ? ` · ${p.driver}` : ""}`);
  }

  const dos: DoRow[] = todayRows
    .map((r) => ({
      no_sj: r.no_sj,
      so_no: r.so_no,
      customer: r.customer,
      sales: r.sales,
      tim: r.tim,
      cara_kirim: isAmbil(r.cara_kirim) ? "Diambil" : r.cara_kirim ? "Diantar" : "",
      lembar: r.lembar,
      m2: r.m2,
      gate: exits.has(r.id) ? `Keluar ${exits.get(r.id)}` : planStatus.get(r.id) ?? (withKd ? "Belum direncanakan" : ""),
    }))
    .sort((a, b) => a.tim.localeCompare(b.tim) || a.sales.localeCompare(b.sales) || a.no_sj.localeCompare(b.no_sj));

  // SO masuk on the day: orders taken (po_date), m² from the lines' size (mm) or one standard sheet.
  const [so] = (await db.unsafe(
    `select count(distinct h.po_no)::int as dos,
            coalesce(sum(l.qty_order), 0)::float8 as lembar,
            coalesce(sum(l.qty_order * case when coalesce(l.p, 0) > 0 and coalesce(l.l, 0) > 0 then l.p * l.l / 1e6 else 2.9768 end), 0)::float8 as m2
       from erp_so_header h left join erp_so_line l on l.po_no = h.po_no
      where h.po_date = $1::date and coalesce(h.status_order, '') !~* 'cancel|batal'`,
    [date],
  )) as Qty[];

  // Queue: every DO due by today that has not left the gate (Kontrol DO).
  let queue: DailyReport["queue"] = null;
  const untracked = new Map<string, number>();
  if (withKd) {
    const { queue: kdQueue, holdLabel } = await import("./plan.js");
    const q = (await kdQueue(db, date)) as any[];
    const byId = new Map(rows.map((x) => [x.id, x]));
    const waiting = q.filter(
      (r) => ["unplanned", "planned", "delayed", "resend"].includes(r.status) && !(r.status === "unplanned" && r.out_at) && !(r.plan_date && r.plan_date > date) && (!r.sj_date || r.sj_date <= date)
        && !/^test\b/i.test(r.no_do), // test entries typed in Selaras
    );
    const items: QueueItem[] = waiting
      .filter((r) => {
        const raw = byId.get(r.do_ref);
        const g = raw ? gudang(raw) : gudangOf(r.no_do, "", false);
        if (g) untracked.set(g, (untracked.get(g) ?? 0) + 1);
        return !g;
      })
      .map((r) => ({
        no_sj: r.no_do,
        sj_date: r.sj_date,
        age_days: Math.max(0, Number(r.age_days ?? 0)),
        customer: r.customer ?? "",
        sales: r.sales ?? "",
        status: STATUS_ID[r.status] ?? r.status,
        driver: r.mode === "diambil" ? "Diambil" : r.mode === "ekspedisi" ? `Ekspedisi ${r.ekspedisi_name ?? ""}`.trim() : r.driver_name ?? "",
        m2: Number(r.m2) > 0 ? Number(r.m2) : byId.get(r.do_ref)?.m2 ?? 0,
        plan_date: r.plan_date ?? null,
        note: (r.hold_reason ? holdLabel(r.hold_reason, r.hold_note ?? null) : null) ?? r.note ?? "",
      }))
      .sort((a, b) => b.age_days - a.age_days || a.no_sj.localeCompare(b.no_sj));
    queue = { total: items.length, overdue2: items.filter((i) => i.age_days >= 2).length, items };
  }

  // Per sales and per tim.
  const key = (r: RawDo) => `${r.tim}\u0000${r.sales}`;
  const sales = new Map<string, SalesRow>();
  const bump = (r: RawDo, f: (s: SalesRow) => void) => {
    const s = sales.get(key(r)) ?? { tim: r.tim, sales: r.sales, today: 0, yesterday: 0, mtd: 0, prevMtd: 0, ytd: 0, dosMtd: 0 };
    f(s);
    sales.set(key(r), s);
  };
  for (const r of rows) {
    if (r.sj_date === date) bump(r, (s) => (s.today += r.m2));
    if (r.sj_date === yday) bump(r, (s) => (s.yesterday += r.m2));
    if (r.sj_date >= monthFrom && r.sj_date <= date) bump(r, (s) => { s.mtd += r.m2; s.dosMtd += 1; });
    if (r.sj_date >= prev.from && r.sj_date <= prev.to) bump(r, (s) => (s.prevMtd += r.m2));
    if (r.sj_date >= yearFrom && r.sj_date <= date) bump(r, (s) => (s.ytd += r.m2));
  }
  const bySales = [...sales.values()]
    .filter((s) => s.ytd > 0 || s.prevMtd > 0)
    .map((s) => ({ ...s, today: r2(s.today), yesterday: r2(s.yesterday), mtd: r2(s.mtd), prevMtd: r2(s.prevMtd), ytd: r2(s.ytd) }))
    .sort((a, b) => a.tim.localeCompare(b.tim) || b.mtd - a.mtd || a.sales.localeCompare(b.sales));
  const tims = new Map<string, DailyReport["byTim"][number]>();
  for (const s of bySales) {
    const t = tims.get(s.tim) ?? { tim: s.tim, today: 0, mtd: 0, prevMtd: 0, ytd: 0 };
    t.today = r2(t.today + s.today);
    t.mtd = r2(t.mtd + s.mtd);
    t.prevMtd = r2(t.prevMtd + s.prevMtd);
    t.ytd = r2(t.ytd + s.ytd);
    tims.set(s.tim, t);
  }
  const byTim = [...tims.values()].sort((a, b) => b.mtd - a.mtd);

  const custToday = new Map<string, { customer: string; sales: string; m2: number }>();
  for (const r of todayRows) {
    const c = custToday.get(r.customer) ?? { customer: r.customer, sales: r.sales, m2: 0 };
    c.m2 = r2(c.m2 + r.m2);
    custToday.set(r.customer, c);
  }
  const topCustomers = [...custToday.values()].sort((a, b) => b.m2 - a.m2).slice(0, 5);

  // Yearly recap: tim → sales → customer × month, and the report month by week.
  const month = Number(date.slice(5, 7)) - 1;
  const mx = new Map<string, MatrixRow>();
  for (const r of ytdRows) {
    const k = `${r.tim}\u0000${r.sales}\u0000${r.customer}`;
    const m = mx.get(k) ?? { tim: r.tim, sales: r.sales, customer: r.customer, months: Array(12).fill(0), weeks: Array(5).fill(0), total: 0 };
    const mi = Number(r.sj_date.slice(5, 7)) - 1;
    m.months[mi] = r2(m.months[mi] + r.m2);
    if (mi === month) {
      const w = weekOfMonth(Number(r.sj_date.slice(8, 10)));
      m.weeks[w] = r2(m.weeks[w] + r.m2);
    }
    m.total = r2(m.total + r.m2);
    mx.set(k, m);
  }
  const matrix = [...mx.values()].sort(
    (a, b) => a.tim.localeCompare(b.tim) || a.sales.localeCompare(b.sales) || b.total - a.total || a.customer.localeCompare(b.customer),
  );

  // Product lines: the DO lines of this month's mirror DOs, grouped by the SO line's brand (same m² rule as above).
  const pl = (await db.unsafe(
    `select sl.brand_text as brand,
            count(distinct d.id) filter (where d.sj_date = $2::date)::int as dos_today,
            coalesce(sum(l.qty_delivered) filter (where d.sj_date = $2::date), 0)::float8 as lembar_today,
            coalesce(sum(l.qty_delivered * ${LINE_M2}) filter (where d.sj_date = $2::date), 0)::float8 as m2_today,
            coalesce(sum(l.qty_delivered), 0)::float8 as lembar_mtd,
            coalesce(sum(l.qty_delivered * ${LINE_M2}), 0)::float8 as m2_mtd
       from erp_do_header d
       join erp_do_line l on l.sj_id = d.id and l.deleted_at is null
       left join erp_so_line sl on sl.id = l.so_item_no
      where d.deleted_at is null and lower(coalesce(d.cancel_order, '')) <> 'yes'
        and d.sj_date between $1::date and $2::date
      group by 1`,
    [monthFrom, date],
  )) as { brand: string | null; dos_today: number; lembar_today: number; m2_today: number; lembar_mtd: number; m2_mtd: number }[];
  const plMap = new Map<string, ProductLine>();
  for (const x of pl) {
    const line = productLineName(x.brand);
    const cur = plMap.get(line) ?? { line, today: { dos: 0, lembar: 0, m2: 0 }, mtd: { lembar: 0, m2: 0 } };
    cur.today.dos += x.dos_today;
    cur.today.lembar += Math.round(x.lembar_today);
    cur.today.m2 = r2(cur.today.m2 + x.m2_today);
    cur.mtd.lembar += Math.round(x.lembar_mtd);
    cur.mtd.m2 = r2(cur.mtd.m2 + x.m2_mtd);
    plMap.set(line, cur);
  }
  const productLines = [...plMap.values()]
    .filter((x) => x.mtd.lembar > 0)
    .sort((a, b) => (a.line === "Lainnya" ? 1 : 0) - (b.line === "Lainnya" ? 1 : 0) || b.today.m2 - a.today.m2 || b.mtd.m2 - a.mtd.m2);

  const split = (rs: RawDo[]) => ({ ...sumQ(rs), antar: sumQ(rs.filter((r) => !isAmbil(r.cara_kirim))), ambil: sumQ(rs.filter((r) => isAmbil(r.cara_kirim))) });
  const names = new Set([...mtdRows.map(gudang).filter((g): g is string => g !== null), ...untracked.keys()]);
  const satelit: SatelitRow[] = [...names]
    .map((g) => ({
      gudang: g,
      today: sumQ(todayRows.filter((r) => gudang(r) === g)),
      mtd: sumQ(mtdRows.filter((r) => gudang(r) === g)),
      untracked: withKd ? untracked.get(g) ?? 0 : null,
    }))
    .sort((a, b) => b.mtd.m2 - a.mtd.m2 || a.gudang.localeCompare(b.gudang));

  return {
    date,
    generatedAt: now,
    coverageFrom,
    today: split(todayRows),
    yesterday: sumQ(rows.filter((r) => r.sj_date === yday)),
    yesterdayLabel: yday === addDaysIso(date, -1) ? "kemarin" : DAYS_ID[new Date(`${yday}T00:00:00Z`).getUTCDay()]!,
    gate,
    pabrik: { today: split(todayRows.filter((r) => !gudang(r))), mtd: sumQ(mtdRows.filter((r) => !gudang(r))) },
    satelit,
    so: { dos: so?.dos ?? 0, lembar: Math.round(so?.lembar ?? 0), m2: r2(so?.m2 ?? 0) },
    mtd: {
      ...sumQ(mtdRows),
      prevM2: sumQ(inRange(prev.from, prev.to)).m2,
      lyM2: covers(lyMonthFrom) ? sumQ(inRange(lyMonthFrom, lyTo)).m2 : null,
    },
    ytd: { ...sumQ(ytdRows), lyM2: covers(lyYearFrom) ? sumQ(inRange(lyYearFrom, lyTo)).m2 : null },
    queue,
    bySales,
    byTim,
    topCustomers,
    productLines,
    dos,
    matrix,
  };
}

const STATUS_ID: Record<string, string> = {
  unplanned: "Belum direncanakan", planned: "Belum keluar", out: "Terkirim", delayed: "Ditunda",
  cancelled: "Dibatalkan", resend: "Perlu dikirim ulang",
};

// ── WhatsApp text ────────────────────────────────────────────────────────────

const nf = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
export const fmt = (n: number) => nf.format(Math.round(n));

/** "▲12%" / "▼5%" / "=" against a base; "" when there is no base. */
export function delta(cur: number, base: number | null): string {
  if (base === null || base <= 0) return "";
  const p = Math.round(((cur - base) / base) * 100);
  return p === 0 ? "=" : p > 0 ? `▲${p}%` : `▼${Math.abs(p)}%`;
}

/**
 * The daily WhatsApp summary. Short on purpose ("WA kepanjangan"): the
 * numbers that moved today, the month and the year; the detail is in the Excel.
 */
export function renderDailySummary(r: DailyReport, opts: { withFile?: boolean } = {}): string {
  const L: string[] = [];
  const dd = (cur: number, base: number | null, label: string) => {
    const d = delta(cur, base);
    return d && base !== null ? ` (${label} ${fmt(base)} m², ${d})` : "";
  };
  L.push(`*Laporan DO Harian · ${longDateId(r.date)}*`, "");
  L.push(`📦 *Total DO hari ini:* ${fmt(r.today.dos)} DO · ${fmt(r.today.lembar)} lbr · *${fmt(r.today.m2)} m²*${dd(r.today.m2, r.yesterday.m2, r.yesterdayLabel)}`);
  L.push(`🧾 *SO masuk:* ${fmt(r.so.dos)} SO · ${fmt(r.so.m2)} m²`);
  const p = r.pabrik.today;
  L.push("", "🏭 *PABRIK*");
  L.push(`• DO hari ini: ${fmt(p.dos)} DO · ${fmt(p.m2)} m²${p.dos ? ` (diantar ${fmt(p.antar.dos)}, diambil ${fmt(p.ambil.dos)})` : ""}`);
  if (r.gate) L.push(`• Keluar gerbang: ${fmt(r.gate.dos)} DO · ${fmt(r.gate.m2)} m²`);
  if (r.queue) L.push(`• Belum keluar: ${fmt(r.queue.total)} DO${r.queue.overdue2 ? ` (${fmt(r.queue.overdue2)} sudah ≥2 hari)` : ""}`);
  if (r.satelit.length) {
    L.push("", "🏬 *GUDANG SATELIT*");
    for (const s of r.satelit) L.push(`• ${s.gudang}: ${fmt(s.today.dos)} DO · ${fmt(s.today.m2)} m²`);
    if (r.queue) L.push("_Belum memakai Kontrol DO, jadi status keluarnya belum tercatat._");
  }
  const lines = r.productLines.filter((x) => x.today.lembar > 0);
  if (lines.length) {
    L.push("", "*Product line hari ini*");
    for (const x of lines) L.push(`• ${x.line}: ${fmt(x.today.lembar)} lbr (${fmt(x.today.m2)} m²)`);
  }
  L.push("");
  const mName = MONTHS_ID[Number(r.date.slice(5, 7)) - 1];
  L.push(`📅 *${mName} s.d. tgl ${Number(r.date.slice(8, 10))}:* ${fmt(r.mtd.m2)} m²${dd(r.mtd.m2, r.mtd.prevM2, "bln lalu")}`);
  L.push(`📈 *YTD ${r.date.slice(0, 4)}:* ${fmt(r.ytd.m2)} m²${dd(r.ytd.m2, r.ytd.lyM2, "thn lalu")}`);
  if (r.byTim.length) {
    L.push("", "*Per tim* (hari ini · bulan ini, m²)");
    for (const t of r.byTim.slice(0, 6)) L.push(`• ${t.tim}: ${fmt(t.today)} · ${fmt(t.mtd)}${delta(t.mtd, t.prevMtd) ? ` ${delta(t.mtd, t.prevMtd)}` : ""}`);
  }
  if (r.topCustomers.length) {
    L.push("", "*Pelanggan terbesar hari ini*");
    r.topCustomers.slice(0, 3).forEach((c, i) => L.push(`${i + 1}. ${c.customer} (${c.sales}) ${fmt(c.m2)} m²`));
  }
  if (r.coverageFrom && !coversFrom(r.coverageFrom, `${r.date.slice(0, 4)}-01-01`)) {
    L.push("", `_Catatan: data DO tersedia sejak ${r.coverageFrom}; YTD belum lengkap._`);
  }
  if (opts.withFile !== false) L.push("", "Ringkasan dan rincian per sales ada di file Excel.");
  return L.join("\n");
}

// ── Excel ────────────────────────────────────────────────────────────────────

const NAVY = "FF1F3A5F";
const LIGHT = "FFE8EEF5";
const SUB = "FFF3F6FA";
const M2 = "#,##0";
const thin = { style: "thin" as const, color: { argb: "FFD0D7E2" } };

function header(row: ExcelJS.Row) {
  row.eachCell((c) => {
    c.font = { bold: true, color: { argb: "FFFFFFFF" } };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
    c.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    c.border = { top: thin, bottom: thin, left: thin, right: thin };
  });
  row.height = 42;
}

function printable(ws: ExcelJS.Worksheet, landscape = true) {
  ws.pageSetup = { orientation: landscape ? "landscape" : "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9,
    margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } };
  ws.pageSetup.printTitlesRow = "4:4";
}

function band(row: ExcelJS.Row, argb: string, bold = true) {
  row.eachCell({ includeEmpty: true }, (c) => {
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
    if (bold) c.font = { bold: true };
  });
}

function title(ws: ExcelJS.Worksheet, text: string, sub: string, span: number) {
  ws.mergeCells(1, 1, 1, span);
  ws.getCell(1, 1).value = text;
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: NAVY } };
  ws.mergeCells(2, 1, 2, span);
  ws.getCell(2, 1).value = sub;
  ws.getCell(2, 1).font = { italic: true, size: 9, color: { argb: "FF667085" } };
}

function table(ws: ExcelJS.Worksheet, startRow: number, cols: { h: string; w: number; fmt?: string }[], rows: (string | number | null)[][]) {
  const hr = ws.getRow(startRow);
  cols.forEach((c, i) => {
    hr.getCell(i + 1).value = c.h;
    const col = ws.getColumn(i + 1);
    col.width = Math.max(col.width ?? 0, c.w);
  });
  header(hr);
  rows.forEach((vals, ri) => {
    const row = ws.getRow(startRow + 1 + ri);
    vals.forEach((v, i) => {
      const cell = row.getCell(i + 1);
      cell.value = v as ExcelJS.CellValue;
      if (cols[i]?.fmt) cell.numFmt = cols[i]!.fmt!;
      cell.border = { bottom: thin };
    });
  });
  return startRow + 1 + rows.length;
}

const pct = (cur: number, base: number | null) => (base && base > 0 ? (cur - base) / base : null);

export async function buildDailyWorkbook(r: DailyReport): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "LeadScout · Kontrol DO";
  wb.created = r.generatedAt;
  const sub = `Sumber: Selaras (XTable) & Kontrol DO · dibuat ${r.generatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC · m² dari baris DO (ukuran panel; lembar standar 2,98 m²)`;
  const mName = MONTHS_ID[Number(r.date.slice(5, 7)) - 1]!;
  const year = r.date.slice(0, 4);

  // 1 · Ringkasan
  const ws = wb.addWorksheet("Ringkasan", { views: [{ showGridLines: false }] });
  title(ws, `Laporan DO Harian · ${longDateId(r.date)}`, sub, 6);
  let at = table(
    ws,
    4,
    [{ h: "Metrik", w: 52 }, { h: "DO", w: 10, fmt: M2 }, { h: "Lembar", w: 12, fmt: M2 }, { h: "m²", w: 14, fmt: M2 }, { h: "Pembanding m²", w: 16, fmt: M2 }, { h: "Δ", w: 10, fmt: "+0%;-0%;0%" }],
    [
      [`DO terbit hari ini (pembanding: ${r.yesterdayLabel})`, r.today.dos, r.today.lembar, r.today.m2, r.yesterday.m2, pct(r.today.m2, r.yesterday.m2)],
      ["   · Diantar (semua lokasi)", r.today.antar.dos, r.today.antar.lembar, r.today.antar.m2, null, null],
      ["   · Diambil pelanggan (semua lokasi)", r.today.ambil.dos, r.today.ambil.lembar, r.today.ambil.m2, null, null],
      ...(r.gate ? [["Pabrik: keluar gerbang hari ini (Kontrol DO)", r.gate.dos, r.gate.lembar, r.gate.m2, null, null] as (string | number | null)[]] : []),
      ...(r.queue ? [["Pabrik: belum keluar (antrian s.d. hari ini)", r.queue.total, null, r.queue.items.reduce((a, i) => a + i.m2, 0), null, null] as (string | number | null)[]] : []),
      ["SO masuk hari ini", r.so.dos, r.so.lembar, r.so.m2, null, null],
      [`${mName} s.d. tgl ${Number(r.date.slice(8, 10))} (pembanding: bulan lalu periode sama)`, r.mtd.dos, r.mtd.lembar, r.mtd.m2, r.mtd.prevM2, pct(r.mtd.m2, r.mtd.prevM2)],
      [`${mName} ${year} vs ${mName} ${Number(year) - 1} periode sama`, null, null, r.mtd.m2, r.mtd.lyM2, pct(r.mtd.m2, r.mtd.lyM2)],
      [`YTD ${year} (pembanding: YTD ${Number(year) - 1})`, r.ytd.dos, r.ytd.lembar, r.ytd.m2, r.ytd.lyM2, pct(r.ytd.m2, r.ytd.lyM2)],
    ],
  );
  at += 1;
  at = table(
    ws,
    at,
    [{ h: "Lokasi", w: 52 }, { h: "DO hari ini", w: 10, fmt: M2 }, { h: "Lembar hari ini", w: 12, fmt: M2 }, { h: "m² hari ini", w: 14, fmt: M2 },
     { h: `m² ${mName}`, w: 16, fmt: M2 }, { h: "Belum tercatat keluar", w: 10, fmt: M2 }],
    [
      ["Pabrik", r.pabrik.today.dos, r.pabrik.today.lembar, r.pabrik.today.m2, r.pabrik.mtd.m2, r.queue?.total ?? null],
      ...r.satelit.map((x) => [`Gudang satelit ${x.gudang}`, x.today.dos, x.today.lembar, x.today.m2, x.mtd.m2, x.untracked] as (string | number | null)[]),
    ],
  );
  const lt = ws.getRow(at);
  lt.values = ["Total", r.today.dos, r.today.lembar, r.today.m2, r.mtd.m2, r.queue ? r.queue.total + r.satelit.reduce((a, x) => a + (x.untracked ?? 0), 0) : null];
  [2, 3, 4, 5, 6].forEach((i) => (lt.getCell(i).numFmt = M2));
  band(lt, LIGHT);
  if (r.satelit.length && r.queue) {
    at += 1;
    ws.getCell(at, 1).value = "Gudang satelit belum memakai Kontrol DO: DO-nya bisa saja sudah keluar, hanya belum tercatat.";
    ws.getCell(at, 1).font = { italic: true };
  }
  at += 2;
  at = table(
    ws,
    at,
    [{ h: "Tim", w: 52 }, { h: "Hari ini m²", w: 10, fmt: M2 }, { h: "Bulan ini m²", w: 12, fmt: M2 }, { h: "Bln lalu (periode sama)", w: 14, fmt: M2 }, { h: "YTD m²", w: 16, fmt: M2 }, { h: "Δ bulan", w: 10, fmt: "+0%;-0%;0%" }],
    r.byTim.map((t) => [t.tim, t.today, t.mtd, t.prevMtd, t.ytd, pct(t.mtd, t.prevMtd)]),
  );
  const tot = ws.getRow(at);
  tot.values = ["Total", r.today.m2, r.mtd.m2, r.mtd.prevM2, r.ytd.m2, pct(r.mtd.m2, r.mtd.prevM2)];
  [2, 3, 4, 5].forEach((i) => (tot.getCell(i).numFmt = M2));
  tot.getCell(6).numFmt = "+0%;-0%;0%";
  band(tot, LIGHT);
  if (r.productLines.length) {
    at += 2;
    at = table(
      ws,
      at,
      [{ h: "Product line", w: 52 }, { h: "DO hari ini", w: 10, fmt: M2 }, { h: "Lembar hari ini", w: 12, fmt: M2 }, { h: "m² hari ini", w: 14, fmt: M2 },
       { h: `Lembar ${mName}`, w: 16, fmt: M2 }, { h: `m² ${mName}`, w: 10, fmt: M2 }],
      r.productLines.map((x) => [x.line, x.today.dos, x.today.lembar, x.today.m2, x.mtd.lembar, x.mtd.m2]),
    );
    const pt = ws.getRow(at);
    const sum = (f: (x: ProductLine) => number) => r2(r.productLines.reduce((a, x) => a + f(x), 0));
    pt.values = ["Total", null, sum((x) => x.today.lembar), sum((x) => x.today.m2), sum((x) => x.mtd.lembar), sum((x) => x.mtd.m2)];
    [3, 4, 5, 6].forEach((i) => (pt.getCell(i).numFmt = M2));
    band(pt, LIGHT);
  }
  if (r.coverageFrom && !coversFrom(r.coverageFrom, `${year}-01-01`)) {
    ws.getCell(at + 2, 1).value = `Catatan: data DO tersedia sejak ${r.coverageFrom}; YTD dan pembanding tahun lalu belum lengkap sampai riwayat diisi.`;
    ws.getCell(at + 2, 1).font = { italic: true, color: { argb: "FFB42318" } };
  }

  // 2 · Per Sales
  const ps = wb.addWorksheet("Per Sales", { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
  title(ps, `Per sales · ${longDateId(r.date)}`, sub, 9);
  const psRows: (string | number | null)[][] = [];
  const psBands: { idx: number; kind: "tim" }[] = [];
  for (const t of r.byTim) {
    for (const s of r.bySales.filter((x) => x.tim === t.tim)) {
      psRows.push([s.tim, s.sales, s.today, s.yesterday, s.mtd, s.prevMtd, pct(s.mtd, s.prevMtd), s.ytd, s.dosMtd]);
    }
    const ss = r.bySales.filter((x) => x.tim === t.tim);
    psBands.push({ idx: psRows.length, kind: "tim" });
    psRows.push([`Subtotal ${t.tim}`, "", t.today, ss.reduce((a, x) => a + x.yesterday, 0), t.mtd, t.prevMtd, pct(t.mtd, t.prevMtd), t.ytd, ss.reduce((a, x) => a + x.dosMtd, 0)]);
  }
  psRows.push(["Total", "", r.today.m2, r.yesterday.m2, r.mtd.m2, r.mtd.prevM2, pct(r.mtd.m2, r.mtd.prevM2), r.ytd.m2, r.mtd.dos]);
  table(
    ps,
    4,
    [
      { h: "Tim", w: 22 }, { h: "Sales", w: 24 }, { h: "Hari ini m²", w: 12, fmt: M2 }, { h: `${r.yesterdayLabel[0]!.toUpperCase()}${r.yesterdayLabel.slice(1)} m²`, w: 12, fmt: M2 },
      { h: `${mName} s.d. hari ini m²`, w: 14, fmt: M2 }, { h: "Bln lalu periode sama m²", w: 14, fmt: M2 }, { h: "Δ", w: 9, fmt: "+0%;-0%;0%" },
      { h: `YTD ${year} m²`, w: 14, fmt: M2 }, { h: "DO bulan ini", w: 10, fmt: M2 },
    ],
    psRows,
  );
  for (const b of psBands) band(ps.getRow(5 + b.idx), SUB);
  band(ps.getRow(5 + psRows.length - 1), LIGHT);
  ps.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: 9 } };

  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const dailyReportFile = (date: string) => `Laporan DO Harian ${date}.xlsx`;
