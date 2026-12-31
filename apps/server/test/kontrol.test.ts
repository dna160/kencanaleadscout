/**
 * PRD §23: Kontrol DO in LeadScout. The §23.9 go-live cases run end to end
 * (plan → do.planned → outbox → message; gate Keluar → do.departed → message)
 * against Postgres (skipped without DATABASE_URL) with a recording channel.
 * The wording and the Excel parser run always.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import type { Channel, OutboundMessage, SendResult } from "../src/notify/channel.js";
import { addDaysIso, formatDateId, outsideJabodetabek, renderCustomerMessage, renderNotOutReminder, sampleContext } from "../src/notify/messages.js";
import { wibDate } from "../src/notify/rules.js";
import { doKey, parsePlanSheet, tripOf } from "../src/kontrol/importExcel.js";
import { holdFromText, parseHold, plausibleM2 } from "../src/kontrol/plan.js";
import Fastify from "fastify";

describe("§23 wording (pure)", () => {
  const ctx = sampleContext(new Date("2026-11-17T03:00:00Z"), "Rahmanto", "0813-1111-2222");
  const d = ctx.delivery!;

  it("MV3 from a plan: 'keluar dari pabrik kami pada {tgl}'", () => {
    const t = renderCustomerMessage("delivery_scheduled", ctx, { plan: { mode: "antar", ekspedisiName: null, ekspedisiContact: null } });
    expect(t).toContain(`Pesanan *${ctx.soNo}* dijadwalkan keluar dari pabrik kami pada ${formatDateId(d.sjDate)}.`);
    expect(t).toContain(`No. surat jalan: ${d.sjNo}`);
    expect(t).not.toContain("Jadwal pengiriman:");
    expect(t).not.toContain("di luar Jabodetabek");
  });

  it("outside Jabodetabek adds the transit line; a Jakarta street named after a city does not", () => {
    const far = { ...ctx, delivery: { ...d, address: "Jl. Soekarno Hatta 12, Bandung" } };
    expect(renderCustomerMessage("delivery_scheduled", far, { plan: { mode: "antar", ekspedisiName: null, ekspedisiContact: null } }))
      .toContain("perjalanan ke lokasi Anda memerlukan waktu tambahan");
    expect(outsideJabodetabek("Jl. Bandung No. 5, Jakarta Barat")).toBe(false);
    expect(outsideJabodetabek("Kawasan Industri, Cikarang, Bekasi")).toBe(false);
    expect(outsideJabodetabek("Jl. Raya Darmo, Surabaya")).toBe(true);
    expect(outsideJabodetabek(null)).toBe(false);
  });

  it("ekspedisi: MV3 'akan diserahkan', MV5 'telah kami serahkan', both point to the ekspedisi for arrival", () => {
    const plan = { mode: "ekspedisi" as const, ekspedisiName: "Ekspedisi Lancar Jaya", ekspedisiContact: "021-555" };
    const mv3 = renderCustomerMessage("delivery_scheduled", ctx, { plan });
    expect(mv3).toContain(`dijadwalkan keluar dari pabrik kami pada ${formatDateId(d.sjDate)} dan akan diserahkan ke ekspedisi *Lancar Jaya* (021-555).`);
    expect(mv3).toContain("silakan hubungi pihak ekspedisi");
    const mv5 = renderCustomerMessage("delivery_departed", ctx, { plan, departure: { vehicle: null, driver: null } });
    expect(mv5).toContain(`Pesanan *${ctx.soNo}* telah kami serahkan ke ekspedisi *Lancar Jaya* (021-555).`);
    expect(mv5).not.toContain("sedang dalam perjalanan");
  });

  it("diambil keeps the pickup wording", () => {
    const t = renderCustomerMessage("delivery_scheduled", { ...ctx, delivery: { ...d, pickup: true } }, { plan: { mode: "diambil", ekspedisiName: null, ekspedisiContact: null } });
    expect(t).toContain("sudah siap diambil mulai");
  });

  it("13:00 reminder in plan mode lists what has not left, by what it waits for", () => {
    const t = renderNotOutReminder("2026-12-31", [
      { no_sj: "KP/DO-1", sj_date: "2026-12-15", customer: "TOKO A", driver: "", plan_date: "2026-12-17" },
      { no_sj: "KP/DO-2", sj_date: "2026-12-19", customer: "TOKO B", driver: "", plan_date: null },
      { no_sj: "KP/DO-3", sj_date: "2026-12-31", customer: "-", driver: "Sugeng", plan_date: "2026-12-31" },
    ]);
    expect(t).toContain("⏰ *Kontrol DO: belum keluar gerbang pabrik*\nKamis, 31 Desember 2026 · 3 DO");
    expect(t).toContain("*Direncanakan hari ini (1)*\n• KP/DO-3 — Sugeng\n\n*Lewat tanggal rencana (1)*\n• KP/DO-1 — TOKO A — rencana 17 Des, belum ada supir\n\n*Belum direncanakan (1)*\n• KP/DO-2 — TOKO B — DO 19 Des");
    expect(t).toContain("Kontrol DO › Gerbang");
    expect(t).not.toMatch(/\/kirim|SHADOW|lainnya/);
    const many = renderNotOutReminder("2026-12-31", Array.from({ length: 70 }, (_, i) => ({ no_sj: `KP/DO-${i}`, sj_date: "2026-12-30", customer: "X", driver: "", plan_date: null })));
    expect(many).toContain("_dan 10 DO lainnya_");
  });
});

describe("§23.14 C1 pending reasons (pure)", () => {
  it("takes Kontrol DO's codes as they are and maps free text by keyword; ordinary notes are not holds", () => {
    expect(holdFromText("rework")).toEqual({ code: "rework", note: null });
    expect(holdFromText("Pending karena proses rework")).toMatchObject({ code: "rework" });
    expect(holdFromText("Tunda, tunggu hasil produksi")).toMatchObject({ code: "produksi" });
    expect(holdFromText("barang belum siap")).toMatchObject({ code: "stok" });
    expect(holdFromText("pending supir sakit")).toMatchObject({ code: "kendaraan" });
    expect(holdFromText("ditunda permintaan customer")).toMatchObject({ code: "customer" });
    expect(holdFromText("pending, gudang penuh")).toEqual({ code: "lain", note: "pending, gudang penuh" });
    expect(holdFromText("Telp dulu sebelum kirim")).toBeNull();
    expect(holdFromText("")).toBeNull();
  });
  it("needs a known category, and a note for lainnya", () => {
    expect(() => parseHold(null, null)).toThrow(/alasan tertunda/i);
    expect(() => parseHold("cuaca", null)).toThrow(/alasan tertunda/i);
    expect(() => parseHold("lain", "  ")).toThrow(/lainnya/i);
    expect(parseHold("STOK", "")).toEqual({ code: "stok", note: null });
  });
});

describe("Excel import parsing (pure)", () => {
  it("three-decimal m² is not read as thousands (1 sheet is 2.977 m², not 2,977)", () => {
    expect(plausibleM2(1, 2977)).toBeCloseTo(2.977, 3);
    expect(plausibleM2(5, 14884)).toBeCloseTo(14.884, 3);
    expect(plausibleM2(320, 953.6)).toBe(953.6);
    expect(plausibleM2(1000, 2977)).toBe(2977);
    expect(plausibleM2(null, 2977)).toBe(2977);
    const ws = XLSX.utils.aoa_to_sheet([["Nama Supir", "No Sales Order", "Nomor DO", "Qty Lembar", "Qty M2"], ["Eka", "", "KP/DO-TO-01122/12/26", "5", "14,884"]]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "S");
    expect(parsePlanSheet(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer).rows[0]!.m2).toBeCloseTo(14.884, 3);
  });

  it("normalizes DO numbers and trips the way the HO sheet writes them", () => {
    expect(doKey(": KP/DO-GB-14849/12/26 RIT2 Confirm")).toBe("KP/DO-14849/12/26");
    expect(doKey("KP/DO-14849/12/26")).toBe("KP/DO-14849/12/26");
    expect(tripOf("1170-TS RIT2", null)).toBe(2);
    expect(tripOf("KP/DO-1", 3)).toBe(3);
    expect(tripOf("KP/DO-1", null)).toBe(1);
  });

  it("finds the header row, reads Diambil, Ekspedisi and 'Belum ada supir'", () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ["RENCANA KIRIM", "", "", "", ""],
      [],
      ["No DO", "No SO", "Customer", "Driver", "No HP Driver", "Nopol", "Lembar"],
      ["KP/DO-GB-100/12/26", "SO.TO.26/1", "TOKO A", "Pak Udin", "0812-3456-7890", "b9012kcn", "40"],
      ["KP/DO-101/12/26 RIT2", "SO.TO.26/2", "TOKO B", "Pak Udin", "0812-3456-7890", "B 9012 KCN", "12"],
      ["KP/DO-102/12/26", "SO.TO.26/3", "TOKO C", "Diambil", "", "", "8"],
      ["KP/DO-103/12/26", "SO.TO.26/4", "TOKO D", "Ekspedisi Lancar Jaya", "", "", "5"],
      ["0305 A-/12/26", "", "TOKO E", "Belum ada supir", "", "", "3"],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
    const p = parsePlanSheet(buf);
    expect(p.rows).toHaveLength(5);
    expect(p.rows[0]).toMatchObject({ no_do: "KP/DO-GB-100/12/26", mode: "antar", driver: "Pak Udin", plate: "B 9012 KCN", trip: 1, sheets: 40 });
    expect(p.rows[0]!.phone).toBe("0812-3456-7890"); // normalized when the driver is saved
    expect(p.rows[1]).toMatchObject({ trip: 2 });
    expect(p.rows[2]).toMatchObject({ mode: "diambil", driver: null });
    expect(p.rows[3]).toMatchObject({ mode: "ekspedisi", ekspedisi: "Lancar Jaya" });
    expect(p.rows[4]).toMatchObject({ mode: "antar", driver: null });
  });
});

// ─────────────────────────────────────────────────────────────────────────────

const hasDb = Boolean(process.env.DATABASE_URL);
const P = "wp23kd";

class RecordingChannel implements Channel {
  readonly mode = "stub" as const;
  sent: OutboundMessage[] = [];
  async send(m: OutboundMessage): Promise<SendResult> {
    this.sent.push(m);
    return { status: "sent", providerMessageId: `p-${this.sent.length}`, error: null };
  }
  async sendContact(c: { to: string; name: string; phone: string; idempotencyKey: string }): Promise<SendResult> {
    this.sent.push({ to: c.to, text: `[KARTU] ${c.name} ${c.phone}`, idempotencyKey: c.idempotencyKey });
    return { status: "sent", providerMessageId: `p-${this.sent.length}`, error: null };
  }
  async health() {
    return { connected: true, detail: "" };
  }
}

describe.skipIf(!hasDb)("Kontrol DO over the real schema (§23.9)", async () => {
  const dbmod = await import("../src/db/client.js");
  const store = await import("../src/events/store.js");
  const lane = await import("../src/erp/orderSync.js");
  const disp = await import("../src/notify/dispatcher.js");
  const plan = await import("../src/kontrol/plan.js");
  const gate = await import("../src/kontrol/gate.js");
  const rep = await import("../src/kontrol/reports.js");
  const reply = await import("../src/notify/replyAgent.js");
  const { runErpStockMigrations } = await import("../src/db/migrateErpStock.js");
  const { runOrderMigrations } = await import("../src/db/migrateOrders.js");
  const { runEventMigrations } = await import("../src/db/migrateEvents.js");
  const { runNotifyMigrations } = await import("../src/db/migrateNotify.js");
  const { runKontrolMigrations } = await import("../src/db/migrateKontrol.js");
  const { lockNotifySettings } = await import("./helpers/settingsLock.js");
  let unlock: () => Promise<void> = async () => undefined;

  let db: NonNullable<ReturnType<typeof dbmod.getSql>>;
  let ch: RecordingChannel;
  let guard: { id: string; name: string };
  const REP = "+6281377700030";
  const GROUP = "120363099999999999@g.us";
  const today = () => wibDate(new Date());
  const plus = (n: number) => addDaysIso(today(), n);
  const BY = "Rina";

  const deps = (over: Partial<Parameters<typeof disp.defaultDispatchDeps>[0]> = {}) =>
    disp.defaultDispatchDeps({
      db,
      channel: ch,
      mode: "on",
      holds: {},
      fromHour: 0,
      untilHour: 24,
      dailyCap: 10,
      maxEventAgeHours: 24 * 30,
      batch: 1000,
      reminders: false,
      pauseReason: async () => null,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      ...over,
    })!;

  async function cleanup(): Promise<void> {
    await db`delete from kd_plan_log where do_ref like ${`${P}%`} or plan_id in (select id from kd_plan where no_do like ${`%${P}%`})`;
    await db`delete from kd_spb where no_do like ${`%${P}%`}`;
    await db`delete from kd_trips where guard_name like ${`${P}%`} or driver like ${`${P}%`}`;
    await db`delete from kd_import_log where by_name = ${BY}`;
    await db`delete from kd_plan where no_do like ${`%${P}%`}`;
    await db`delete from kd_manual_do where no_do like ${`%${P}%`}`;
    await db`delete from kd_drivers where name like ${`${P}%`}`;
    await db`delete from kd_vehicles where plate like 'B 23%'`;
    await db`delete from kd_guards where name like ${`${P}%`}`;
    await db`delete from notify_ledger where so_no like ${`${P}%`} or to_number in (${REP}, ${GROUP}, '+6281293000001', '+6281293000002')`;
    await db`delete from notify_dispatch_marks where do_id like ${`${P}%`}`;
    await db`delete from notify_dispatch where do_id like ${`${P}%`}`;
    await db`delete from notify_departures where do_id like ${`${P}%`} or no_sj like ${`%${P}%`}`;
    await db`delete from notify_do_holds where do_id like ${`${P}%`}`;
    await db`delete from order_events where so_no like ${`${P}%`}`;
    await db`delete from erp_so_line where id like ${`${P}%`}`;
    await db`delete from erp_so_header where id like ${`${P}%`}`;
    await db`delete from erp_do_header where id like ${`${P}%`}`;
    await db`delete from erp_sales where id like ${`${P}%`}`;
    await db`delete from notify_sales_contacts where erp_sales_id like ${`${P}%`}`;
    await db`delete from notify_contacts where phone_e164 like '+6281293%'`;
    await db`
      update notify_settings set live_mode = null, kill_switch = false, milestones_enabled = '{}'::jsonb,
             dispatch_remind_hour = 13, dispatch_remind_numbers = '{}', dispatch_reminded_on = null,
             depart_morning_notice = false, sales_admin_number = null, warehouse_number = null,
             schedule_source = 'do_created', coord_group_jid = null, coord_group_name = null, kd_queue_since = null
       where id = 1`;
  }

  async function seed(tag: string, sj: string, o: { pickup?: boolean; address?: string } = {}): Promise<{ so: string; doId: string; phone: string; sjNo: string }> {
    const so = `${P}/${tag}`;
    const phone = `081293${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
    await db`
      insert into erp_so_header (id, po_no, so_number, customer_name_id, customer_final_id, customer_name_text,
                                 sales_name_id, sales_name_text, penerima, kontak_penerima, alamat_kirim, status_order, erp_created_at)
      values (${`${P}-h-${tag}`}, ${so}, ${so}, ${`${P}-c-${tag}`}, ${`${P}-c-${tag}`}, ${"TOKO UJI KONTROL"},
              ${`${P}-rep`}, ${"Free Antony"}, ${"Bp. Panji"}, ${phone}, ${o.address ?? "Jl. Contoh 1, Jakarta"}, ${"Wating"}, now() + interval '7 hours')`;
    await db`
      insert into erp_so_line (id, po_no, brand_text, warna_text, th, th_panel, qty_order, qty_balance, approval, sku_key)
      values (${`${P}-l-${tag}`}, ${so}, ${"ALCOPAN"}, ${"PURE WHITE"}, ${0.21}, ${4}, ${10}, ${10}, ${"Approved"}, ${`${P}|k`})`;
    const doId = `${P}-d-${tag}`;
    const sjNo = `KP/DO-${P}-${tag}`;
    await db`
      insert into erp_do_header (id, so_no, no_sj, sj_date, cara_kirim, cancel_order, do_created_at, erp_updated_at)
      values (${doId}, ${so}, ${sjNo}, ${sj}::date, ${o.pickup ? "di Ambil" : "di Antar"}, ${"No"}, now() + interval '7 hours', now())`;
    await store.deriveForTouched(db, { ...lane.emptyTouched(), do_header: [doId] });
    return { so, doId, phone: `+62${phone.slice(1)}`, sjNo };
  }
  const save = (doRef: string, f: Partial<Parameters<typeof plan.savePlan>[1]> = {}) =>
    plan.savePlan(db, { doRef, date: today(), mode: "antar", driver: `${P} Udin`, plate: "B 2301 KCN", trip: 1, by: BY, now: new Date(), ...f });
  const planId = async (doRef: string) => (await db<{ id: string }[]>`select id::text from kd_plan where do_ref = ${doRef}`)[0]!.id;
  const exit = async (doRef: string | string[], f: { plate?: string; driver?: string; reason?: string; now?: Date } = {}) =>
    gate.gateExit(db, {
      guard: { ...guard, active: true } as never,
      planIds: await Promise.all((Array.isArray(doRef) ? doRef : [doRef]).map(planId)),
      plate: f.plate, driver: f.driver, reason: f.reason, now: f.now ?? new Date(),
    });
  // Delivery messages only: the SO confirmation (PRD §21.1) also goes out first.
  const sentTo = (n: string) => ch.sent.filter((m) => m.to === n && !m.text.includes("sudah kami konfirmasi"));
  const ledger = async (so: string) =>
    db<{ milestone: string; recipient_role: string; status: string; cancel_reason: string | null }[]>`
      select milestone, recipient_role, status, cancel_reason from notify_ledger where so_no = ${so} and recipient_role = 'customer' order by id`;
  const planMode = () => db`update notify_settings set schedule_source = 'plan' where id = 1`;

  beforeAll(async () => {
    const s = dbmod.getSql();
    if (!s) throw new Error("DATABASE_URL is set but getSql() returned null");
    db = s;
    unlock = await lockNotifySettings();
    await runErpStockMigrations(db);
    await runOrderMigrations(db);
    await runEventMigrations(db);
    await runNotifyMigrations(db);
    await runKontrolMigrations(db);
    await db`update order_event_state set confirmed_since = '2000-01-01' where id = 1`;
  }, 120_000);
  beforeEach(async () => {
    await cleanup();
    ch = new RecordingChannel();
    await db`insert into erp_sales (id, sales_name, active) values (${`${P}-rep`}, ${"Free Antony"}, ${"Yes"})`;
    await db`insert into notify_sales_contacts (erp_sales_id, phone_e164) values (${`${P}-rep`}, ${REP})`;
    await disp.syncMode(db, "on", new Date());
    await planMode();
    const g = await gate.saveGuard(db, { name: `${P} Satpam`, pin: "742913" });
    guard = { id: g.id, name: `${P} Satpam` };
  });
  afterAll(async () => {
    await cleanup();
    await unlock();
    await dbmod.closeDatabase();
  });

  it("1 · created, never planned for 5 days: nothing to the customer; queued 'belum direncanakan' with its age", async () => {
    const o = await seed("c1", plus(-5));
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(0);
    expect((await ledger(o.so)).filter((x) => x.milestone === "delivery_scheduled").map((x) => [x.status, x.cancel_reason]))
      .toEqual([["skipped", "awaiting_plan"]]);
    const q = (await plan.queue(db, today())).find((r) => r.do_ref === o.doId)!;
    expect(q).toMatchObject({ status: "unplanned", age_days: 5 });
  });

  it("before the cut-over (do_created) a plan sends nothing; Selaras stays the schedule", async () => {
    await db`update notify_settings set schedule_source = 'do_created' where id = 1`;
    const o = await seed("c1b", plus(1));
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(1); // MV3 from do.created, as before §23
    const r = await save(o.doId, { date: plus(2) });
    expect(r.told).toBeNull();
    const [n] = await db<{ n: number }[]>`select count(*)::int as n from order_events where event_type = 'do.planned' and so_no = ${o.so}`;
    expect(n!.n).toBe(0);
  });

  it("2 · planned → 'keluar dari pabrik kami'; re-planned to another date → 'jadwal berubah'", async () => {
    const o = await seed("c2", plus(1));
    expect((await save(o.doId, { date: plus(1) })).told).toBe("scheduled");
    await disp.dispatchOnce(deps());
    const m = sentTo(o.phone);
    expect(m).toHaveLength(1);
    expect(m[0]!.text).toContain(`dijadwalkan keluar dari pabrik kami pada ${formatDateId(plus(1))}.`);
    expect(m[0]!.text).toContain(`No. surat jalan: ${o.sjNo}`);
    expect(sentTo(REP)).toHaveLength(1); // the rep's copy

    expect((await save(o.doId, { date: plus(3) })).told).toBe("changed");
    await disp.dispatchOnce(deps());
    const m2 = sentTo(o.phone);
    expect(m2).toHaveLength(2);
    expect(m2[1]!.text).toContain(formatDateId(plus(3)));
    expect(m2[1]!.text).toContain("tertunda");
  });

  it("3 · driver changed on the day: logged for sales ('A → B'), no customer message", async () => {
    const o = await seed("c3", today());
    await save(o.doId);
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(1);
    expect((await save(o.doId, { driver: `${P} Bowo`, driverPhone: "0812-2222-3333" })).told).toBeNull();
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(1);
    const q = (await plan.queue(db, today())).find((r) => r.do_ref === o.doId)!;
    expect(q.driver_change).toBe(`${P} Udin → ${P} Bowo`);
    expect(q.driver_phone).toBe("+6281222223333");
    expect((await plan.planLog(db, o.doId)).map((l) => l.field)).toContain("driver");
  });

  it("4 · ekspedisi: MV3 and MV5 in the ekspedisi wording; an ekspedisi plan needs the name", async () => {
    const o = await seed("c4", today(), { address: "Jl. Raya Darmo, Surabaya" });
    await expect(save(o.doId, { mode: "ekspedisi", driver: null, plate: null, ekspedisiName: null })).rejects.toThrow(/ekspedisi/i);
    await save(o.doId, { mode: "ekspedisi", driver: null, plate: null, ekspedisiName: "Lancar Jaya", ekspedisiContact: "021-555" });
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)[0]!.text).toContain("akan diserahkan ke ekspedisi *Lancar Jaya* (021-555)");
    await exit(o.doId);
    await disp.dispatchOnce(deps());
    const m = sentTo(o.phone);
    expect(m).toHaveLength(2);
    expect(m[1]!.text).toContain("telah kami serahkan ke ekspedisi *Lancar Jaya*");
  });

  it("5 · diambil: 'siap diambil'; the gate lets it out with no customer message; SPB expected", async () => {
    const o = await seed("c5", today(), { pickup: true });
    await save(o.doId, { mode: "diambil", driver: null, plate: null });
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)[0]!.text).toContain("sudah siap diambil mulai");
    const r = await exit(o.doId);
    expect(r[0]!.notify).toBe(false);
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(1);
    const spb = await gate.spbList(db, today());
    expect(spb.outstanding.map((x) => x.do_ref)).toContain(o.doId);
  });

  it("7 · DO cancelled in Selaras after planning: the pending MV3 is cancelled and the gate refuses it", async () => {
    const o = await seed("c7", today());
    await save(o.doId);
    await db`update erp_do_header set cancel_order = 'Yes', erp_updated_at = now() where id = ${o.doId}`;
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(0);
    expect((await ledger(o.so)).filter((x) => x.milestone === "delivery_scheduled" && x.status !== "skipped").map((x) => x.cancel_reason))
      .toEqual(["do_cancelled"]);
    await expect(exit(o.doId)).rejects.toThrow(/dibatalkan di Selaras/);
  });

  it("8 · a manual A- DO: planned and let out with no WhatsApp; SPB expected", async () => {
    const { doRef } = await plan.addManualDo(db, { noDo: `0305 A-/${P}`, customer: "TOKO MANUAL", sheets: 10, by: BY });
    await expect(plan.addManualDo(db, { noDo: `0305 A-/${P}`, by: BY })).rejects.toThrow(/sudah ada/);
    expect((await save(doRef)).told).toBeNull();
    const q = (await plan.queue(db, today())).find((r) => r.do_ref === doRef)!;
    expect(q).toMatchObject({ source: "manual", status: "planned", m2: 29.8 });
    const r = await exit(doRef);
    expect(r[0]!.notify).toBe(false);
    const [n] = await db<{ n: number }[]>`select count(*)::int as n from order_events where payload->>'do_id' = ${doRef}`;
    expect(n!.n).toBe(0);
    expect((await gate.spbList(db, today())).outstanding.map((x) => x.do_ref)).toContain(doRef);
  });

  it("9 · second trip: same driver and truck, RIT2 is its own truck at the gate", async () => {
    const a = await seed("c9a", today());
    const b = await seed("c9b", today());
    await save(a.doId, { trip: 1 });
    await save(b.doId, { trip: 2 });
    const trucks = (await gate.gateList(db, today())).filter((t) => t.dos.some((d) => [a.doId, b.doId].includes(d.do_ref)));
    expect(trucks.map((t) => [t.trip, t.dos.map((d) => d.do_ref)])).toEqual([[1, [a.doId]], [2, [b.doId]]]);
  });

  it("10 · wrong press undone within the hold: no message, back on the gate list, pressed again later", async () => {
    const o = await seed("c10", today());
    await save(o.doId);
    await disp.dispatchOnce(deps());
    const held = deps({ holds: { delivery_departed: 2 } });
    const [r] = await exit(o.doId);
    await disp.dispatchOnce(held);
    expect(sentTo(o.phone)).toHaveLength(1); // only MV3
    await gate.gateUndo(db, r!.departureId, guard.name);
    expect((await ledger(o.so)).filter((x) => x.milestone === "delivery_departed").map((x) => [x.status, x.cancel_reason])).toEqual([["cancelled", "undone"]]);
    const back = (await gate.gateList(db, today())).flatMap((t) => t.dos).find((d) => d.do_ref === o.doId)!;
    expect(back.status).toBe("planned");
    expect((await gate.spbList(db, today())).outstanding.map((x) => x.do_ref)).not.toContain(o.doId);
    await exit(o.doId);
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(2);
    expect(sentTo(o.phone)[1]!.text).toContain("sedang dalam perjalanan");
  });

  it("11 · the guard corrects the plate and driver: the customer hears the corrected truck; the change is logged '(gerbang)'", async () => {
    const o = await seed("c11", today());
    await save(o.doId);
    await expect(gate.gateExit(db, { guard: guard as never, planIds: [await planId(o.doId)], plate: "zzz", now: new Date() })).rejects.toThrow(/tidak dikenali/);
    await exit(o.doId, { plate: "b2399xy", driver: `${P} Joko` });
    await disp.dispatchOnce(deps());
    const t = sentTo(o.phone).at(-1)!.text;
    expect(t).toContain(`No. polisi truk: B 2399 XY · Sopir: ${P} Joko`);
    const log = await plan.planLog(db, o.doId);
    expect(log.filter((l) => l.by_name === `${guard.name} (gerbang)`).map((l) => [l.field, l.to_v])).toEqual(
      expect.arrayContaining([["plat", "B 2399 XY"], ["driver", `${P} Joko`]]),
    );
  });

  it("12 · Tunda with a date and without: 'jadwal baru' / 'akan kami kabarkan'; a never-told plan is silent", async () => {
    const a = await seed("c12a", plus(1));
    await save(a.doId, { date: plus(1) });
    await disp.dispatchOnce(deps());
    expect((await plan.tunda(db, { doRef: a.doId, toDate: plus(4), hold: { code: "stok", note: null }, by: BY, now: new Date() })).told).toBe(true);
    await disp.dispatchOnce(deps());
    expect(sentTo(a.phone).at(-1)!.text).toContain(`Jadwal baru: ${formatDateId(plus(4))}`);

    const b = await seed("c12b", plus(1));
    await save(b.doId, { date: plus(1) });
    await disp.dispatchOnce(deps());
    await plan.tunda(db, { doRef: b.doId, toDate: null, hold: { code: "produksi", note: null }, by: BY, now: new Date() });
    await disp.dispatchOnce(deps());
    expect(sentTo(b.phone).at(-1)!.text).toContain("akan kami kabarkan kembali");
    const q = (await plan.queue(db, today())).find((r) => r.do_ref === b.doId)!;
    expect(q.status).toBe("delayed");

    const c = await seed("c12c", plus(1));
    await save(c.doId, { date: plus(1), driver: null, plate: null }); // no driver yet: saved, not announced
    expect((await plan.tunda(db, { doRef: c.doId, toDate: plus(2), hold: { code: "customer", note: null }, by: BY, now: new Date() })).told).toBe(false);
    await disp.dispatchOnce(deps());
    expect(sentTo(c.phone)).toHaveLength(0);
  });

  it("13 · 'sudah sampai mana?' at each stage: diproses → dijadwalkan keluar → sudah dikirim, truk", async () => {
    const o = await seed("c13", today());
    expect((await reply.statusLines(db, o.so, today())).join("\n")).toContain("sedang kami proses");
    await save(o.doId);
    expect((await reply.statusLines(db, o.so, today())).join("\n")).toContain(`dijadwalkan keluar dari pabrik kami ${formatDateId(today())}`);
    await exit(o.doId);
    expect((await reply.statusLines(db, o.so, today())).join("\n")).toContain(`sudah dikirim ${formatDateId(today())}, truk B 2301 KCN`);
    const notice = reply.customerNotice("Free Antony", "status", await reply.statusLines(db, o.so, today()));
    expect(notice).toContain("hubungi *Free Antony*");
  });

  it("not before: a plan for tomorrow cannot leave; a plan cannot be dated in the past; an out DO cannot be re-planned", async () => {
    const o = await seed("nb", plus(1));
    await save(o.doId, { date: plus(1) });
    await expect(exit(o.doId)).rejects.toThrow(/belum hari ini/);
    await expect(save(o.doId, { date: plus(-1) })).rejects.toThrow();
    const t = await seed("nb2", today());
    await save(t.doId);
    await exit(t.doId);
    await expect(save(t.doId, { date: plus(1) })).rejects.toThrow(/keluar/);
    await expect(exit(t.doId)).rejects.toThrow(/sudah keluar/);
  });

  it("13:00 in plan mode: today's plans not yet out go to the coordination group", async () => {
    await db`update notify_settings set coord_group_jid = ${GROUP}, coord_group_name = 'Koordinasi', dispatch_remind_hour = 0 where id = 1`;
    const a = await seed("r1", today());
    const b = await seed("r2", today());
    await save(a.doId);
    await save(b.doId);
    await exit(b.doId);
    await disp.dispatchOnce(deps({ reminders: true }));
    const g = ch.sent.filter((m) => m.to === GROUP);
    expect(g).toHaveLength(1);
    expect(g[0]!.text).toContain(a.sjNo);
    expect(g[0]!.text).not.toContain(b.sjNo);
  });

  it("13:00 in plan mode without a group: every factory DO not out goes to each number, once; satellite DOs stay out", async () => {
    const N = ["+6281293000001", "+6281293000002"];
    await db`update notify_settings set schedule_source = 'plan', dispatch_remind_numbers = ${N}, dispatch_remind_hour = 0, dispatch_reminded_on = null where id = 1`;
    const a = await seed("n1", today());
    const late = await seed("n2", plus(-2)); // never planned
    const sat = await seed("n3", plus(-2));
    await db`update erp_do_header set no_sj = ${`KP/DO-GB-${P}-n3`} where id = ${sat.doId}`;
    await save(a.doId);
    await disp.dispatchOnce(deps({ reminders: true }));
    await disp.dispatchOnce(deps({ reminders: true }));
    const got = ch.sent.filter((m) => N.includes(m.to));
    expect(got.map((m) => m.to).sort()).toEqual(N);
    for (const m of got) {
      expect(m.text).toContain(a.sjNo);
      expect(m.text).toContain(late.sjNo);
      expect(m.text).not.toContain("DO-GB-");
    }
  });

  it("guards: one PIN each, unique; the PIN names the guard; role PINs", async () => {
    await expect(gate.saveGuard(db, { name: `${P} Lain`, pin: "742913" })).rejects.toThrow();
    await gate.saveGuard(db, { name: `${P} Lain`, pin: "558201" });
    expect((await gate.guardByPin(db, "558201"))?.name).toBe(`${P} Lain`);
    expect(await gate.guardByPin(db, "000000")).toBeNull();
    await gate.setRolePin(db, "sales", "4455");
    expect(await gate.checkRolePin(db, "sales", "4455")).toBe("ok");
    expect(await gate.checkRolePin(db, "sales", "4456")).toBe("wrong");
    await gate.setRolePin(db, "sales", null);
    expect(await gate.checkRolePin(db, "sales", "4455")).toBe("unset");
  });

  it("SPB: received and un-received by accounting", async () => {
    const o = await seed("spb", today());
    await save(o.doId);
    await exit(o.doId);
    await gate.spbReceive(db, o.doId, true, "Finance");
    let l = await gate.spbList(db, today());
    expect(l.receivedToday.map((x) => x.do_ref)).toContain(o.doId);
    expect(l.outstanding.map((x) => x.do_ref)).not.toContain(o.doId);
    await gate.spbReceive(db, o.doId, false, "Finance");
    l = await gate.spbList(db, today());
    expect(l.outstanding.map((x) => x.do_ref)).toContain(o.doId);
  });
  // ── Revised §23 (13 Dec 2026) ───────────────────────────────────────────────

  it("D16 · Perlu dikirim ulang: back to the queue; re-planned → 'Pengiriman ulang … dijadwalkan'; it can leave again", async () => {
    const o = await seed("rs", today());
    await save(o.doId);
    await disp.dispatchOnce(deps());
    await exit(o.doId);
    await disp.dispatchOnce(deps()); // "sedang dikirim" for the first trip
    await expect(plan.markResend(db, { doRef: o.doId, reason: "", by: BY })).rejects.toThrow(/alasan/i);
    await plan.markResend(db, { doRef: o.doId, reason: "ditolak pelanggan (warna salah)", code: "customer", by: BY });
    let q = (await plan.queue(db, today())).find((r) => r.do_ref === o.doId)!;
    expect(q).toMatchObject({ status: "resend", resend_n: 1 });
    // The customer is asked "sudah sampai mana?" in between: in process again.
    expect((await reply.statusLines(db, o.so, today())).join("\n")).toContain("sedang kami proses");

    const before = sentTo(o.phone).length;
    expect((await save(o.doId, { date: plus(1), reason: "kirim ulang" })).told).toBe("scheduled");
    await disp.dispatchOnce(deps());
    const m = sentTo(o.phone);
    expect(m).toHaveLength(before + 1);
    expect(m.at(-1)!.text).toContain(`Pengiriman ulang pesanan *${o.so}* dijadwalkan keluar dari pabrik kami pada ${formatDateId(plus(1))}.`);
    // The same re-send planned again on its date: no second fresh message.
    expect((await save(o.doId, { date: plus(1), driver: `${P} Bowo` })).told).toBeNull();

    await db`update kd_plan set plan_date = ${today()} where do_ref = ${o.doId}`;
    const r = await exit(o.doId);
    expect(r[0]!.notify).toBe(true);
    q = (await plan.queue(db, today())).find((x) => x.do_ref === o.doId)!;
    expect(q.status).toBe("out");
    const feed = await plan.changeFeed(db, 1, true);
    expect(feed.find((f) => f.do_ref === o.doId && f.to_v === "perlu dikirim ulang")?.reason).toBe("ditolak pelanggan (warna salah)");
  });

  it("D17 · app courier: no plate in the plan; the guard must type it; typing it is not a correction", async () => {
    const o = await seed("app", today());
    await save(o.doId, { driver: "Aplikasi2", plate: "B 2309 KCN" });
    const [p] = await db<{ vehicle_plate: string | null }[]>`select vehicle_plate from kd_plan where do_ref = ${o.doId}`;
    expect(p!.vehicle_plate).toBeNull();
    const t = (await gate.gateList(db, today())).find((x) => x.dos.some((d) => d.do_ref === o.doId))!;
    expect(t.driverKind).toBe("app");
    await expect(exit(o.doId)).rejects.toThrow(/no\. polisi/);
    await exit(o.doId, { plate: "B 2310 XYZ" });
    const log = await plan.planLog(db, o.doId);
    expect(log.find((l) => l.field === "plat")).toMatchObject({ from_v: null, to_v: "B 2310 XYZ" });
    // Not in the change feed (feed = changes of a value already planned).
    expect((await plan.changeFeed(db, 1, false)).some((f) => f.do_ref === o.doId && f.field === "plat")).toBe(false);
    await db`delete from kd_drivers where name = 'Aplikasi2'`;
  });

  it("drivers: a usual truck fills the plate; D18: no cost is planned; changes carry a reason into the feed", async () => {
    const d = await plan.ensureDriver(db, `${P} Jainur`, "0812-1111-2222");
    await db`update kd_drivers set default_plate = 'B 2311 KCN', kind = 'hired', vendor = 'CV Maju' where id = ${d.id}`;
    const o = await seed("dp", today());
    await save(o.doId, { driver: `${P} Jainur`, plate: null });
    const [p] = await db<{ vehicle_plate: string | null; biaya: string | null }[]>`select vehicle_plate, biaya::text from kd_plan where do_ref = ${o.doId}`;
    expect(p).toEqual({ vehicle_plate: "B 2311 KCN", biaya: null });
    await save(o.doId, { driver: `${P} Udin`, plate: "B 2301 KCN", reason: "Jainur izin sakit" });
    const f = (await plan.changeFeed(db, 1, true)).filter((x) => x.do_ref === o.doId);
    expect(f.find((x) => x.field === "driver")).toMatchObject({ from_v: `${P} Jainur`, to_v: `${P} Udin`, reason: "Jainur izin sakit" });
    expect(await plan.markSeen(db, f.map((x) => x.id), "Manager")).toBe(f.length);
    expect((await plan.changeFeed(db, 1, true)).some((x) => x.do_ref === o.doId)).toBe(false);
    expect((await plan.changeFeed(db, 1, false)).find((x) => x.do_ref === o.doId && x.field === "driver")?.seen_by).toBe("Manager");
  });

  it("gate: a correction is logged with the guard's reason; one press per truck is one trip with DOs, sheets and m²", async () => {
    const a = await seed("t1", today());
    const b = await seed("t2", today());
    await save(a.doId);
    await save(b.doId);
    await exit([a.doId, b.doId], { plate: "B 2302 KCN", reason: "truk diganti" });
    const log = await plan.planLog(db, a.doId);
    expect(log.find((l) => l.field === "plat")).toMatchObject({ from_v: "B 2301 KCN", to_v: "B 2302 KCN", reason: "truk diganti" });
    const trips = await gate.tripsOn(db, today());
    const mine = trips.filter((t) => t.guard_name === guard.name);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ plate: "B 2302 KCN", driver: `${P} Udin`, n_do: 2, sheets: 0 });
    expect(mine[0]!.dos).toContain(a.sjNo);
    // Undo one DO: the trip keeps the other; undo both: the trip is gone.
    const [dA] = await db<{ id: string }[]>`select id::text from notify_departures where do_id = ${a.doId} and undone_at is null`;
    const [dB] = await db<{ id: string }[]>`select id::text from notify_departures where do_id = ${b.doId} and undone_at is null`;
    await gate.gateUndo(db, dA!.id, guard.name);
    expect((await gate.tripsOn(db, today())).find((t) => t.id === mine[0]!.id)?.n_do).toBe(1);
    await gate.gateUndo(db, dB!.id, guard.name);
    expect((await gate.tripsOn(db, today())).some((t) => t.id === mine[0]!.id)).toBe(false);
  });

  it("SPB: 'SPB dikirim pabrik' by the admin, then received with the receiver's name; counts split", async () => {
    const o = await seed("spb2", today());
    await save(o.doId);
    await exit(o.doId);
    let l = await gate.spbList(db, today());
    const base = l.counts;
    expect(l.outstanding.find((x) => x.do_ref === o.doId)?.sent_from_factory_at).toBeNull();
    expect(await gate.spbSent(db, [o.doId], true, BY)).toBe(1);
    l = await gate.spbList(db, today());
    expect(l.counts.sent).toBe(base.sent + 1);
    expect(l.counts.notSent).toBe(base.notSent - 1);
    expect(l.outstanding.find((x) => x.do_ref === o.doId)?.sent_by).toBe(BY);
    await gate.spbReceive(db, o.doId, true, "Finance", "Bu Sari");
    l = await gate.spbList(db, today());
    expect(l.receivedToday.find((x) => x.do_ref === o.doId)).toMatchObject({ received_by: "Finance", receiver_name: "Bu Sari" });
  });

  it("Prioritas Manager on an unplanned DO; Cek status finds it with the gate exit and the guard", async () => {
    const o = await seed("pr", today());
    await plan.setPriority(db, { doRef: o.doId, on: true, by: "Manager" });
    let q = (await plan.queue(db, today())).find((r) => r.do_ref === o.doId)!;
    expect(q).toMatchObject({ status: "unplanned", priority: true });
    await save(o.doId);
    expect((await gate.gateList(db, today())).flatMap((t) => t.dos).find((d) => d.do_ref === o.doId)?.priority).toBe(true);
    await exit(o.doId);
    const f = await plan.findDo(db, o.sjNo, today());
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ status: "out", out_by: guard.name, customer: "TOKO UJI KONTROL", priority: true });
    expect(await plan.findDo(db, "ab", today())).toEqual([]);
    q = (await plan.queue(db, today())).find((r) => r.do_ref === o.doId)!;
    expect(q.status).toBe("out");
  });

  it("metrics and exports read the same data", async () => {
    const o = await seed("mx", today());
    await save(o.doId);
    await exit(o.doId);
    const m = await rep.metrics(db, plus(-29), today(), today());
    expect(m.onTime.out).toBeGreaterThanOrEqual(1);
    expect(m.onTime.onFirstDate).toBeGreaterThanOrEqual(1);
    expect(m.trips.find((t) => t.k === `${P} Udin`)).toMatchObject({ trips: 1, dos: 1 });
    for (const kind of ["do", "bulanan", "trip"] as const) {
      const x = await rep.exportXlsx(db, kind, today(), today());
      const wb = XLSX.read(x.buf, { type: "buffer" });
      const all = wb.SheetNames.map((n) => XLSX.utils.sheet_to_csv(wb.Sheets[n]!)).join("\n");
      expect(all).toContain(kind === "trip" ? `${P} Udin` : o.sjNo);
      expect(all.toLowerCase()).not.toContain("biaya");
    }
  });

  it("D15 · Excel fallback: Terkirim rows skipped, Diambi = Diambil, no cost planned, the upload is logged", async () => {
    const imp = await import("../src/kontrol/importExcel.js");
    const a = await seed("x1", today());
    const b = await seed("x2", today());
    const ws = XLSX.utils.aoa_to_sheet([
      ["Nama Supir", "Status Pengiriman", "No Sales Order", "Nomor DO", "Qty Lembar", "Biaya Ekspedisi"],
      [`${P} Eka`, "Belum keluar", a.so, a.sjNo, "10", "350000"],
      ["Diambi", "Belum keluar", b.so, b.sjNo, "4", "0"],
      [`${P} Eka`, "Terkirim", "", `0301 A-/${P}`, "3", "0"],
    ]);
    const wbk = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbk, ws, "S");
    const buf = XLSX.write(wbk, { type: "buffer", bookType: "xlsx" }) as Buffer;
    const res = await imp.applyImport(db, buf, today(), BY, new Date(), "rencana.xlsx");
    expect(res.map((r) => r.ok)).toEqual([true, true, false]);
    expect(res[2]!.error).toMatch(/Terkirim/);
    const rows = await db<{ do_ref: string; mode: string; biaya: string | null }[]>`
      select do_ref, mode, biaya::text from kd_plan where do_ref in (${a.doId}, ${b.doId}) order by do_ref`;
    expect(rows.map((r) => [r.mode, r.biaya])).toEqual([["antar", null], ["diambil", null]]);
    const log = await imp.importLog(db, 1);
    expect(log.find((l) => l.by_name === BY)).toMatchObject({ file_name: "rencana.xlsx", rows_read: 3, rows_ok: 2 });
  });

  // ── §23.14 (WP-9i) ──────────────────────────────────────────────────────────

  it("C1 · Tunda needs a category (lainnya needs a note); the reason shows on the queue, gate, Cek status, metrics and export, never to the customer", async () => {
    const a = await seed("h1", today());
    await save(a.doId);
    await disp.dispatchOnce(deps());
    const tundaTo = (hold: unknown, toDate = plus(1)) => plan.tunda(db, { doRef: a.doId, toDate, hold: hold as never, by: BY, now: new Date() });
    await expect(tundaTo({ code: "stok", note: null }, today())).rejects.toThrow(/sama dengan rencana/);
    await expect(tundaTo(undefined)).rejects.toThrow(/alasan tertunda/i);
    await expect(tundaTo({ code: "lain", note: "" })).rejects.toThrow(/lainnya/i);
    await tundaTo({ code: "lain", note: "forklift rusak" });
    const q = (await plan.queue(db, today())).find((r) => r.do_ref === a.doId)!;
    expect(q).toMatchObject({ hold_reason: "lain", hold_note: "forklift rusak" });
    await db`update kd_plan set plan_date = ${plus(-1)} where do_ref = ${a.doId}`; // now "pendingan" at the gate
    const g = (await gate.gateList(db, today())).flatMap((t) => t.dos).find((d) => d.do_ref === a.doId)!;
    expect(g).toMatchObject({ hold_reason: "lain", hold_note: "forklift rusak" });
    expect((await plan.findDo(db, a.sjNo, today()))[0]).toMatchObject({ hold_reason: "lain" });
    expect((await plan.planLog(db, a.doId)).find((l) => l.field === "tanggal")).toMatchObject({ hold_reason: "lain", reason: "Kendala lainnya: forklift rusak" });
    await disp.dispatchOnce(deps());
    expect(sentTo(a.phone).some((m) => /forklift|lainnya|rework/i.test(m.text))).toBe(false);

    // Optional on a DO waiting in the queue; null clears it.
    const b = await seed("h2", plus(-2));
    await plan.setHold(db, { doRef: b.doId, code: "stok", note: null, by: BY });
    expect((await plan.queue(db, today())).find((r) => r.do_ref === b.doId)).toMatchObject({ status: "unplanned", hold_reason: "stok" });
    await expect(plan.setHold(db, { doRef: b.doId, code: "lain", note: null, by: BY })).rejects.toThrow(/lainnya/i);
    await plan.setHold(db, { doRef: b.doId, code: null, note: null, by: BY });
    expect((await plan.queue(db, today())).find((r) => r.do_ref === b.doId)?.hold_reason).toBeNull();

    const m = await rep.metrics(db, today(), today(), today());
    expect(m.holds.byCategory.find((c) => c.code === "lain")).toMatchObject({ label: "Kendala lainnya" });
    expect(m.holds.byCategory.find((c) => c.code === "lain")!.dos).toBeGreaterThanOrEqual(1);
    expect(m.holds.byCustomer.some((c) => c.customer === "TOKO UJI KONTROL")).toBe(true);
    const x = await rep.exportXlsx(db, "do", plus(-1), today());
    const wb = XLSX.read(x.buf, { type: "buffer" });
    expect(XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]!]!)).toContain("Kendala lainnya: forklift rusak");
  });

  it("C2 · the admin and the manager each mark the change feed seen; one does not clear the other", async () => {
    const o = await seed("sn", today());
    await save(o.doId);
    await save(o.doId, { driver: `${P} Bowo`, reason: "Udin cuti" });
    const mine = (f: { do_ref: string }[]) => f.filter((x) => x.do_ref === o.doId);
    expect(mine(await plan.changeFeed(db, 1, true, "admin"))).toHaveLength(1);
    expect(mine(await plan.changeFeed(db, 1, true, "manager"))).toHaveLength(1);
    expect(await plan.markSeen(db, "all", "Admin Gudang", "admin")).toBeGreaterThanOrEqual(1);
    expect(mine(await plan.changeFeed(db, 1, true, "admin"))).toHaveLength(0);
    expect(mine(await plan.changeFeed(db, 1, true, "manager"))).toHaveLength(1);
    const ids = mine(await plan.changeFeed(db, 1, true, "manager")).map((x) => x.id);
    expect(await plan.markSeen(db, ids, "Pak Manager", "manager")).toBe(1);
    expect(mine(await plan.changeFeed(db, 1, true, "manager"))).toHaveLength(0);
    const all = mine(await plan.changeFeed(db, 1, false, "manager"));
    expect(all[0]).toMatchObject({ seen_by: "Pak Manager" });
    expect(mine(await plan.changeFeed(db, 1, false, "admin"))[0]).toMatchObject({ seen_by: "Admin Gudang" });
  });

  it("C3 · Barang kembali: the guard marks a DO that went out yesterday; no message; planned again → 'Pengiriman ulang'", async () => {
    const routes = await import("../src/routes/kontrol.js");
    routes.resetKontrolLockout();
    const app = Fastify();
    await routes.kontrolRoutes(app);
    const pin = { "x-kd-pin": "742913" };
    const o = await seed("bk", today());
    await save(o.doId);
    await disp.dispatchOnce(deps());
    await exit(o.doId);
    await disp.dispatchOnce(deps());
    await db`update kd_plan set out_at = out_at - interval '1 day' where do_ref = ${o.doId}`;
    const before = sentTo(o.phone).length;

    const found = await app.inject({ method: "GET", url: `/api/kd/gate/returns?q=${encodeURIComponent("B2301KCN")}`, headers: pin });
    expect(found.json().rows.map((r: { do_ref: string }) => r.do_ref)).toContain(o.doId);
    expect((await app.inject({ method: "GET", url: "/api/kd/gate/returns?q=x", headers: { "x-kd-pin": "000000" } })).statusCode).toBe(401);
    routes.resetKontrolLockout();
    const mark = (body: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/kd/resend", headers: pin, payload: { doRef: o.doId, ...body } });
    expect((await mark({ reason: "ditolak, panel tergores" })).statusCode).toBe(400);
    expect((await mark({ holdCode: "rework" })).statusCode).toBe(400);
    const ok = await mark({ reason: "ditolak, panel tergores", holdCode: "rework" });
    expect(ok.json()).toMatchObject({ ok: true, wasOut: true });

    expect((await plan.queue(db, today())).find((r) => r.do_ref === o.doId)).toMatchObject({ status: "resend", resend_n: 1, hold_reason: "rework" });
    const f = (await plan.changeFeed(db, 1, true, "admin")).find((x) => x.do_ref === o.doId && x.to_v === "perlu dikirim ulang")!;
    expect(f).toMatchObject({ source: "gate", by_name: guard.name, reason: "ditolak, panel tergores", hold_reason: "rework" });
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone)).toHaveLength(before);

    expect((await save(o.doId, { date: plus(1) })).told).toBe("scheduled");
    await disp.dispatchOnce(deps());
    expect(sentTo(o.phone).at(-1)!.text).toContain(`Pengiriman ulang pesanan *${o.so}*`);

    // A DO on today's list that will not leave: back to the queue, no "pengiriman ulang" later.
    const t = await seed("bt", today());
    await save(t.doId);
    await expect(plan.markResend(db, { doRef: t.doId, reason: "palet rusak", code: "stok", by: BY })).rejects.toThrow(/sudah keluar/);
    const r2 = await app.inject({ method: "POST", url: "/api/kd/resend", headers: pin, payload: { doRef: t.doId, reason: "palet rusak", holdCode: "stok" } });
    expect(r2.json()).toMatchObject({ ok: true, wasOut: false });
    expect((await plan.queue(db, today())).find((r) => r.do_ref === t.doId)).toMatchObject({ status: "resend", resend_n: 0 });
    expect((await gate.gateList(db, today())).flatMap((x) => x.dos).some((d) => d.do_ref === t.doId)).toBe(false);
    await app.close();
  });

  it("gate: whoever presses Keluar types their own PIN; the exit is theirs, with the device and what left with it", async () => {
    const routes = await import("../src/routes/kontrol.js");
    routes.resetKontrolLockout();
    const app = Fastify();
    await routes.kontrolRoutes(app);
    const other = await gate.saveGuard(db, { name: `${P} Rudi`, pin: "556677" });
    const a = await seed("pa", today());
    const b = await seed("pb", today());
    await save(a.doId);
    await save(b.doId);
    const ids = [await planId(a.doId), await planId(b.doId)];
    // The page is open under the first guard's PIN (a shared phone); someone else presses.
    const press = (pin?: string) => app.inject({
      method: "POST", url: "/api/kd/gate/exit",
      headers: { "x-kd-pin": "742913", "x-kd-device": "HP-GATE1", "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/131.0" },
      payload: { planIds: ids, ...(pin === undefined ? {} : { pin }) },
    });
    expect((await press()).statusCode).toBe(400);
    const wrong = await press("000000");
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toMatch(/ketik salah/);
    routes.resetKontrolLockout();
    const ok = await press("556677");
    expect(ok.json()).toMatchObject({ ok: true, guard: `${P} Rudi` });
    expect((await plan.queue(db, today())).find((r) => r.do_ref === a.doId)).toMatchObject({ status: "out", out_by: `${P} Rudi` });
    const ex = await gate.exitsOf(db, a.doId);
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ by_name: `${P} Rudi`, device_id: "HP-GATE1", with_dos: b.sjNo, undone_at: null });
    expect(ex[0]!.user_agent).toContain("Android");
    expect((await plan.planLog(db, a.doId)).find((l) => l.to_v === "out")).toMatchObject({ by_name: `${P} Rudi`, source: "gate" });
    expect(other.id).toBeTruthy();
    await app.close();
  });

  it("manual DOs saved 1,000 times too big are corrected once, with their trip", async () => {
    const { applyManualM2Fix } = await import("../src/db/migrateKontrol.js");
    const { doRef } = await plan.addManualDo(db, { noDo: `TS-${P}-m2`, soNo: null, customer: null, phone: null, address: null, items: null, sheets: 5, m2: 14.884, by: BY });
    await db`update kd_manual_do set m2 = 14884 where id = ${doRef.slice(2)}`; // as the old import saved it
    await save(doRef);
    await exit(doRef);
    const fix = `test-${P}-m2-${Date.now()}`;
    expect(await applyManualM2Fix(db, fix)).toContain(`TS-${P}-m2`);
    const [m] = await db<{ m2: number }[]>`select m2::float8 as m2 from kd_manual_do where id = ${doRef.slice(2)}`;
    expect(m!.m2).toBeCloseTo(14.884, 3);
    const [t] = await db<{ m2: number }[]>`select t.m2::float8 as m2 from kd_trips t join notify_departures x on x.trip_id = t.id where x.do_id = ${doRef}`;
    expect(t!.m2).toBeCloseTo(14.884, 2);
    expect(await applyManualM2Fix(db, fix)).toBeNull();
    await db`delete from kd_data_fixes where id = ${fix}`;
  });

  it("driver cleanup (D19): marked names go once; unused ones are deleted, used ones deactivated; others untouched", async () => {
    const { applyDriverCleanup } = await import("../src/db/migrateKontrol.js");
    await plan.ensureDriver(db, `${P} Sasro  Pickup`, null); // typo, never used
    await plan.ensureDriver(db, `${P} Juhandi`, null); // used on a plan
    await plan.ensureDriver(db, `${P} Rendi`, null); // kept
    const o = await seed("dc", today());
    await save(o.doId, { driver: `${P} Juhandi` });
    const fix = `test-${P}-${Date.now()}`;
    const names = [`${P} sasro pickup`, `${P} Juhandi`, `${P} Nobody`];
    const r = await applyDriverCleanup(db, fix, names);
    expect(r).toEqual({ deleted: [`${P} Sasro Pickup`], deactivated: [`${P} Juhandi`] }); // matched ignoring case and spacing
    const left = await db<{ name: string; active: boolean }[]>`select name, active from kd_drivers where name like ${`${P}%`} order by name`;
    expect(left.map((d) => [d.name, d.active])).toEqual([[`${P} Juhandi`, false], [`${P} Rendi`, true]]);
    expect((await plan.queue(db, today())).find((q) => q.do_ref === o.doId)?.driver_name).toBe(`${P} Juhandi`); // history kept
    const [rec] = await db<{ detail: { notFound: string[] } }[]>`select detail from kd_data_fixes where id = ${fix}`;
    expect(rec!.detail.notFound).toEqual([`${P} Nobody`]);
    expect(await applyDriverCleanup(db, fix, names)).toBeNull(); // once
    await db`delete from kd_data_fixes where id = ${fix}`;
  });

  it("queue start date: old untouched DOs (the old Kontrol DO's) leave the queue; touched or newly created ones stay", async () => {
    const old = await seed("q1", plus(-3));
    await db`update erp_do_header set do_created_at = now() - interval '5 days' where id = ${old.doId}`;
    const late = await seed("q2", plus(-3)); // dated earlier but created today: a new DO
    const planned = await seed("q3", plus(-3));
    await db`update erp_do_header set do_created_at = now() - interval '5 days' where id = ${planned.doId}`;
    await plan.setPriority(db, { doRef: planned.doId, on: true, by: BY });
    const refs = async () => (await plan.queue(db, today())).map((r) => r.do_ref);
    expect(await refs()).toEqual(expect.arrayContaining([old.doId, late.doId, planned.doId]));
    await plan.setQueueSince(db, today());
    const q = await refs();
    expect(q).not.toContain(old.doId);
    expect(q).toEqual(expect.arrayContaining([late.doId, planned.doId]));
    expect(await plan.hiddenByQueueSince(db, today())).toMatchObject({ since: today() });
    expect((await plan.hiddenByQueueSince(db, today())).n).toBeGreaterThanOrEqual(1);
    expect((await plan.findDo(db, old.sjNo, today())).map((r) => r.do_ref)).toContain(old.doId);
    await expect(plan.setQueueSince(db, "14-12-2026")).rejects.toThrow(/YYYY-MM-DD/);
    await plan.setQueueSince(db, null);
    expect(await refs()).toContain(old.doId);
  });

  it("C1 · Excel fallback maps 'Pending karena proses rework' to rework", async () => {
    const imp = await import("../src/kontrol/importExcel.js");
    const a = await seed("xr", today());
    const ws = XLSX.utils.aoa_to_sheet([
      ["Nama Supir", "No Sales Order", "Nomor DO", "Keterangan"],
      [`${P} Eka`, a.so, a.sjNo, "Pending karena proses rework"],
    ]);
    const wbk = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbk, ws, "S");
    const res = await imp.applyImport(db, XLSX.write(wbk, { type: "buffer", bookType: "xlsx" }) as Buffer, today(), BY, new Date(), "x.xlsx");
    expect(res[0]!.ok).toBe(true);
    const [p] = await db<{ hold_reason: string | null; hold_note: string | null }[]>`select hold_reason, hold_note from kd_plan where do_ref = ${a.doId}`;
    expect(p).toEqual({ hold_reason: "rework", hold_note: "Pending karena proses rework" });
    expect((await plan.planLog(db, a.doId)).find((l) => l.field === "alasan")).toMatchObject({ source: "excel", hold_reason: "rework" });
  });
});
