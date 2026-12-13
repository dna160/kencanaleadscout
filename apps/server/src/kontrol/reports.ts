/**
 * Kontrol DO — metrics (PRD §23.8a) and exports (§23.8).
 *
 * The metrics need both sides: Selaras (DO creation, finance approval, the SO)
 * and the factory flow (plan, gate, SPB). Exports replace Kontrol DO's Excel,
 * Rekap DO Bulanan and Rekap Ekspedisi — the last without costs (D18): trips,
 * DOs, sheets and m² per driver or vendor, which the Finance module will match
 * hired-truck invoices against.
 */
import * as XLSX from "xlsx";
import type { Sql } from "../db/client.js";
import { addDaysIso } from "../notify/messages.js";
import { HOLD_REASONS, holdLabel, queue, type HoldCode } from "./plan.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

const SENT = ["sent", "queued", "stubbed"];
const r1 = (n: unknown) => (n == null ? null : Math.round(Number(n) * 10) / 10);

export interface Metrics {
  from: string;
  to: string;
  onTime: { out: number; onFirstDate: number; share: number | null };
  leadTime: { createdToPlannedDays: number | null; plannedToOutDays: number | null; n: number };
  queueAge: { bucket: string; n: number }[];
  resend: { n: number; out: number; share: number | null; byReason: { k: string; n: number }[]; byDriver: { k: string; n: number }[]; byCustomer: { k: string; n: number }[] };
  driverChanges: { n: number; perDay: { day: string; n: number }[]; byReason: { k: string; n: number }[] };
  soToDoor: { days: number | null; medianDays: number | null; n: number };
  spbCycle: { outToSentDays: number | null; sentToReceivedDays: number | null; outToReceivedDays: number | null; n: number };
  trips: { k: string; vendor: string | null; kind: string | null; trips: number; dos: number; sheets: number; m2: number }[];
  notices: { deliveries: number; mv3: number; mv5: number; mv3LeadHours: number | null };
  /** §23.14 C1: DOs held and days held, per category per month and per customer. */
  holds: {
    byCategory: { month: string; code: HoldCode; label: string; dos: number; days: number; avgDays: number | null }[];
    byCustomer: { customer: string; code: HoldCode; label: string; dos: number; days: number }[];
  };
}

/** First planned date of each plan: the earliest "rencana" log row ("YYYY-MM-DD · mode"). */
const FIRST_PLAN = `(select substr(g.to_v, 1, 10) from kd_plan_log g where g.plan_id = p.id and g.field = 'rencana' order by g.at, g.id limit 1)`;
const FIRST_PLAN_AT = `(select g.at from kd_plan_log g where g.plan_id = p.id and g.field = 'rencana' order by g.at, g.id limit 1)`;

export async function metrics(db: AnySql, from: string, to: string, today: string): Promise<Metrics> {
  const toEx = addDaysIso(to, 1);
  const [ot] = (await db.unsafe(
    `select count(*)::int as out, count(*) filter (where ${FIRST_PLAN} = to_char((p.out_at at time zone 'Asia/Jakarta')::date, 'YYYY-MM-DD'))::int as on_first
       from kd_plan p
      where p.status = 'out' and (p.out_at at time zone 'Asia/Jakarta')::date >= $1::date and (p.out_at at time zone 'Asia/Jakarta')::date < $2::date`,
    [from, toEx],
  )) as { out: number; on_first: number }[];

  const [lt] = (await db.unsafe(
    `select avg(extract(epoch from (${FIRST_PLAN_AT} - coalesce(d.do_created_at, d.erp_created_at))) / 86400) as c2p,
            avg(extract(epoch from (p.out_at - ${FIRST_PLAN_AT})) / 86400) as p2o, count(*)::int as n
       from kd_plan p left join erp_do_header d on p.source = 'selaras' and d.id = p.do_ref
      where p.status = 'out' and (p.out_at at time zone 'Asia/Jakarta')::date >= $1::date and (p.out_at at time zone 'Asia/Jakarta')::date < $2::date`,
    [from, toEx],
  )) as { c2p: number | null; p2o: number | null; n: number }[];

  const q = await queue(db, today);
  const waiting = q.filter((r) => ["unplanned", "planned", "delayed", "resend"].includes(r.status) && !(r.status === "planned" && r.plan_date && r.plan_date > today));
  const buckets: [string, (d: number) => boolean][] = [
    ["Hari ini / belum jatuh tempo", (d) => d <= 0],
    ["1 hari", (d) => d === 1],
    ["2–3 hari", (d) => d >= 2 && d <= 3],
    ["4–7 hari", (d) => d >= 4 && d <= 7],
    ["> 7 hari", (d) => d > 7],
  ];
  const queueAge = buckets.map(([bucket, f]) => ({ bucket, n: waiting.filter((r) => f(r.age_days ?? 0)).length }));

  const resendRows = await db<{ reason: string | null; driver: string | null; customer: string | null }[]>`
    select g.reason, p.driver_name as driver, coalesce(m.customer, h.customer_name_text) as customer
      from kd_plan_log g join kd_plan p on p.id = g.plan_id
      left join kd_manual_do m on p.source = 'manual' and m.id::text = substr(p.do_ref, 3)
      left join lateral (select customer_name_text from erp_so_header where po_no = p.so_no order by erp_updated_at desc nulls last limit 1) h on true
     where g.field = 'status' and g.to_v = 'perlu dikirim ulang'
       and (g.at at time zone 'Asia/Jakarta')::date >= ${from}::date and (g.at at time zone 'Asia/Jakarta')::date < ${toEx}::date`;
  const [outN] = await db<{ n: number }[]>`
    select count(*)::int as n from notify_departures
     where undone_at is null and (departed_at at time zone 'Asia/Jakarta')::date >= ${from}::date
       and (departed_at at time zone 'Asia/Jakarta')::date < ${toEx}::date`;
  const tally = (xs: (string | null)[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x?.trim() || "(tanpa keterangan)", (m.get(x?.trim() || "(tanpa keterangan)") ?? 0) + 1);
    return [...m.entries()].map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n);
  };

  const changes = await db<{ day: string; reason: string | null }[]>`
    select to_char((g.at at time zone 'Asia/Jakarta')::date, 'YYYY-MM-DD') as day, g.reason
      from kd_plan_log g
     where g.field in ('driver', 'plat') and g.from_v is not null
       and (g.at at time zone 'Asia/Jakarta')::date >= ${from}::date and (g.at at time zone 'Asia/Jakarta')::date < ${toEx}::date`;
  const perDay = new Map<string, number>();
  for (const c of changes) perDay.set(c.day, (perDay.get(c.day) ?? 0) + 1);

  // Finance approval (so.confirmed; WIB digits stored as UTC) → the first gate exit of the SO's DO.
  const [sd] = await db<{ avg: number | null; med: number | null; n: number }[]>`
    with x as (
      select extract(epoch from (dep.departed_at - (e.occurred_at - interval '7 hours'))) / 86400 as days
        from notify_departures dep
        join lateral (select occurred_at from order_events where event_type = 'so.confirmed' and so_no = dep.so_no order by id limit 1) e on true
       where dep.undone_at is null and dep.so_no is not null
         and (dep.departed_at at time zone 'Asia/Jakarta')::date >= ${from}::date
         and (dep.departed_at at time zone 'Asia/Jakarta')::date < ${toEx}::date)
    select avg(days) as avg, percentile_cont(0.5) within group (order by days) as med, count(*)::int as n from x where days >= 0`;

  const [spb] = await db<{ o2s: number | null; s2r: number | null; o2r: number | null; n: number }[]>`
    select avg(extract(epoch from (sent_from_factory_at - expected_since)) / 86400) as o2s,
           avg(extract(epoch from (received_at - sent_from_factory_at)) / 86400) as s2r,
           avg(extract(epoch from (received_at - expected_since)) / 86400) as o2r, count(*)::int as n
      from kd_spb
     where (expected_since at time zone 'Asia/Jakarta')::date >= ${from}::date and (expected_since at time zone 'Asia/Jakarta')::date < ${toEx}::date`;

  const trips = await tripsByDriver(db, from, to);

  const [nt] = await db<{ deliveries: number; mv3: number; mv5: number; lead: number | null }[]>`
    with dep as (
      select x.do_id, x.departed_at from notify_departures x
       where x.undone_at is null and x.so_no is not null and coalesce(x.mode, 'antar') <> 'diambil' and x.do_id not like 'm:%'
         and (x.departed_at at time zone 'Asia/Jakarta')::date >= ${from}::date
         and (x.departed_at at time zone 'Asia/Jakarta')::date < ${toEx}::date)
    select count(*)::int as deliveries,
           count(*) filter (where s3.sent_at is not null)::int as mv3,
           count(*) filter (where exists (select 1 from notify_ledger l where l.subject_ref = dep.do_id and l.recipient_role = 'customer'
                                            and l.milestone = 'delivery_departed' and l.status = any(${SENT})))::int as mv5,
           avg(extract(epoch from (dep.departed_at - s3.sent_at)) / 3600) as lead
      from dep
      left join lateral (select min(l.sent_at) as sent_at from notify_ledger l where l.subject_ref = dep.do_id and l.recipient_role = 'customer'
                           and l.milestone in ('delivery_scheduled', 'delivery_changed') and l.status = any(${SENT})) s3 on true`;

  // §23.14 C1: a DO counts from its first hold in the range; days held run to the gate exit (or today).
  const held = await db<{ month: string; code: HoldCode; customer: string | null; days: number }[]>`
    with h as (
      select g.plan_id, min(g.at) as first_at,
             (array_agg(g.hold_reason order by g.at desc, g.id desc))[1] as code
        from kd_plan_log g
       where g.hold_reason is not null
         and (g.at at time zone 'Asia/Jakarta')::date >= ${from}::date and (g.at at time zone 'Asia/Jakarta')::date < ${toEx}::date
       group by g.plan_id)
    select to_char((h.first_at at time zone 'Asia/Jakarta')::date, 'YYYY-MM') as month, coalesce(p.hold_reason, h.code) as code,
           coalesce(m.customer, so.customer_name_text) as customer,
           greatest(0, coalesce((p.out_at at time zone 'Asia/Jakarta')::date, ${today}::date) - (h.first_at at time zone 'Asia/Jakarta')::date)::int as days
      from h join kd_plan p on p.id = h.plan_id
      left join kd_manual_do m on p.source = 'manual' and m.id::text = substr(p.do_ref, 3)
      left join lateral (select customer_name_text from erp_so_header where po_no = p.so_no order by erp_updated_at desc nulls last limit 1) so on true`;
  const byCat = new Map<string, Metrics["holds"]["byCategory"][number]>();
  const byCust = new Map<string, Metrics["holds"]["byCustomer"][number]>();
  for (const h of held as { month: string; code: HoldCode; customer: string | null; days: number }[]) {
    const label: string = HOLD_REASONS[h.code as HoldCode] ?? h.code;
    const c = byCat.get(`${h.month}|${h.code}`) ?? { month: h.month, code: h.code, label, dos: 0, days: 0, avgDays: null };
    c.dos += 1;
    c.days += h.days;
    c.avgDays = r1(c.days / c.dos);
    byCat.set(`${h.month}|${h.code}`, c);
    const customer = h.customer?.trim() || "(tanpa pelanggan)";
    const u = byCust.get(`${customer}|${h.code}`) ?? { customer, code: h.code, label, dos: 0, days: 0 };
    u.dos += 1;
    u.days += h.days;
    byCust.set(`${customer}|${h.code}`, u);
  }

  return {
    from,
    to,
    onTime: { out: ot?.out ?? 0, onFirstDate: ot?.on_first ?? 0, share: ot?.out ? Math.round((ot.on_first / ot.out) * 100) : null },
    leadTime: { createdToPlannedDays: r1(lt?.c2p), plannedToOutDays: r1(lt?.p2o), n: lt?.n ?? 0 },
    queueAge,
    resend: {
      n: resendRows.length,
      out: outN?.n ?? 0,
      share: outN?.n ? Math.round((resendRows.length / outN.n) * 1000) / 10 : null,
      byReason: tally(resendRows.map((r: { reason: string | null }) => r.reason)),
      byDriver: tally(resendRows.map((r: { driver: string | null }) => r.driver)),
      byCustomer: tally(resendRows.map((r: { customer: string | null }) => r.customer)),
    },
    driverChanges: {
      n: changes.length,
      perDay: [...perDay.entries()].sort().map(([day, n]) => ({ day, n })),
      byReason: tally(changes.map((c: { reason: string | null }) => c.reason)),
    },
    soToDoor: { days: r1(sd?.avg), medianDays: r1(sd?.med), n: sd?.n ?? 0 },
    spbCycle: { outToSentDays: r1(spb?.o2s), sentToReceivedDays: r1(spb?.s2r), outToReceivedDays: r1(spb?.o2r), n: spb?.n ?? 0 },
    trips,
    notices: { deliveries: nt?.deliveries ?? 0, mv3: nt?.mv3 ?? 0, mv5: nt?.mv5 ?? 0, mv3LeadHours: r1(nt?.lead) },
    holds: {
      byCategory: [...byCat.values()].sort((a, b) => a.month.localeCompare(b.month) || b.dos - a.dos),
      byCustomer: [...byCust.values()].sort((a, b) => b.days - a.days || b.dos - a.dos),
    },
  };
}

/** Trips per driver / ekspedisi / pickup, with the driver's vendor (the Finance module's grouping, D18). */
export async function tripsByDriver(db: AnySql, from: string, to: string): Promise<Metrics["trips"]> {
  return db<Metrics["trips"]>`
    select case when t.mode = 'diambil' then 'Diambil pelanggan'
                when t.mode = 'ekspedisi' then 'Ekspedisi ' || coalesce(t.ekspedisi, '')
                else coalesce(t.driver, 'Tanpa nama') end as k,
           max(d.vendor) as vendor, max(d.kind) as kind,
           count(*)::int as trips, sum(t.n_do)::int as dos, sum(t.sheets)::float8 as sheets, round(sum(t.m2), 1)::float8 as m2
      from kd_trips t left join kd_drivers d on d.id = t.driver_id
     where t.undone_at is null and t.out_date between ${from}::date and ${to}::date
     group by 1 order by trips desc, k`;
}

// ── Exports (.xlsx) ──────────────────────────────────────────────────────────

export type ExportKind = "do" | "bulanan" | "trip";

const STATUS_ID: Record<string, string> = {
  unplanned: "Belum direncanakan", planned: "Belum keluar", out: "Terkirim", delayed: "Ditunda",
  cancelled: "Dibatalkan", resend: "Perlu dikirim ulang",
};

function book(sheets: { name: string; rows: Record<string, unknown>[] }[]): Buffer {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = XLSX.utils.json_to_sheet(s.rows.length ? s.rows : [{ "": "Tidak ada data" }]);
    XLSX.utils.book_append_sheet(wb, ws, s.name.slice(0, 31));
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/**
 * do: every DO with its plan and status for a range of plan / exit dates.
 * bulanan: Rekap DO Bulanan — every DO let out in the month, plus a per-day summary.
 * trip: Rekap Ekspedisi without costs — every truck exit Mon–Sat (or any range),
 *       and per driver / vendor: trips, DOs, sheets, m², destinations.
 */
export async function exportXlsx(db: AnySql, kind: ExportKind, from: string, to: string): Promise<{ file: string; buf: Buffer }> {
  const toEx = addDaysIso(to, 1);
  if (kind === "trip") {
    const trips = await db<Record<string, unknown>[]>`
      select to_char(t.out_date, 'YYYY-MM-DD') as "Tanggal", to_char(t.out_at at time zone 'Asia/Jakarta', 'HH24:MI') as "Jam",
             case t.mode when 'diambil' then 'Diambil' when 'ekspedisi' then 'Ekspedisi' else 'Antar' end as "Cara",
             coalesce(t.driver, t.ekspedisi, '') as "Supir / ekspedisi", coalesce(d.vendor, '') as "Vendor",
             case d.kind when 'hired' then 'Sewa' when 'app' then 'Aplikasi' when 'inhouse' then 'In house' else '' end as "Jenis",
             coalesce(t.plate, '') as "No. polisi", t.trip as "Rit", t.n_do as "Jumlah DO", t.sheets::float8 as "Lembar",
             round(t.m2, 2)::float8 as "m²", coalesce(t.guard_name, '') as "Satpam",
             (select string_agg(x.no_sj, ', ' order by x.id) from notify_departures x where x.trip_id = t.id and x.undone_at is null) as "DO",
             (select string_agg(distinct coalesce(h.alamat_kirim, m.address, ''), ' | ')
                from notify_departures x
                left join erp_so_header h on h.po_no = x.so_no and x.do_id not like 'm:%'
                left join kd_manual_do m on x.do_id like 'm:%' and m.id::text = substr(x.do_id, 3)
               where x.trip_id = t.id and x.undone_at is null) as "Tujuan"
        from kd_trips t left join kd_drivers d on d.id = t.driver_id
       where t.undone_at is null and t.out_date between ${from}::date and ${to}::date
       order by t.out_at`;
    const per = (await tripsByDriver(db, from, to)).map((t) => ({
      "Supir / ekspedisi": t.k, Vendor: t.vendor ?? "", Jenis: t.kind === "hired" ? "Sewa" : t.kind === "app" ? "Aplikasi" : t.kind === "inhouse" ? "In house" : "",
      Rit: t.trips, DO: t.dos, Lembar: t.sheets, "m²": t.m2,
    }));
    return { file: `rekap-trip-${from}_${to}.xlsx`, buf: book([{ name: "Per supir-vendor", rows: per }, { name: "Semua trip", rows: trips }]) };
  }
  const rows = await db<Record<string, unknown>[]>`
    select p.no_do as "Nomor DO", coalesce(p.so_no, '') as "No Sales Order",
           coalesce(to_char(d.sj_date, 'YYYY-MM-DD'), to_char(m.created_at at time zone 'Asia/Jakarta', 'YYYY-MM-DD'), '') as "Tanggal DO",
           coalesce(h.sales_name_text, '') as "Sales", coalesce(m.customer, h.customer_name_text, '') as "Customer",
           coalesce(m.address, h.alamat_kirim, '') as "Alamat",
           case p.mode when 'diambil' then 'Diambil' when 'ekspedisi' then 'Ekspedisi ' || coalesce(p.ekspedisi_name, '') else coalesce(p.driver_name, '') end as "Nama Supir",
           coalesce(p.vehicle_plate, '') as "No. polisi", p.trip as "Rit",
           coalesce(to_char(p.plan_date, 'YYYY-MM-DD'), '') as "Tanggal rencana", p.status as "Status",
           coalesce(to_char(p.out_at at time zone 'Asia/Jakarta', 'YYYY-MM-DD HH24:MI'), '') as "Keluar gerbang",
           coalesce(p.out_by, '') as "Security", case when p.priority then 'Ya' else '' end as "Prioritas Manager",
           coalesce(p.hold_reason || '|' || coalesce(p.hold_note, ''), '') as "Alasan tertunda",
           case when p.source = 'manual' then 'Manual' else 'Selaras' end as "Sumber",
           coalesce(m.sheets, ln.sheets, 0)::float8 as "Qty Lembar", coalesce(m.m2, ln.m2, 0)::float8 as "Qty M2",
           coalesce(p.note, '') as "Keterangan"
      from kd_plan p
      left join erp_do_header d on p.source = 'selaras' and d.id = p.do_ref
      left join kd_manual_do m on p.source = 'manual' and m.id::text = substr(p.do_ref, 3)
      left join lateral (select customer_name_text, alamat_kirim, sales_name_text from erp_so_header where po_no = p.so_no
                          order by erp_updated_at desc nulls last limit 1) h on p.source = 'selaras'
      left join lateral (select sum(l.qty_delivered) as sheets,
                                round(sum(l.qty_delivered * case when coalesce(sl.th_panel, 0) > 0 then 2.98 else 0 end)::numeric, 2) as m2
                           from erp_do_line l left join erp_so_line sl on sl.id = l.so_item_no
                          where l.sj_id = p.do_ref and l.deleted_at is null) ln on p.source = 'selaras'
     where p.status <> 'unplanned'
       and ${kind === "bulanan"}::boolean = false
       and (p.plan_date between ${from}::date and ${to}::date
            or ((p.out_at at time zone 'Asia/Jakarta')::date >= ${from}::date and (p.out_at at time zone 'Asia/Jakarta')::date < ${toEx}::date))
     union all
    select x.no_sj, coalesce(x.so_no, ''), coalesce(to_char(d.sj_date, 'YYYY-MM-DD'), ''), coalesce(h.sales_name_text, ''),
           coalesce(m.customer, h.customer_name_text, ''), coalesce(m.address, h.alamat_kirim, ''),
           case x.mode when 'diambil' then 'Diambil' else coalesce(x.driver, '') end, coalesce(x.plate, ''), coalesce(t.trip, 1),
           '', 'out', to_char(x.departed_at at time zone 'Asia/Jakarta', 'YYYY-MM-DD HH24:MI'), coalesce(x.by_name, ''), '', '',
           case when x.do_id like 'm:%' then 'Manual' else 'Selaras' end,
           coalesce(m.sheets, ln.sheets, 0)::float8, coalesce(m.m2, ln.m2, 0)::float8,
           case when x.returned_at is not null then 'kembali (perlu dikirim ulang)' else '' end
      from notify_departures x
      left join kd_trips t on t.id = x.trip_id
      left join erp_do_header d on x.do_id not like 'm:%' and d.id = x.do_id
      left join kd_manual_do m on x.do_id like 'm:%' and m.id::text = substr(x.do_id, 3)
      left join lateral (select customer_name_text, alamat_kirim, sales_name_text from erp_so_header where po_no = x.so_no
                          order by erp_updated_at desc nulls last limit 1) h on x.do_id not like 'm:%'
      left join lateral (select sum(l.qty_delivered) as sheets,
                                round(sum(l.qty_delivered * case when coalesce(sl.th_panel, 0) > 0 then 2.98 else 0 end)::numeric, 2) as m2
                           from erp_do_line l left join erp_so_line sl on sl.id = l.so_item_no
                          where l.sj_id = x.do_id and l.deleted_at is null) ln on x.do_id not like 'm:%'
     where ${kind === "bulanan"}::boolean = true and x.undone_at is null
       and (x.departed_at at time zone 'Asia/Jakarta')::date >= ${from}::date and (x.departed_at at time zone 'Asia/Jakarta')::date < ${toEx}::date
     order by 1`;
  for (const r of rows) {
    r["Status"] = STATUS_ID[String(r["Status"])] ?? r["Status"];
    const a = String(r["Alasan tertunda"] ?? "");
    const cut = a.indexOf("|");
    r["Alasan tertunda"] = cut < 0 ? "" : holdLabel(a.slice(0, cut), a.slice(cut + 1) || null) ?? "";
  }
  if (kind === "bulanan") {
    const days = new Map<string, { DO: number; Lembar: number; "m²": number }>();
    for (const r of rows) {
      const k = String(r["Keluar gerbang"]).slice(0, 10);
      const d = days.get(k) ?? { DO: 0, Lembar: 0, "m²": 0 };
      d.DO += 1;
      d.Lembar += Number(r["Qty Lembar"]) || 0;
      d["m²"] = Math.round((d["m²"] + (Number(r["Qty M2"]) || 0)) * 100) / 100;
      days.set(k, d);
    }
    const summary = [...days.entries()].sort().map(([Tanggal, v]) => ({ Tanggal, ...v }));
    return { file: `rekap-do-bulanan-${from.slice(0, 7)}.xlsx`, buf: book([{ name: "Per hari", rows: summary }, { name: "DO keluar", rows }]) };
  }
  return { file: `kontrol-do-${from}_${to}.xlsx`, buf: book([{ name: "DO", rows }]) };
}
