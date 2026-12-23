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
 * Output: one .xlsx (Ringkasan, Per Sales, DO Hari Ini, Antrian DO, Rekap {tahun})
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
}

export interface MatrixRow {
  tim: string;
  sales: string;
  customer: string;
  months: number[]; // 12, m²
  weeks: number[]; // 5, m², the report's month
  total: number;
}

export interface DailyReport {
  date: string;
  generatedAt: Date;
  /** Earliest Tanggal DO the report can see (mirror or history). */
  coverageFrom: string | null;
  today: Qty & { antar: Qty; ambil: Qty };
  yesterday: Qty;
  /** "kemarin", or the weekday name when the previous working day was not yesterday. */
  yesterdayLabel: string;
  /** Kontrol DO gate exits on the day; null when Kontrol DO is not installed. */
  gate: Qty | null;
  so: Qty;
  mtd: Qty & { prevM2: number; lyM2: number | null };
  ytd: Qty & { lyM2: number | null };
  queue: { total: number; overdue2: number; items: QueueItem[] } | null;
  bySales: SalesRow[];
  byTim: { tim: string; today: number; mtd: number; prevMtd: number; ytd: number }[];
  topCustomers: { customer: string; sales: string; m2: number }[];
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

/** Week of the month as the old recap counts it: days 1–7, 8–14, 15–21, 22–28, 29–31. */
export const weekOfMonth = (day: number) => Math.min(4, Math.floor((day - 1) / 7));

// ── Gather ───────────────────────────────────────────────────────────────────

const has = async (db: AnySql, table: string): Promise<boolean> => {
  const [r] = await db.unsafe(`select to_regclass($1) is not null as yes`, [table]);
  return Boolean(r?.yes);
};

/** A standard ACP sheet, 1220 × 2440 mm, in m². */
const SHEET = 2.9768;

/** Sheets and m² per DO from its lines (see the header comment). */
const DO_LINES_SQL = `
  select l.sj_id, sum(l.qty_delivered) as lembar, count(*) as n,
         sum(l.qty_delivered * case when coalesce(sl.p, 0) > 0 and coalesce(sl.l, 0) > 0 then sl.p * sl.l / 1e6
                                    when coalesce(sl.th_panel, 0) > 0 then ${SHEET} else 0 end) as m2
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

  const [cov] = (await db.unsafe(
    `select to_char(min(sj_date), 'YYYY-MM-DD') as d from (
       select min(sj_date) as sj_date from erp_do_header where deleted_at is null
       ${withHist ? "union all select min(sj_date) from kd_do_hist" : ""}) t`,
  )) as { d: string | null }[];

  // The previous working day: Monday compares with Saturday, not an empty Sunday.
  const yday = addDaysIso(date, new Date(`${date}T00:00:00Z`).getUTCDay() === 1 ? -2 : -1);
  const monthFrom = `${date.slice(0, 7)}-01`;
  const prev = sameDayPrevMonth(date);
  const lyTo = minusYear(date);
  const lyMonthFrom = `${lyTo.slice(0, 7)}-01`;
  const yearFrom = `${year}-01-01`;
  const lyYearFrom = `${year - 1}-01-01`;
  const coverageFrom = cov?.d ?? null;
  const covers = (iso: string) => coverageFrom !== null && coverageFrom <= iso;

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
  if (withKd) {
    const { queue: kdQueue, holdLabel } = await import("./plan.js");
    const q = (await kdQueue(db, date)) as any[];
    const m2ByDo = new Map(rows.map((x) => [x.id, x.m2]));
    const waiting = q.filter(
      (r) => ["unplanned", "planned", "delayed", "resend"].includes(r.status) && !(r.plan_date && r.plan_date > date) && (!r.sj_date || r.sj_date <= date),
    );
    const items: QueueItem[] = waiting
      .map((r) => ({
        no_sj: r.no_do,
        sj_date: r.sj_date,
        age_days: Math.max(0, Number(r.age_days ?? 0)),
        customer: r.customer ?? "",
        sales: r.sales ?? "",
        status: STATUS_ID[r.status] ?? r.status,
        driver: r.mode === "diambil" ? "Diambil" : r.mode === "ekspedisi" ? `Ekspedisi ${r.ekspedisi_name ?? ""}`.trim() : r.driver_name ?? "",
        m2: Number(r.m2) > 0 ? Number(r.m2) : m2ByDo.get(r.do_ref) ?? 0,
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

  const todayQ = sumQ(todayRows);
  return {
    date,
    generatedAt: now,
    coverageFrom,
    today: { ...todayQ, antar: sumQ(todayRows.filter((r) => !isAmbil(r.cara_kirim))), ambil: sumQ(todayRows.filter((r) => isAmbil(r.cara_kirim))) },
    yesterday: sumQ(rows.filter((r) => r.sj_date === yday)),
    yesterdayLabel: yday === addDaysIso(date, -1) ? "kemarin" : DAYS_ID[new Date(`${yday}T00:00:00Z`).getUTCDay()]!,
    gate,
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
  L.push(`📦 *DO hari ini:* ${fmt(r.today.dos)} DO · ${fmt(r.today.lembar)} lbr · *${fmt(r.today.m2)} m²*${dd(r.today.m2, r.yesterday.m2, r.yesterdayLabel)}`);
  if (r.today.dos) L.push(`    Diantar ${fmt(r.today.antar.dos)} DO · Diambil ${fmt(r.today.ambil.dos)} DO`);
  if (r.gate) L.push(`🚚 *Keluar gerbang:* ${fmt(r.gate.dos)} DO · ${fmt(r.gate.m2)} m²`);
  if (r.queue) L.push(`⏳ *Belum keluar:* ${fmt(r.queue.total)} DO${r.queue.overdue2 ? ` (${fmt(r.queue.overdue2)} tertahan ≥2 hari)` : ""}`);
  L.push(`🧾 *SO masuk:* ${fmt(r.so.dos)} SO · ${fmt(r.so.m2)} m²`);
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
  if (r.coverageFrom && r.coverageFrom > `${r.date.slice(0, 4)}-01-01`) {
    L.push("", `_Catatan: data DO tersedia sejak ${r.coverageFrom}; YTD belum lengkap._`);
  }
  if (opts.withFile !== false) L.push("", "Rincian per sales, per DO dan rekap tahunan ada di file Excel.");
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
  const sub = `Sumber: Selaras (XTable) & Kontrol DO · dibuat ${r.generatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC · m² = total m² DO di Selaras`;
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
      ["   · Diantar", r.today.antar.dos, r.today.antar.lembar, r.today.antar.m2, null, null],
      ["   · Diambil pelanggan", r.today.ambil.dos, r.today.ambil.lembar, r.today.ambil.m2, null, null],
      ...(r.gate ? [["Keluar gerbang hari ini (Kontrol DO)", r.gate.dos, r.gate.lembar, r.gate.m2, null, null] as (string | number | null)[]] : []),
      ...(r.queue ? [["Belum keluar (antrian s.d. hari ini)", r.queue.total, null, r.queue.items.reduce((a, i) => a + i.m2, 0), null, null] as (string | number | null)[]] : []),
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
    [{ h: "Tim", w: 52 }, { h: "Hari ini m²", w: 10, fmt: M2 }, { h: "Bulan ini m²", w: 12, fmt: M2 }, { h: "Bln lalu (periode sama)", w: 14, fmt: M2 }, { h: "YTD m²", w: 16, fmt: M2 }, { h: "Δ bulan", w: 10, fmt: "+0%;-0%;0%" }],
    r.byTim.map((t) => [t.tim, t.today, t.mtd, t.prevMtd, t.ytd, pct(t.mtd, t.prevMtd)]),
  );
  const tot = ws.getRow(at);
  tot.values = ["Total", r.today.m2, r.mtd.m2, r.mtd.prevM2, r.ytd.m2, pct(r.mtd.m2, r.mtd.prevM2)];
  [2, 3, 4, 5].forEach((i) => (tot.getCell(i).numFmt = M2));
  tot.getCell(6).numFmt = "+0%;-0%;0%";
  band(tot, LIGHT);
  if (r.coverageFrom && r.coverageFrom > `${year}-01-01`) {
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

  // 3 · DO Hari Ini
  const dw = wb.addWorksheet("DO Hari Ini", { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
  title(dw, `DO bertanggal ${longDateId(r.date)} · ${r.today.dos} DO`, sub, 10);
  const dEnd = table(
    dw,
    4,
    [
      { h: "No", w: 5 }, { h: "Nomor DO", w: 20 }, { h: "No SO", w: 18 }, { h: "Customer", w: 34 }, { h: "Sales", w: 18 },
      { h: "Tim", w: 14 }, { h: "Cara kirim", w: 11 }, { h: "Lembar", w: 9, fmt: M2 }, { h: "m²", w: 10, fmt: "#,##0.00" }, { h: "Status gerbang", w: 24 },
    ],
    r.dos.map((d, i) => [i + 1, d.no_sj, d.so_no ?? "", d.customer, d.sales, d.tim, d.cara_kirim, d.lembar, d.m2, d.gate]),
  );
  const dt = dw.getRow(dEnd);
  dt.values = ["", "Total", "", "", "", "", "", r.today.lembar, r.today.m2, ""];
  dt.getCell(8).numFmt = M2;
  dt.getCell(9).numFmt = "#,##0.00";
  band(dt, LIGHT);
  dw.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: 10 } };

  // 4 · Antrian DO
  if (r.queue) {
    const qw = wb.addWorksheet("Antrian DO", { views: [{ state: "frozen", ySplit: 4, showGridLines: false }] });
    title(qw, `Belum keluar gerbang s.d. ${longDateId(r.date)} · ${r.queue.total} DO (terlama di atas)`, sub, 9);
    const qEnd = table(
      qw,
      4,
      [
        { h: "Nomor DO", w: 20 }, { h: "Tanggal DO", w: 12 }, { h: "Umur (hari)", w: 10 }, { h: "Customer", w: 34 }, { h: "Sales", w: 18 },
        { h: "Status", w: 18 }, { h: "Supir / cara", w: 18 }, { h: "m²", w: 10, fmt: "#,##0.00" }, { h: "Catatan", w: 30 },
      ],
      r.queue.items.map((q) => [q.no_sj, q.sj_date ?? "", q.age_days, q.customer, q.sales, q.status, q.driver, q.m2, q.note]),
    );
    for (let i = 5; i < qEnd; i++) {
      const age = Number(qw.getRow(i).getCell(3).value ?? 0);
      if (age >= 2) qw.getRow(i).getCell(3).font = { bold: true, color: { argb: "FFB42318" } };
    }
  }

  // 5 · Rekap tahun: tim → sales → customer × bulan, and the report month by week
  const mw = wb.addWorksheet(`Rekap ${year}`, { views: [{ state: "frozen", xSplit: 3, ySplit: 4, showGridLines: false }] });
  const monthCount = Number(r.date.slice(5, 7));
  const cols = [
    { h: "Tim", w: 16 }, { h: "Sales", w: 20 }, { h: "Customer", w: 34 },
    ...MON3.slice(0, monthCount).map((m) => ({ h: `${m} m²`, w: 10, fmt: M2 })),
    ...[1, 2, 3, 4, 5].map((w) => ({ h: `${MON3[monthCount - 1]} W${w}`, w: 9, fmt: M2 })),
    { h: `Total ${year} m²`, w: 12, fmt: M2 },
  ];
  title(mw, `Rekap DO ${year} per sales & customer (m²) · s.d. ${longDateId(r.date)}`, `${sub} · W1 = tgl 1–7, W2 = 8–14, W3 = 15–21, W4 = 22–28, W5 = 29–31`, cols.length);
  const mrows: (string | number | null)[][] = [];
  const bands: { idx: number; argb: string }[] = [];
  const line = (a: string, b: string, c: string, months: number[], weeks: number[], total: number) =>
    [a, b, c, ...months.slice(0, monthCount).map((v) => (v ? v : null)), ...weeks.map((v) => (v ? v : null)), total];
  const add = (xs: MatrixRow[]) => ({
    months: Array.from({ length: 12 }, (_, i) => r2(xs.reduce((s, x) => s + (x.months[i] ?? 0), 0))),
    weeks: Array.from({ length: 5 }, (_, i) => r2(xs.reduce((s, x) => s + (x.weeks[i] ?? 0), 0))),
    total: r2(xs.reduce((s, x) => s + x.total, 0)),
  });
  const timNames = [...new Set(r.matrix.map((m) => m.tim))];
  for (const tim of timNames) {
    const inTim = r.matrix.filter((m) => m.tim === tim);
    for (const sName of [...new Set(inTim.map((m) => m.sales))]) {
      const xs = inTim.filter((m) => m.sales === sName);
      for (const m of xs) mrows.push(line(m.tim, m.sales, m.customer, m.months, m.weeks, m.total));
      const t = add(xs);
      bands.push({ idx: mrows.length, argb: SUB });
      mrows.push(line(tim, `Subtotal ${sName}`, `${xs.length} customer`, t.months, t.weeks, t.total));
    }
    const t = add(inTim);
    bands.push({ idx: mrows.length, argb: LIGHT });
    mrows.push(line(`Subtotal tim ${tim}`, "", "", t.months, t.weeks, t.total));
  }
  const g = add(r.matrix);
  bands.push({ idx: mrows.length, argb: "FFD6E0EC" });
  mrows.push(line("TOTAL", "", "", g.months, g.weeks, g.total));
  table(mw, 4, cols, mrows);
  for (const b of bands) band(mw.getRow(5 + b.idx), b.argb);
  mw.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: cols.length } };

  wb.worksheets.forEach((w) => printable(w, w.name !== "Ringkasan"));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const dailyReportFile = (date: string) => `Laporan DO Harian ${date}.xlsx`;
