/**
 * Kontrol DO — importing the daily plan Excel shared in the HO group (§23.8).
 *
 * The column map is not fixed yet (WP-9a takes it from a real file), so the
 * header row is found by name: the first row in the first 10 that has a DO
 * column, and each field is matched by common labels (No DO / Surat Jalan,
 * Driver / Supir, Plat / Nopol, Rit, Lembar, m², Biaya, Ekspedisi …).
 *
 * DO numbers are matched to Selaras loosely, the way the Kontrol DO list
 * writes them: "KP/DO-14522/12/26 RIT2" is DO KP/DO-14522/12/26, trip 2;
 * "KP/DO-14849/12/26" also matches Selaras "KP/DO-GB-14849/12/26". A row that
 * matches no Selaras DO is a manual DO (A-, TS, TO series).
 *
 * Import is two steps: a preview (nothing written), then apply, which plans
 * each row through the same savePlan as the page (so the customer is told
 * exactly as if the admin had typed it).
 */
import * as XLSX from "xlsx";
import type { Sql } from "../db/client.js";
import { DispatchError } from "../notify/dispatch.js";
import { normalizePlate } from "../notify/factory.js";
import { addManualDo, holdFromText, plausibleM2, savePlan, setHold, type PlanMode } from "./plan.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

const FIELDS: Record<string, RegExp> = {
  no_do: /^(no\.?\s*)?(do|d\.o|surat\s*jalan|sj|no\.?\s*sj|nomor\s*do)$/i,
  so_no: /^(no\.?\s*)?(so|s\.o|sales\s*order|nomor\s*so)$/i,
  // Phone before driver: "No HP Driver" is the phone column, "Driver" the name.
  phone: /(\bhp\b|telp|telepon|phone|no\.?\s*wa|kontak)/i,
  driver: /(driver|supir|sopir|pengemudi)/i,
  plate: /(plat|nopol|no\.?\s*pol|polisi|kendaraan|truk|armada|mobil)/i,
  trip: /^rit/i,
  customer: /(customer|pelanggan|toko|nama\s*cust|konsumen|penerima)/i,
  address: /(alamat|tujuan)/i,
  sheets: /(lembar|lbr|qty|jumlah|jml)/i,
  m2: /(m2|m²|luas|meter)/i,
  biaya: /(biaya|ongkos|cost|tarif)/i,
  ekspedisi: /(ekspedisi|expedisi)/i,
  note: /(ket|catatan|note|remark)/i,
  // Kontrol DO's "Status Pengiriman": rows already Terkirim / Dibatalkan are not today's plan.
  status: /^status/i,
};

export interface ImportRow {
  line: number;
  raw_do: string;
  no_do: string;
  trip: number;
  so_no: string | null;
  mode: PlanMode;
  driver: string | null;
  phone: string | null;
  plate: string | null;
  ekspedisi: string | null;
  customer: string | null;
  address: string | null;
  sheets: number | null;
  m2: number | null;
  /** Read for the preview and the later history import; never planned with (D18). */
  biaya: number | null;
  note: string | null;
  status: string | null;
  /** Selaras erp_do_header.id when matched; null = a manual DO. */
  do_id: string | null;
  match: "selaras" | "manual" | "manual_existing";
  manual_ref: string | null;
  problem: string | null;
}

export interface ImportPreview {
  columns: Record<string, string | null>;
  rows: ImportRow[];
}

/** "KP/DO-GB-14849/12/26 RIT2 Confirm" → "KP/DO-14849/12/26" (compare key). */
export function doKey(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/^[:\s]+/, "")
    .replace(/\bCONFIRM\b/g, "")
    .replace(/\bRIT\s*\d\b/g, "")
    .replace(/-GB-/g, "-")
    .replace(/\s+/g, "")
    .trim();
}

export function tripOf(raw: string, col: unknown): number {
  const m = /\bRIT\s*(\d)\b/i.exec(raw);
  if (m) return Number(m[1]);
  const n = Number(String(col ?? "").replace(/[^\d]/g, ""));
  return n >= 1 && n <= 9 ? n : 1;
}

function num(v: unknown): number | null {
  if (v == null || v === "") return null;
  // "1.234,5" (id-ID) and "1,234.5" both appear in Excel exports.
  let s = String(v).replace(/[^\d.,-]/g, "");
  if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function parsePlanSheet(buffer: Buffer): { columns: Record<string, string | null>; rows: Omit<ImportRow, "do_id" | "match" | "manual_ref" | "problem">[] } {
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buffer, { type: "buffer" });
  } catch {
    throw new DispatchError("File tidak bisa dibaca. Unggah .xlsx atau .csv.");
  }
  const ws = wb.Sheets[wb.SheetNames[0] ?? ""];
  if (!ws) throw new DispatchError("File tidak punya sheet.");
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "", raw: false, blankrows: false });
  let headerAt = -1;
  for (let i = 0; i < Math.min(matrix.length, 10); i++) {
    if ((matrix[i] ?? []).some((c) => FIELDS.no_do!.test(String(c).trim()))) {
      headerAt = i;
      break;
    }
  }
  if (headerAt < 0) throw new DispatchError("Kolom No. DO / Surat Jalan tidak ditemukan di 10 baris pertama.");
  const header = (matrix[headerAt] ?? []).map((h) => String(h).trim());
  const idx: Record<string, number> = {};
  const columns: Record<string, string | null> = {};
  for (const [f, re] of Object.entries(FIELDS)) {
    const i = header.findIndex((h, j) => h && re.test(h) && !Object.values(idx).includes(j));
    idx[f] = i;
    columns[f] = i >= 0 ? header[i]! : null;
  }
  const rows: Omit<ImportRow, "do_id" | "match" | "manual_ref" | "problem">[] = [];
  for (let r = headerAt + 1; r < matrix.length; r++) {
    const cells = matrix[r] ?? [];
    const get = (f: string) => (idx[f]! >= 0 ? String(cells[idx[f]!] ?? "").trim() : "");
    const rawDo = get("no_do");
    if (!rawDo || /^total/i.test(rawDo)) continue;
    const driverCell = get("driver");
    const ekspedisiCell = get("ekspedisi");
    let mode: PlanMode = "antar";
    let driver: string | null = driverCell || null;
    let ekspedisi: string | null = ekspedisiCell || null;
    // Kontrol DO's list spells it Diambil, Diambi, di Ambil.
    if (/^(di\s*)?ambi(l)?\b/i.test(driverCell)) {
      mode = "diambil";
      driver = null;
    } else if (ekspedisi || /^(ekspedisi|expedisi)\b/i.test(driverCell)) {
      mode = "ekspedisi";
      ekspedisi = ekspedisi ?? (driverCell.replace(/^(ekspedisi|expedisi)\s*/i, "").trim() || null);
      driver = null;
    } else if (/^belum ada (supir|sopir|driver)/i.test(driverCell) || driverCell === "-") {
      driver = null;
    }
    const plateRaw = get("plate");
    rows.push({
      line: r + 1,
      raw_do: rawDo,
      no_do: rawDo.replace(/^[:\s]+/, "").replace(/\s*\bconfirm\b/i, "").replace(/\s*\bRIT\s*\d\b/i, "").trim(),
      trip: tripOf(rawDo, get("trip")),
      so_no: get("so_no").replace(/^[-—]$/, "") || null,
      mode,
      driver,
      phone: get("phone") || null,
      plate: plateRaw ? normalizePlate(plateRaw) ?? plateRaw : null,
      ekspedisi,
      customer: get("customer") || null,
      address: get("address") || null,
      sheets: num(get("sheets")),
      m2: plausibleM2(num(get("sheets")), num(get("m2"))),
      biaya: num(get("biaya")),
      note: get("note") || null,
      status: get("status") || null,
    });
  }
  if (!rows.length) throw new DispatchError("Tidak ada baris DO di file.");
  return { columns, rows };
}

/** Match each row to a Selaras DO or a manual one. Writes nothing. */
export async function previewImport(db: AnySql, buffer: Buffer): Promise<ImportPreview> {
  const parsed = parsePlanSheet(buffer);
  const keys = [...new Set(parsed.rows.map((r) => doKey(r.no_do)))];
  const sel = await db<{ id: string; key: string; live: boolean }[]>`
    select id, upper(regexp_replace(replace(no_sj, '-GB-', '-'), '[[:space:]]+', '', 'g')) as key,
           (deleted_at is null and lower(coalesce(cancel_order, '')) <> 'yes') as live
      from erp_do_header
     where upper(regexp_replace(replace(no_sj, '-GB-', '-'), '[[:space:]]+', '', 'g')) = any(${keys})`;
  const man = await db<{ id: string; key: string }[]>`
    select id::text, upper(regexp_replace(no_do, '[[:space:]]+', '', 'g')) as key from kd_manual_do
     where cancelled_at is null and upper(regexp_replace(no_do, '[[:space:]]+', '', 'g')) = any(${keys})`;
  const rows: ImportRow[] = parsed.rows.map((r) => {
    const k = doKey(r.no_do);
    const hits = sel.filter((s: { key: string }) => s.key === k);
    const live = hits.find((s: { live: boolean }) => s.live);
    const m = man.find((x: { key: string }) => x.key === k);
    let problem: string | null = null;
    if (!live && hits.length) problem = "DO ini sudah dibatalkan di Selaras";
    if (r.mode === "antar" && r.plate && !normalizePlate(r.plate)) problem = `No. polisi "${r.plate}" tidak dikenali`;
    if (r.mode === "ekspedisi" && !r.ekspedisi) problem = "Nama ekspedisi kosong";
    if (r.status && /terkirim|batal/i.test(r.status)) problem = `Status "${r.status}": dilewati`;
    return {
      ...r,
      do_id: live?.id ?? null,
      match: live ? "selaras" : m ? "manual_existing" : "manual",
      manual_ref: m ? `m:${m.id}` : null,
      problem,
    };
  });
  return { columns: parsed.columns, rows };
}

export interface ApplyResult {
  line: number;
  no_do: string;
  ok: boolean;
  told: string | null;
  error: string | null;
}

/** Plan every row for `date` (manual DOs are created first). One bad row does not stop the rest. */
export async function applyImport(db: AnySql, buffer: Buffer, date: string, by: string, now: Date, fileName: string | null = null): Promise<ApplyResult[]> {
  const preview = await previewImport(db, buffer);
  const out: ApplyResult[] = [];
  for (const r of preview.rows) {
    try {
      if (r.problem) throw new DispatchError(r.problem);
      let doRef = r.do_id ?? r.manual_ref;
      if (!doRef) {
        doRef = (
          await addManualDo(db, {
            noDo: r.no_do, soNo: r.so_no, customer: r.customer, phone: null, address: r.address,
            items: null, sheets: r.sheets, m2: r.m2, by,
          })
        ).doRef;
      }
      const res = await savePlan(db, {
        doRef, date, mode: r.mode, driver: r.driver, driverPhone: r.phone, plate: r.plate, trip: r.trip,
        ekspedisiName: r.ekspedisi, note: r.note, reason: "impor Excel (darurat)", by, now,
      });
      // §23.14 C1: a Keterangan that reads as a hold ("Pending karena proses rework") carries its category.
      const hold = holdFromText(r.note);
      if (hold) await setHold(db, { doRef, code: hold.code, note: hold.note, by, source: "excel" });
      out.push({ line: r.line, no_do: r.no_do, ok: true, told: res.told, error: null });
    } catch (err) {
      if (!(err instanceof DispatchError)) throw err;
      out.push({ line: r.line, no_do: r.no_do, ok: false, told: null, error: err.message });
    }
  }
  // D15: falling back to Excel is visible on the dashboard, not routine.
  await db`
    insert into kd_import_log (by_name, plan_date, file_name, rows_read, rows_ok)
    values (${by}, ${date}, ${fileName?.slice(0, 120) ?? null}, ${out.length}, ${out.filter((r) => r.ok).length})`;
  return out;
}

export async function importLog(db: AnySql, days = 30): Promise<{ id: string; at: Date; by_name: string | null; plan_date: string; file_name: string | null; rows_read: number; rows_ok: number }[]> {
  return db`
    select id::text, at, by_name, to_char(plan_date, 'YYYY-MM-DD') as plan_date, file_name, rows_read, rows_ok
      from kd_import_log where at >= now() - make_interval(days => ${days}) order by at desc`;
}
