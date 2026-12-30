/**
 * Laporan DO Harian: the figures, the WhatsApp text, the Excel, the Smile
 * client, and the end-of-day tick (once a day, paced, retried at most three
 * times, never twice). The real-schema part is skipped without DATABASE_URL;
 * it uses dates in 2031 so other suites' rows never mix into its totals.
 */
import type { OutboundMessage, SendResult } from "../src/notify/channel.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import {
  buildDailyWorkbook, contiguousFrom, coversFrom, delta, gatherDailyReport, gudangOf, longDateId, productLineName, renderDailySummary, sameDayPrevMonth, weekOfMonth, type DailyReport,
} from "../src/kontrol/dailyReport.js";
import { stableUuid, wibClock, type Sender } from "../src/kontrol/dailyReportJob.js";
import { SmileClient, SmileError } from "../src/notify/smile.js";

const fixture = (): DailyReport => ({
  date: "2026-12-21",
  generatedAt: new Date("2026-12-21T10:30:00Z"),
  coverageFrom: "2025-01-02",
  today: { dos: 3, lembar: 300, m2: 893.04, antar: { dos: 2, lembar: 200, m2: 595.36 }, ambil: { dos: 1, lembar: 100, m2: 297.68 } },
  yesterday: { dos: 2, lembar: 250, m2: 744.2 },
  yesterdayLabel: "kemarin",
  gate: { dos: 2, lembar: 200, m2: 595.36 },
  pabrik: {
    today: { dos: 2, lembar: 200, m2: 595.36, antar: { dos: 2, lembar: 200, m2: 595.36 }, ambil: { dos: 0, lembar: 0, m2: 0 } },
    mtd: { dos: 30, lembar: 4000, m2: 11907.2 },
  },
  satelit: [
    { gudang: "Bekasi", today: { dos: 1, lembar: 100, m2: 297.68 }, mtd: { dos: 8, lembar: 900, m2: 2679.12 }, untracked: 216 },
    { gudang: "Medan", today: { dos: 0, lembar: 0, m2: 0 }, mtd: { dos: 2, lembar: 100, m2: 297.68 }, untracked: 11 },
  ],
  so: { dos: 4, lembar: 520, m2: 1547.94 },
  mtd: { dos: 40, lembar: 5000, m2: 14884, prevM2: 13000, lyM2: 16000 },
  ytd: { dos: 900, lembar: 100000, m2: 297680, lyM2: 300000 },
  queue: { total: 2, overdue2: 1, items: [
    { no_sj: "DO/1", sj_date: "2026-12-18", age_days: 3, customer: "CV Sinar Luas", sales: "Deasy", status: "Belum keluar", driver: "Eka", m2: 100, note: "" },
    { no_sj: "DO/2", sj_date: "2026-12-21", age_days: 0, customer: "PT B", sales: "Havi", status: "Belum direncanakan", driver: "", m2: 50, note: "" },
  ] },
  bySales: [
    { tim: "Project", sales: "Deasy", today: 595.36, yesterday: 744.2, mtd: 9000, prevMtd: 8000, ytd: 200000, dosMtd: 25 },
    { tim: "Project", sales: "Havi", today: 297.68, yesterday: 0, mtd: 5884, prevMtd: 5000, ytd: 97680, dosMtd: 15 },
  ],
  byTim: [{ tim: "Project", today: 893.04, mtd: 14884, prevMtd: 13000, ytd: 297680 }],
  topCustomers: [{ customer: "CV Sinar Luas", sales: "Deasy", m2: 595.36 }, { customer: "PT B", sales: "Havi", m2: 297.68 }],
  productLines: [
    { line: "Maco", today: { dos: 2, lembar: 200, m2: 595.36 }, mtd: { lembar: 3000, m2: 8930.4 } },
    { line: "Alcopan", today: { dos: 1, lembar: 100, m2: 297.68 }, mtd: { lembar: 2000, m2: 5953.6 } },
    { line: "Lainnya", today: { dos: 0, lembar: 0, m2: 0 }, mtd: { lembar: 12, m2: 0 } },
  ],
  dos: [
    { no_sj: "DO/1", so_no: "SO/1", customer: "CV Sinar Luas", sales: "Deasy", tim: "Project", cara_kirim: "Diantar", lembar: 200, m2: 595.36, gate: "Keluar 14:05" },
    { no_sj: "DO/3", so_no: "SO/3", customer: "PT B", sales: "Havi", tim: "Project", cara_kirim: "Diambil", lembar: 100, m2: 297.68, gate: "Belum keluar" },
  ],
  matrix: [
    { tim: "Project", sales: "Deasy", customer: "CV Sinar Luas", months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 595.36], weeks: [0, 0, 0, 595.36, 0], total: 661.36 },
    { tim: "Project", sales: "Havi", customer: "PT B", months: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 297.68], weeks: [0, 0, 297.68, 0, 0], total: 297.68 },
  ],
});

describe("Laporan DO Harian (pure)", () => {
  it("dates: long Indonesian date, same period last month, week of month", () => {
    expect(longDateId("2026-12-21")).toBe("Senin, 21 Desember 2026");
    expect(sameDayPrevMonth("2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(sameDayPrevMonth("2026-01-15")).toEqual({ from: "2025-12-01", to: "2025-12-15" });
    expect([1, 7, 8, 21, 22, 28, 29, 31].map(weekOfMonth)).toEqual([0, 0, 1, 2, 3, 3, 4, 4]);
    expect(wibClock(new Date("2026-12-21T10:30:00Z"))).toBe("17:30");
  });

  it("delta: up, down, flat, no base", () => {
    expect(delta(110, 100)).toBe("▲10%");
    expect(delta(90, 100)).toBe("▼10%");
    expect(delta(100, 100)).toBe("=");
    expect(delta(100, 0)).toBe("");
    expect(delta(100, null)).toBe("");
  });

  it("the WhatsApp text is short and carries today, gate, queue, SO, month, YTD, per tim", () => {
    const t = renderDailySummary(fixture());
    expect(t).toContain("*Laporan DO Harian · Senin, 21 Desember 2026*");
    expect(t).toContain("📦 *Total DO hari ini:* 3 DO · 300 lbr · *893 m²* (kemarin 744 m², ▲20%)");
    expect(t).toContain("🏭 *PABRIK*\n• DO hari ini: 2 DO · 595 m² (diantar 2, diambil 0)\n• Keluar gerbang: 2 DO · 595 m²\n• Belum keluar: 2 DO (1 sudah ≥2 hari)");
    expect(t).toContain("🏬 *GUDANG SATELIT*\n• Bekasi: 1 DO · 298 m²\n• Medan: 0 DO · 0 m²\n_Belum memakai Kontrol DO");
    expect(t).not.toMatch(/tertahan|216/); // never presented as held up
    expect(t).toContain("🧾 *SO masuk:* 4 SO · 1.548 m²");
    expect(t).toContain("📅 *Desember s.d. tgl 21:* 14.884 m² (bln lalu 13.000 m², ▲14%)");
    expect(t).toContain("📈 *YTD 2026:* 297.680 m² (thn lalu 300.000 m², ▼1%)");
    expect(t).toContain("• Project: 893 · 14.884 ▲14%");
    expect(t).toContain("1. CV Sinar Luas (Deasy) 595 m²");
    expect(t).toContain("*Product line hari ini*\n• Maco: 200 lbr (595 m²)\n• Alcopan: 100 lbr (298 m²)");
    expect(t).not.toContain("Lainnya:"); // nothing today
    expect(t).toContain("file Excel");
    expect(t.split("\n").length).toBeLessThan(32);
  });

  it("the DO number says the location; Medan has no code, so its team does unless the factory handled the DO", () => {
    expect(gudangOf("KP/DO-GB-15017/12/26", "Retail", false)).toBe("Bekasi");
    expect(gudangOf("KP/DO-GSBY-15031/12/26", "Branch Surabaya", false)).toBe("Surabaya");
    expect(gudangOf("KP/DO-GBDG-1/1/27", "Retail", false)).toBe("GBDG"); // a new warehouse shows by its code
    expect(gudangOf("KP/DO-15020/12/26", "Retail", false)).toBeNull();
    expect(gudangOf("KP/DO-15110/12/26", "Branch Medan", false)).toBe("Medan");
    expect(gudangOf("KP/DO-15659/12/26", "Branch Medan", true)).toBeNull();
    expect(gudangOf("KP/DO-15660/12/26", "Branch Surabaya", false)).toBeNull(); // sent from the factory
    for (const no of ["KP/DO-TO-01122/12/26", "KP/DO-SH-01120/12/26", "01192-TS RIT2", "DO 0325A"]) expect(gudangOf(no, "", false)).toBeNull();
  });

  it("without Kontrol DO the gate and queue lines are left out; partial history is flagged", () => {
    const r = { ...fixture(), gate: null, queue: null, coverageFrom: "2026-10-01" };
    const t = renderDailySummary(r, { withFile: false });
    expect(t).not.toContain("Keluar gerbang");
    expect(t).not.toContain("Belum keluar");
    expect(t).toContain("data DO tersedia sejak 2026-10-01");
    expect(t).not.toContain("file Excel");
  });

  it("the Excel has just Ringkasan (with product lines) and Per Sales", async () => {
    const buf = await buildDailyWorkbook(fixture());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Ringkasan", "Per Sales"]);
    const rk = wb.getWorksheet("Ringkasan")!;
    const rows: (string | number | null)[][] = [];
    rk.eachRow((row) => rows.push([1, 2, 3, 4, 5, 6].map((i) => row.getCell(i).value as string | number | null)));
    const lok = rows.findIndex((r) => r[0] === "Lokasi");
    expect(rows.slice(lok + 1, lok + 5)).toEqual([
      ["Pabrik", 2, 200, 595.36, 11907.2, 2],
      ["Gudang satelit Bekasi", 1, 100, 297.68, 2679.12, 216],
      ["Gudang satelit Medan", 0, 0, 0, 297.68, 11],
      ["Total", 3, 300, 893.04, 14884, 229],
    ]);
    expect(rows.some((r) => r[0] === "Tim")).toBe(true);
    const head = rows.findIndex((r) => r[0] === "Product line");
    expect(head).toBeGreaterThan(0);
    expect(rows[head + 1]).toEqual(["Maco", 2, 200, 595.36, 3000, 8930.4]);
    expect(rows[head + 2]).toEqual(["Alcopan", 1, 100, 297.68, 2000, 5953.6]);
    expect(rows[head + 4]).toEqual(["Total", null, 300, 893.04, 5012, 14884]);
    expect(String(rk.getCell(2, 1).value)).toContain("m² dari baris DO");
  });

  it("coverage is the unbroken run of months: a stray old DO or a gap does not make YTD look complete", () => {
    expect(contiguousFrom(["2025-01-03", "2025-12-03", "2026-09-14", "2026-10-02", "2026-11-05", "2026-12-28"])).toBe("2026-09-14");
    expect(contiguousFrom(["2025-12-30", "2026-01-02", "2026-02-09"])).toBe("2025-12-30");
    expect(contiguousFrom([])).toBeNull();
    expect(coversFrom("2025-01-03", "2025-01-01")).toBe(true); // first working day of the year
    expect(coversFrom("2026-09-14", "2026-01-01")).toBe(false);
    expect(coversFrom(null, "2026-01-01")).toBe(false);
  });

  it("product line names read neatly", () => {
    expect(productLineName("MACO")).toBe("Maco");
    expect(productLineName(" alcopan ")).toBe("Alcopan");
    expect(productLineName("SEVEN STAR")).toBe("Seven Star");
    expect(productLineName(null)).toBe("Lainnya");
  });

  it("stable client ids are UUIDs and differ per chat", () => {
    const a = stableUuid("laporan-do:text:2026-12-21:1:628111");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableUuid("laporan-do:text:2026-12-21:1:628111")).toBe(a);
    expect(stableUuid("laporan-do:text:2026-12-21:1:628222")).not.toBe(a);
  });
});

describe("Smile MCP client", () => {
  function fakeSmile(onCall: (name: string, args: any) => any) {
    const calls: { method: string; session: string | null; body: any }[] = [];
    const f = (async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ method: body.method, session: init.headers["mcp-session-id"] ?? null, body });
      if (init.headers.authorization !== "Bearer tok") return new Response("no", { status: 401 });
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), {
          headers: { "content-type": "application/json", "mcp-session-id": "sess-1" },
        });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      const out = onCall(body.params.name, body.params.arguments);
      // Streamed, as the SDK may answer.
      const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: out })}\n\n`;
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    return { f, calls };
  }

  it("initializes once, keeps the session, sends text and a base64 document", async () => {
    const seen: any[] = [];
    const { f, calls } = fakeSmile((name, args) => {
      seen.push({ name, args });
      return { content: [{ type: "text", text: JSON.stringify({ id: "m1", delivery: "sent" }) }], structuredContent: { id: "m1", delivery: "sent" } };
    });
    const c = new SmileClient({ url: "https://smile.test/mcp", token: "tok", fetch: f });
    expect(await c.sendText("Administrator", "628111", "Halo")).toEqual({ id: "m1", delivery: "sent" });
    await c.sendDocument("Administrator", "628111", Buffer.from("PK\u0003\u0004"), "Laporan DO Harian 2026-12-21.xlsx");
    expect(calls.map((x) => x.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call"]);
    expect(calls[2]!.session).toBe("sess-1");
    expect(seen[0]).toMatchObject({ name: "send_message", args: { account: "Administrator", chat: "628111", text: "Halo" } });
    expect(seen[1].name).toBe("send_media");
    expect(seen[1].args).toMatchObject({ kind: "document", file_name: "Laporan DO Harian 2026-12-21.xlsx", data: Buffer.from("PK\u0003\u0004").toString("base64") });
  });

  it("a refusal carries Smile's code; a bad token says so", async () => {
    const { f } = fakeSmile(() => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ code: "rate_limited", message: "slow down" }) }] }));
    const c = new SmileClient({ url: "https://smile.test/mcp", token: "tok", fetch: f });
    await expect(c.sendText(null, "628111", "x")).rejects.toMatchObject({ code: "rate_limited" });
    const bad = new SmileClient({ url: "https://smile.test/mcp", token: "nope", fetch: f });
    await expect(bad.sendText(null, "628111", "x")).rejects.toBeInstanceOf(SmileError);
  });
});

const hasDb = Boolean(process.env.DATABASE_URL);
const P = "lapdo";

describe.skipIf(!hasDb)("Laporan DO Harian over the real schema", async () => {
  const dbmod = await import("../src/db/client.js");
  const job = await import("../src/kontrol/dailyReportJob.js");
  const { GatewayChannel } = await import("../src/notify/channel.js");
  const hist = await import("../src/kontrol/doHistory.js");
  const { runErpStockMigrations } = await import("../src/db/migrateErpStock.js");
  const { runOrderMigrations } = await import("../src/db/migrateOrders.js");
  const { runEventMigrations } = await import("../src/db/migrateEvents.js");
  const { runNotifyMigrations } = await import("../src/db/migrateNotify.js");
  const { runKontrolMigrations } = await import("../src/db/migrateKontrol.js");
  const { lockNotifySettings } = await import("./helpers/settingsLock.js");
  let unlock: () => Promise<void> = async () => undefined;
  let db: any;
  const D = "2031-03-18"; // a Tuesday

  class Rec implements Sender {
    sent: { kind: string; chat: string; account: string | null; name?: string; clientId?: string }[] = [];
    failFor = new Set<string>();
    async sendText(account: string | null, chat: string, _t: string, clientId?: string) {
      if (this.failFor.has(chat)) throw new Error("not_on_whatsapp");
      this.sent.push({ kind: "text", chat, account, clientId });
    }
    async sendDocument(account: string | null, chat: string, _f: Buffer, name: string, _c?: string, clientId?: string) {
      this.sent.push({ kind: "file", chat, account, name, clientId });
    }
  }

  async function cleanup() {
    await db`delete from erp_do_header where id like ${`${P}%`}`;
    await db`delete from kd_do_hist where id like ${`${P}%`}`;
    await db`delete from kd_so_hist where po_no like ${`${P}%`}`;
    await db`delete from erp_do_line where id like ${`${P}%`}`;
    await db`delete from erp_so_line where id like ${`${P}%`}`;
    await db`delete from erp_so_header where id like ${`${P}%`}`;
    await db`delete from erp_sales where id like ${`${P}%`}`;
    await db`update notify_settings set report_enabled = false, report_time = '17:30', report_numbers = '{}', report_group_jid = null,
                    report_smile_account = null, report_send_file = true, report_skip_sunday = true, report_sent_on = null, report_last = null,
                    report_via = 'kabar', report_test = null, report_numbers_seeded = false where id = 1`;
  }

  async function so(tag: string, rep: string, repId: string, customer: string, poDate: string, lines: [number, number, number][] = []) {
    await db`insert into erp_so_header (id, po_no, so_number, customer_name_text, sales_name_id, sales_name_text, po_date, status_order)
             values (${`${P}-h-${tag}`}, ${`${P}/SO/${tag}`}, ${`${P}/SO/${tag}`}, ${customer}, ${repId}, ${rep}, ${poDate}, 'Open')`;
    let i = 0;
    for (const [qty, p, l] of lines) {
      await db`insert into erp_so_line (id, po_no, qty_order, p, l, qty_balance, sku_key) values (${`${P}-l-${tag}-${i++}`}, ${`${P}/SO/${tag}`}, ${qty}, ${p}, ${l}, 0, ${"x"})`;
    }
  }
  async function dOrder(tag: string, soTag: string, sj: string, lembar: number, m2: number, o: { ambil?: boolean; cancel?: boolean; hist?: boolean } = {}) {
    const table = o.hist ? "kd_do_hist" : "erp_do_header";
    await db.unsafe(
      `insert into ${table} (id, so_no, no_sj, sj_date, cara_kirim, cancel_order, customer_name_text, total_lembar, total_m2)
       values ($1, $2, $3, $4::date, $5, $6, null, $7, $8)`,
      [`${P}-d-${tag}`, `${P}/SO/${soTag}`, `${P}/DO/${tag}`, sj, o.ambil ? "di Ambil" : "di Antar", o.cancel ? "Yes" : "No", lembar, m2],
    );
  }

  beforeAll(async () => {
    db = dbmod.getSql();
    unlock = await lockNotifySettings();
    await runErpStockMigrations(db);
    await runOrderMigrations(db);
    await runEventMigrations(db);
    await runNotifyMigrations(db);
    await runKontrolMigrations(db);
    await hist.runDailyReportMigrations(db);
  }, 120_000);
  beforeEach(async () => {
    await cleanup();
    await db`insert into erp_sales (id, sales_name, department) values (${`${P}-s1`}, 'Deasy', 'Project'), (${`${P}-s2`}, 'Suwondo', 'Retail')`;
    await so("A", "Deasy", `${P}-s1`, "CV Sinar Luas", D, [[100, 1220, 2440]]);
    await so("B", "Suwondo", `${P}-s2`, "Toko Maju", D, [[10, 0, 0]]);
    await so("C", "Deasy", `${P}-s1`, "PT Lama", "2030-02-01");
    await dOrder("1", "A", D, 100, 297.68);
    await dOrder("2", "B", D, 10, 29.77, { ambil: true });
    await dOrder("3", "A", D, 50, 148.84, { cancel: true }); // cancelled: never counted
    await dOrder("4", "A", "2031-03-17", 20, 59.54); // yesterday
    await dOrder("5", "B", "2031-02-10", 30, 89.3); // same period last month
    await dOrder("6", "C", "2031-01-05", 40, 119.07, { hist: true }); // older than the mirror: from history, rep via kd_so_hist
    await db`insert into kd_so_hist (po_no, sales_name_text, sales_name_id, customer_name_text) values (${`${P}/SO/C`}, 'Deasy', ${`${P}-s1`}, 'PT Lama')
             on conflict (po_no) do nothing`;
  });
  afterAll(async () => {
    if (db) await cleanup();
    await unlock();
  });

  it("figures: today, yesterday, SO masuk, MTD vs last month, YTD with history, per tim, recap", async () => {
    const r = await gatherDailyReport(db, D, new Date(`${D}T10:30:00Z`));
    expect(r.today).toMatchObject({ dos: 2, lembar: 110, m2: 327.45 });
    expect(r.today.ambil.dos).toBe(1);
    expect(r.yesterday.m2).toBe(59.54);
    expect(r.so.dos).toBe(2);
    expect(r.so.m2).toBeCloseTo(100 * 1.22 * 2.44 + 10 * 2.9768, 1);
    expect(r.mtd.m2).toBeCloseTo(130 * 2.9768, 1); // 110 + 20 sheets × a standard sheet
    expect(r.mtd.prevM2).toBeCloseTo(30 * 2.9768, 1);
    expect(r.ytd.m2).toBeCloseTo(200 * 2.9768, 1); // 110 + 20 + 30 + 40 history sheets
    expect(r.byTim.map((t) => t.tim).sort()).toEqual(["Project", "Retail"]);
    const deasy = r.bySales.find((s) => s.sales === "Deasy")!;
    expect(deasy).toMatchObject({ tim: "Project", today: 297.68, yesterday: 59.54 });
    expect(deasy.ytd).toBeCloseTo(297.68 + 59.54 + 119.07, 2);
    const lama = r.matrix.find((m) => m.customer === "PT Lama")!;
    expect(lama).toMatchObject({ sales: "Deasy", tim: "Project" });
    expect(lama.months[0]).toBeCloseTo(119.07, 2);
    const sinar = r.matrix.find((m) => m.customer === "CV Sinar Luas")!;
    expect(sinar.weeks[2]).toBeCloseTo(297.68 + 59.54, 2); // 17–18 March: W3
    expect(r.dos.map((d) => d.no_sj)).toEqual([`${P}/DO/1`, `${P}/DO/2`]);
    const buf = await buildDailyWorkbook(r);
    expect(buf.subarray(0, 2).toString()).toBe("PK");
  });

  it("factory and satellite warehouses are separate: only factory DOs count as not out yet", async () => {
    await db`insert into erp_sales (id, sales_name, department) values (${`${P}-s3`}, 'Frengky', 'Branch Medan')`;
    await so("M", "Frengky", `${P}-s3`, "Toko Medan", D);
    const add = (tag: string, soTag: string, no: string) => db`
      insert into erp_do_header (id, so_no, no_sj, sj_date, cara_kirim, cancel_order, total_lembar)
      values (${`${P}-d-${tag}`}, ${`${P}/SO/${soTag}`}, ${no}, ${D}, 'di Antar', 'No', 10)`;
    await add("gb", "A", `${P}/DO-GB-1/3/31`);
    await add("sby", "B", `${P}/DO-GSBY-2/3/31`);
    await add("mdn", "M", `${P}/DO-3/3/31`);
    await add("mdnf", "M", `${P}/DO-4/3/31`);
    await db`insert into notify_departures (do_id, departed_at, by_name) values (${`${P}-d-mdnf`}, ${`${D}T05:00:00Z`}, 'test')`;
    try {
      const r = await gatherDailyReport(db, D, new Date(`${D}T10:30:00Z`));
      expect(r.today.dos).toBe(6);
      expect(r.pabrik.today.dos).toBe(3); // 1, 2 and the Medan DO that left the factory gate
      const mine = r.satelit.filter((s) => s.today.dos > 0);
      expect(mine.map((s) => [s.gudang, s.today.dos, s.untracked! >= 1]).sort()).toEqual([["Bekasi", 1, true], ["Medan", 1, true], ["Surabaya", 1, true]]);
      expect(r.pabrik.mtd.m2 + r.satelit.reduce((a, s) => a + s.mtd.m2, 0)).toBeCloseTo(r.mtd.m2, 1);
      const q = r.queue!.items.map((i) => i.no_sj);
      expect(q).toContain(`${P}/DO/1`);
      expect(q.filter((n) => /DO-(GB|GSBY|3|4)/.test(n) && n.startsWith(P))).toEqual([]);
    } finally {
      await db`delete from notify_departures where do_id like ${`${P}%`}`;
    }
  });

  it("the tick sends once a day after the set time, paced, text then Excel, to group and numbers", async () => {
    await db`update notify_settings set report_enabled = true, report_time = '17:30', report_numbers = '{+6281111111111,+6282222222222}',
                    report_group_jid = '120363000000000001@g.us', report_smile_account = 'Administrator' where id = 1`;
    const rec = new Rec();
    const sleeps: number[] = [];
    const deps = (iso: string) => ({ db, sender: rec, now: new Date(iso), sleep: async (ms: number) => void sleeps.push(ms), gapMs: 21_000 });
    expect(await job.tickDailyReport(deps(`${D}T10:29:00Z`))).toBeNull(); // 17:29 WIB
    const out = await job.tickDailyReport(deps(`${D}T10:31:00Z`));
    expect(out!.sent).toEqual(["120363000000000001@g.us", "+6281111111111", "+6282222222222"]);
    expect(rec.sent.map((s) => `${s.kind}:${s.chat}`)).toEqual([
      "text:120363000000000001@g.us", "file:120363000000000001@g.us",
      "text:6281111111111", "file:6281111111111", "text:6282222222222", "file:6282222222222",
    ]);
    expect(rec.sent.every((s) => s.account === "Administrator")).toBe(true);
    expect(rec.sent[1]!.name).toBe(`Laporan DO Harian ${D}.xlsx`);
    expect(sleeps).toEqual(Array(5).fill(21_000));
    expect(await job.tickDailyReport(deps(`${D}T11:00:00Z`))).toBeNull(); // never twice
    const s = await job.readReportSettings(db);
    expect(s.sentOn).toBe(D);
    expect(s.last).toMatchObject({ date: D, trigger: "jadwal", attempt: 1, summary: { dos: 2 } });
  });

  it("all recipients failing releases the day for another try, at most three tries", async () => {
    await db`update notify_settings set report_enabled = true, report_numbers = '{+6281111111111}' where id = 1`;
    const rec = new Rec();
    rec.failFor.add("6281111111111");
    const at = (min: number) => ({ db, sender: rec, now: new Date(new Date(`${D}T11:00:00Z`).getTime() + min * 60_000), sleep: async () => undefined });
    for (let i = 1; i <= 3; i++) {
      // A try within 15 minutes of a failed one waits: a short Smile outage does not use up the day.
      if (i > 1) expect(await job.tickDailyReport(at((i - 1) * 15 - 1))).toBeNull();
      const out = await job.tickDailyReport(at((i - 1) * 15));
      expect(out!.attempt).toBe(i);
      expect(out!.failed[0]!.error).toContain("not_on_whatsapp");
    }
    expect(await job.tickDailyReport(at(60))).toBeNull();
  });

  it("m² comes from the DO lines (panel size, else a standard sheet; accessories none), never the header's total_m2", async () => {
    await dOrder("ln", "A", D, 999, 1_234_567); // header figures Selaras sends are ignored when lines exist
    await db`insert into erp_so_line (id, po_no, qty_order, p, l, th_panel, qty_balance, sku_key) values
               (${`${P}-l-big`}, ${`${P}/SO/A`}, 10, 1500, 4000, 4, 0, 'x'),
               (${`${P}-l-std`}, ${`${P}/SO/A`}, 10, 0, 0, 4, 0, 'x'),
               (${`${P}-l-acc`}, ${`${P}/SO/A`}, 10, 0, 0, 0, 0, 'x')`;
    await db`insert into erp_do_line (id, po_no, so_item_no, sj_id, qty_delivered) values
               (${`${P}-dl-1`}, ${`${P}/SO/A`}, ${`${P}-l-big`}, ${`${P}-d-ln`}, 2),
               (${`${P}-dl-2`}, ${`${P}/SO/A`}, ${`${P}-l-std`}, ${`${P}-d-ln`}, 10),
               (${`${P}-dl-3`}, ${`${P}/SO/A`}, ${`${P}-l-acc`}, ${`${P}-d-ln`}, 5)`;
    const r = await gatherDailyReport(db, D, new Date(`${D}T11:00:00Z`));
    const row = r.dos.find((d) => d.no_sj === `${P}/DO/ln`)!;
    expect(row.lembar).toBe(17); // 2 + 10 + 5
    expect(row.m2).toBeCloseTo(2 * 6 + 10 * 2.9768, 4); // 1.5 × 4 m panels + standard sheets; accessories no m²
    // A DO without lines counts its sheets × a standard sheet.
    expect(r.dos.find((d) => d.no_sj === `${P}/DO/1`)!.m2).toBeCloseTo(100 * 2.9768, 2);
    // Product lines come from the same lines, by the SO line's brand.
    await db`update erp_so_line set brand_text = 'MACO' where id = ${`${P}-l-big`}`;
    await db`update erp_so_line set brand_text = 'ALCOPAN' where id = ${`${P}-l-std`}`;
    const r2 = await gatherDailyReport(db, D, new Date(`${D}T11:00:00Z`));
    const by = (n: string) => r2.productLines.find((x) => x.line === n);
    expect(by("Maco")!.today).toEqual({ dos: 1, lembar: 2, m2: 12 });
    expect(by("Alcopan")!.today.lembar).toBe(10);
    expect(by("Alcopan")!.today.m2).toBeCloseTo(29.77, 2);
    expect(by("Lainnya")!.today.lembar).toBeGreaterThanOrEqual(5); // the accessory line, no m²
  });

  it("a cancelled DO is left out whatever the case of Selaras' flag", async () => {
    await dOrder("cx", "A", D, 50, 148.84, { cancel: true });
    await db`update erp_do_header set cancel_order = 'YES' where id = ${`${P}-d-cx`}`;
    await dOrder("cy", "A", D, 50, 148.84, { hist: true });
    await db`update kd_do_hist set cancel_order = 'yes' where id = ${`${P}-d-cy`}`;
    const r = await gatherDailyReport(db, D, new Date(`${D}T11:00:00Z`));
    expect(r.dos.map((d) => d.no_sj)).not.toEqual(expect.arrayContaining([`${P}/DO/cx`]));
    expect(r.dos.map((d) => d.no_sj)).not.toEqual(expect.arrayContaining([`${P}/DO/cy`]));
  });

  it("a manual send of today's report that reached someone stops the scheduled one; a failed one does not", async () => {
    await db`update notify_settings set report_enabled = true, report_numbers = '{+6281111111111}' where id = 1`;
    const rec = new Rec();
    const now = new Date(`${D}T09:00:00Z`); // 16:00 WIB, before the 17:30 schedule
    const failed = { date: D, at: now.toISOString(), trigger: "manual" as const, attempt: 1, sent: [], failed: [{ to: "x", error: "e" }], summary: { dos: 1, m2: 1, mtdM2: 1 } };
    await job.recordManualSend(db, failed, D);
    expect((await job.readReportSettings(db)).sentOn).toBeNull();
    const { outcome } = await job.sendDailyReport({ db, sender: rec, now, sleep: async () => undefined }, { date: D, trigger: "manual" });
    expect(outcome.sent).toEqual(["+6281111111111"]);
    await job.recordManualSend(db, outcome, D);
    expect((await job.readReportSettings(db)).sentOn).toBe(D);
    expect(await job.tickDailyReport({ db, sender: rec, now: new Date(`${D}T10:31:00Z`), sleep: async () => undefined })).toBeNull();
  });

  it("off, Sunday, no recipients and no Smile are handled without sending", async () => {
    const rec = new Rec();
    expect(await job.tickDailyReport({ db, sender: rec, now: new Date(`${D}T11:00:00Z`) })).toBeNull(); // off
    await db`update notify_settings set report_enabled = true where id = 1`;
    expect(await job.tickDailyReport({ db, sender: rec, now: new Date("2031-03-16T11:00:00Z") })).toBeNull(); // Sunday
    const none = await job.sendDailyReport({ db, sender: rec, now: new Date(`${D}T11:00:00Z`) }, { trigger: "manual" });
    expect(none.outcome.failed[0]!.error).toContain("Belum ada penerima");
    const noGateway = await job.sendDailyReport({ db, sender: null, now: new Date(`${D}T11:00:00Z`) }, { trigger: "manual", to: ["+6281111111111"] });
    expect(noGateway.outcome.failed[0]!.error).toContain("Gateway WhatsApp Kabar Pesanan belum diatur");
    await db`update notify_settings set report_via = 'smile' where id = 1`;
    const noSmile = await job.sendDailyReport({ db, sender: null, now: new Date(`${D}T11:00:00Z`) }, { trigger: "manual", to: ["+6281111111111"] });
    expect(noSmile.outcome.failed[0]!.error).toContain("Smile belum dihubungkan");
    expect(rec.sent).toEqual([]);
  });

  it("history backfill pages Selaras read-only into kd_do_hist / kd_so_hist and stops at the mirror", async () => {
    const pages: Record<string, unknown[][]> = {
      do_header: [[
        { id: `${P}-d-h1`, so_no: `${P}/SO/H`, no_sj: `${P}/DO/H1`, sj_date: "2030-05-02", total_lembar: 10, total_m2: 29.77, cancel_order: "No", created_at: "2030-05-01 10:00:00" },
        { id: `${P}-d-h2`, so_no: `${P}/SO/H`, no_sj: `${P}/DO/H2`, sj_date: "2031-12-01", total_lembar: 10, total_m2: 29.77, created_at: "2031-11-30 10:00:00" },
      ]],
      so_header: [[{ id: `${P}-h-H`, po_no: `${P}/SO/H`, sales_name: `${P}-s1`, sales_name_label: "Deasy", customer_name_label: "PT H", po_date: "2030-04-30" }]],
    };
    const seen: any[] = [];
    const res = await hist.backfillHistory(db, {
      from: "2030-01-01", until: "2031-01-31", pageSize: 200,
      fetch: async (t, o) => { seen.push({ t, o }); return { ok: true, rows: (pages[t]![o.page - 1] ?? []) as any, totalPages: 1, rateLimited: false } as any; },
    });
    expect(res).toMatchObject({ dos: 1, sos: 1, error: null });
    expect(seen[0].o.params).toMatchObject({ created_at__gte: "2030-01-01 00:00:00", order_by: "created_at" });
    const [h] = await db`select no_sj, total_m2::float8 as m2 from kd_do_hist where id = ${`${P}-d-h1`}`;
    expect(h).toEqual({ no_sj: `${P}/DO/H1`, m2: 29.77 });
    const [none] = await db`select count(*)::int as n from erp_do_header where id like ${`${P}-d-h%`}`;
    expect(none.n).toBe(0); // the mirror is never touched
  });

  it("history runs to today even when the mirror holds a stray old DO", async () => {
    await dOrder("stray", "A", "2029-01-02", 1, 2.98); // the mirror's oldest date used to end the backfill
    const row = { id: `${P}-d-gap`, so_no: `${P}/SO/A`, no_sj: `${P}/DO/GAP`, sj_date: "2030-07-01", total_lembar: 4, cancel_order: "No", created_at: "2030-06-30 10:00:00" };
    const res = await hist.backfillHistory(db, {
      from: "2030-01-01", now: new Date(`${D}T11:00:00Z`),
      fetch: async (t) => ({ ok: true, rows: (t === "do_header" ? [row] : []) as any, totalPages: 1, rateLimited: false }) as any,
    });
    expect(res).toMatchObject({ dos: 1, error: null });
  });

  // ── Sending from the Kabar Pesanan number (its WhatsApp gateway) ─────────────

  it("the Kabar Pesanan sender hands text and the Excel to the gateway, unpaced here, and a refusal fails that recipient", async () => {
    const msgs: OutboundMessage[] = [];
    let refuse = false;
    const ch = { async send(m: OutboundMessage): Promise<SendResult> {
      msgs.push(m);
      return refuse ? { status: "failed", providerMessageId: null, error: "to_pn must be E.164" } : { status: "queued", providerMessageId: "x", error: null };
    } };
    const gw = new job.GatewayReportSender(ch);
    await db`update notify_settings set report_numbers = '{+6281111111111}', report_group_jid = '120363012345678901@g.us' where id = 1`;
    let slept = 0;
    const { outcome } = await job.sendDailyReport({ db, sender: gw, now: new Date(`${D}T11:00:00Z`), sleep: async () => void slept++ }, { trigger: "manual" });
    expect(outcome.sent).toEqual(["120363012345678901@g.us", "+6281111111111"]);
    expect(slept).toBe(0); // the gateway paces
    expect(msgs.map((m) => m.to)).toEqual(["120363012345678901@g.us", "120363012345678901@g.us", "+6281111111111", "+6281111111111"]);
    expect(msgs[0]!.text).toContain("Laporan DO Harian");
    expect(msgs[1]!.document?.fileName).toMatch(/\.xlsx$/);
    expect(Buffer.from(msgs[1]!.document!.dataB64, "base64").subarray(0, 2).toString()).toBe("PK");
    expect(new Set(msgs.map((m) => m.idempotencyKey)).size).toBe(4);
    expect(msgs.every((m) => m.priority === 5)).toBe(true); // ahead of routine notices in the gateway's queue
    refuse = true;
    const bad = await job.sendDailyReport({ db, sender: gw, now: new Date(`${D}T11:00:00Z`) }, { trigger: "tes", to: ["+6282222222222"] });
    expect(bad.outcome.failed[0]).toMatchObject({ to: "+6282222222222" });
    expect(bad.outcome.failed[0]!.error).toContain("Gateway Kabar Pesanan");
  });

  it("the Kabar Pesanan sender refuses up front while the number is not linked (nothing is queued)", async () => {
    const msgs: OutboundMessage[] = [];
    const gw = new job.GatewayReportSender({
      async send(m: OutboundMessage): Promise<SendResult> { msgs.push(m); return { status: "queued", providerMessageId: "x", error: null }; },
      async health() { return { connected: false, detail: "Gateway hidup tetapi nomor belum tertaut." }; },
    });
    const { outcome } = await job.sendDailyReport({ db, sender: gw, now: new Date(`${D}T11:00:00Z`) }, { trigger: "tes", to: ["+6282222222222"] });
    expect(outcome.sent).toEqual([]);
    expect(outcome.failed[0]!.error).toContain("belum tertaut");
    expect(msgs).toEqual([]);
  });

  it("the gateway channel sends a document as document_b64 + file_name", async () => {
    const bodies: any[] = [];
    const ch = new GatewayChannel("http://gw", "s", async (_u, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ message_id: "m1", queued: true }), { status: 200 });
    });
    const r = await ch.send({ to: "+6281111111111", text: "", idempotencyKey: "k", document: { fileName: "a.xlsx", dataB64: "UEs=" } });
    expect(r.status).toBe("queued");
    expect(bodies[0]).toMatchObject({ to_pn: "+6281111111111", document_b64: "UEs=", file_name: "a.xlsx" });
    expect(bodies[0].image_b64).toBeUndefined();
    await ch.send({ to: "+6281111111111", text: "x", idempotencyKey: "k2", priority: 5 });
    expect(bodies[1].priority).toBe(5);
    expect(bodies[0].priority).toBeUndefined();
  });

  it("first recipients come from LAPORAN_DO_NUMBERS once; a list cleared in Konfigurasi stays cleared", async () => {
    const env = { LAPORAN_DO_NUMBERS: "+62 816-1406-817, +62 815-1110-0957,+62 816\u2011852\u2011051, 0816-919-744, x" };
    expect(await hist.seedReportRecipients(db, env)).toEqual(["+628161406817", "+6281511100957", "+62816852051", "+62816919744"]);
    expect((await job.readReportSettings(db)).numbers).toHaveLength(4);
    expect((await job.readReportSettings(db)).enabled).toBe(false); // nothing is switched on
    await db`update notify_settings set report_numbers = '{}' where id = 1`;
    expect(await hist.seedReportRecipients(db, env)).toEqual([]);
    expect((await job.readReportSettings(db)).numbers).toEqual([]);
  });

  it("LAPORAN_DO_TEST_TO sends one test to that number only, off or on; a failure is retried 10 minutes later, at most three times", async () => {
    await db`update notify_settings set report_numbers = '{+6281111111111}' where id = 1`;
    const rec = new Rec();
    const env = { LAPORAN_DO_TEST_TO: "+62 821-6692-0588" };
    const at = (min: number) => ({ db, sender: rec, now: new Date(new Date(`${D}T03:00:00Z`).getTime() + min * 60_000), sleep: async () => undefined });
    rec.failFor.add("6282166920588");
    expect((await job.tickTestSend(at(0), env))!.sent).toEqual([]);
    expect(await job.tickTestSend(at(5), env)).toBeNull(); // too soon
    rec.failFor.clear();
    const ok = await job.tickTestSend(at(10), env);
    expect(ok).toMatchObject({ sent: ["+6282166920588"], attempt: 2, trigger: "tes" });
    expect(rec.sent.map((x) => x.chat)).toEqual(["6282166920588", "6282166920588"]); // text + Excel, to the test number only
    expect(await job.tickTestSend(at(30), env)).toBeNull(); // once
    expect((await job.readReportSettings(db)).test).toMatchObject({ to: "+6282166920588", sent: ["+6282166920588"] });
    expect((await job.readReportSettings(db)).sentOn).toBeNull(); // the daily report is untouched
    expect(await job.tickTestSend(at(40), {})).toBeNull();
  });
});
