/**
 * Kontrol DO in LeadScout (PRD §23). One page, /kontrol-do, with a view per
 * role; each view has its own PIN until LeadScout 2.0 auth (Phase A):
 *
 *   admin       Rencana Kirim: plan, drivers/trucks, manual DOs, Excel import
 *   manager     Dashboard: counters, queue, per driver, HO actions; guards
 *   sales       DO Harian: the queue, driver and driver changes
 *   accounting  SPB: returned delivery receipts
 *   gate        Gerbang: per-guard PIN (D14), Keluar (D13)
 *
 * The page sends `x-kd-role` + `x-kd-pin` (gate: `x-kd-pin` only, the guard's
 * own PIN). The /notify admin token (`x-notify-token`) opens every view.
 * Writes record `x-kd-actor`, the name typed once on the device (the gate
 * records the guard). 8 wrong PINs per IP in 10 minutes lock that IP out.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { normalizeNumber } from "@kencana/core";
import { config } from "../config.js";
import { getSql } from "../db/client.js";
import { DispatchError } from "../notify/dispatch.js";
import { holdFor, wibDate } from "../notify/rules.js";
import {
  checkRolePin, exitsOf, gateExit, gateList, gateUndo, guardByPin, listGuards, returnable, ROLES, rolesSet, saveGuard, setRolePin, spbList, spbReceive,
  spbSent, tripsOn, type Guard, type Role,
} from "../kontrol/gate.js";
import { applyImport, importLog, previewImport } from "../kontrol/importExcel.js";
import {
  addManualDo, cancelPlan, changeFeed, DRIVER_KINDS, drivers, ensureDriver, findDo, HOLD_REASONS, markResend, markSeen, MODES, planLog, queue,
  hiddenByQueueSince, savePlan, setHold, setPriority, setQueueSince, tunda, vehicles, type ChangeSource, type DriverKind, type FeedRole, type PlanMode,
} from "../kontrol/plan.js";
import { exportXlsx, metrics, type ExportKind } from "../kontrol/reports.js";
import { addDaysIso } from "../notify/messages.js";
import { normalizePlate } from "../notify/factory.js";

const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 8;
const fails = new Map<string, number[]>();
const ISO = /^\d{4}-\d{2}-\d{2}$/;

function recent(ip: string): number[] {
  const cutoff = Date.now() - WINDOW_MS;
  const list = (fails.get(ip) ?? []).filter((t) => t > cutoff);
  if (list.length) fails.set(ip, list);
  else fails.delete(ip);
  return list;
}

/** Test hook. */
export function resetKontrolLockout(): void {
  fails.clear();
}

const hdr = (req: FastifyRequest, k: string) => {
  const v = req.headers[k];
  return typeof v === "string" ? v.trim() : undefined;
};

function masterToken(req: FastifyRequest): boolean {
  const t = config.notify.adminToken;
  return Boolean(t) && hdr(req, "x-notify-token") === t;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function role(db: any, req: FastifyRequest, reply: FastifyReply, allowed: Role[]): Promise<Role | "master" | null> {
  if (masterToken(req)) return "master";
  const ip = req.ip;
  if (recent(ip).length >= MAX_FAILS) {
    void reply.code(429).send({ error: "Terlalu banyak PIN salah. Coba lagi 10 menit lagi." });
    return null;
  }
  const r = hdr(req, "x-kd-role") as Role | undefined;
  if (!r || !(ROLES as readonly string[]).includes(r) || !allowed.includes(r)) {
    void reply.code(403).send({ error: "Halaman ini tidak untuk peran tersebut." });
    return null;
  }
  const res = await checkRolePin(db, r, hdr(req, "x-kd-pin"));
  if (res === "ok") return r;
  if (res === "unset") {
    void reply.code(403).send({ error: "PIN halaman ini belum diatur. Minta admin mengisinya di Kabar Pesanan → Konfigurasi." });
    return null;
  }
  fails.set(ip, [...recent(ip), Date.now()]);
  void reply.code(401).send({ error: "PIN salah." });
  return null;
}

async function guard(db: any, req: FastifyRequest, reply: FastifyReply): Promise<Guard | null> {
  const ip = req.ip;
  if (recent(ip).length >= MAX_FAILS) {
    void reply.code(429).send({ error: "Terlalu banyak PIN salah. Coba lagi 10 menit lagi." });
    return null;
  }
  const g = await guardByPin(db, hdr(req, "x-kd-pin"));
  if (g) return g;
  const [row] = await db<{ n: number }[]>`select count(*)::int as n from kd_guards where active`;
  if (!row?.n) {
    void reply.code(403).send({ error: "Belum ada satpam terdaftar. Manager menambahkannya di Kontrol DO → Dashboard → Satpam." });
    return null;
  }
  fails.set(ip, [...recent(ip), Date.now()]);
  void reply.code(401).send({ error: "PIN salah." });
  return null;
}

const actor = (req: FastifyRequest) => hdr(req, "x-kd-actor")?.slice(0, 60) || null;

function needActor(req: FastifyRequest, reply: FastifyReply): string | null {
  const a = actor(req);
  if (!a) void reply.code(400).send({ error: "Isi nama Anda dulu." });
  return a;
}

/** Runs fn; a DispatchError becomes the HTTP error and `reply.sent` is set. */
async function run<T>(reply: FastifyReply, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DispatchError) {
      void reply.code(err.statusCode).send({ error: err.message });
      return undefined;
    }
    throw err;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : null);

/**
 * Which reader of the change feed this is (§23.14 C2). The master token reads
 * as the view that sent it (x-kd-role), the admin by default.
 */
function feedRole(r: Role | "master", req: FastifyRequest): FeedRole {
  if (r === "manager" || r === "admin") return r;
  return hdr(req, "x-kd-role") === "manager" ? "manager" : "admin";
}
const sourceOf = (r: Role | "master", req: FastifyRequest): ChangeSource => feedRole(r, req);
const numOrNull = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));

export async function kontrolRoutes(app: FastifyInstance): Promise<void> {
  const db0 = () => getSql();

  /** Which PINs are set (no secrets), for the login screen. */
  app.get("/api/kd/status", async (_req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const [row] = await db<{ n: number }[]>`select count(*)::int as n from kd_guards where active`;
    return { roles: await rolesSet(db), guards: row?.n ?? 0, today: wibDate(new Date()), mode: config.notify.live, holdReasons: HOLD_REASONS };
  });

  app.get("/api/kd/queue", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager", "sales"]))) return;
    const today = wibDate(new Date());
    const q = str((req.query as { date?: unknown }).date);
    const date = q && ISO.test(q) ? q : today;
    const [rows, d, v, hidden] = await Promise.all([queue(db, date), drivers(db), vehicles(db), hiddenByQueueSince(db, date)]);
    return { date, today, mode: config.notify.live, rows, drivers: d, vehicles: v, hidden };
  });

  /** The queue's start date (manager): older untouched DOs belong to the old Kontrol DO. */
  app.post("/api/kd/queue-since", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["manager"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const v = (req.body as Record<string, unknown> | null)?.["date"];
    const date = v == null || v === "" ? null : str(v);
    await run(reply, () => setQueueSince(db, date));
    if (!reply.sent) {
      req.log.info({ by, date }, "kontrol: queue start date changed");
      return { ok: true, since: date };
    }
  });

  app.get("/api/kd/log", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager", "sales"]))) return;
    const doRef = str((req.query as { doRef?: unknown }).doRef);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    const [log, exits] = await Promise.all([planLog(db, doRef), exitsOf(db, doRef)]);
    return { log, exits };
  });

  // ── Admin: plan ────────────────────────────────────────────────────────────

  app.post("/api/kd/plan", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const refs = Array.isArray(b["doRefs"]) ? (b["doRefs"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
    if (typeof b["doRef"] === "string") refs.push(b["doRef"]);
    if (!refs.length || refs.length > 100) return reply.code(400).send({ error: "Pilih 1–100 DO." });
    const mode = str(b["mode"]) as PlanMode | null;
    if (!mode || !MODES.includes(mode)) return reply.code(400).send({ error: "Cara kirim harus antar, diambil, atau ekspedisi." });
    const now = new Date();
    const results = [];
    for (const doRef of [...new Set(refs)]) {
      try {
        const r = await savePlan(db, {
          doRef, date: str(b["date"]) ?? "", mode, driver: str(b["driver"]), driverPhone: str(b["driverPhone"]),
          plate: str(b["plate"]), trip: numOrNull(b["trip"]), ekspedisiName: str(b["ekspedisiName"]),
          ekspedisiContact: str(b["ekspedisiContact"]), note: str(b["note"]), reason: str(b["reason"]), by, now,
        });
        results.push({ doRef, ok: true, told: r.told });
      } catch (err) {
        if (!(err instanceof DispatchError)) throw err;
        results.push({ doRef, ok: false, error: err.message });
      }
    }
    req.log.info({ actor: by, n: refs.length, ok: results.filter((r) => r.ok).length }, "kontrol: plan saved");
    return { results };
  });

  app.post("/api/kd/manual", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await run(reply, () =>
      addManualDo(db, {
        noDo: str(b["noDo"]) ?? "", soNo: str(b["soNo"]), customer: str(b["customer"]), phone: str(b["phone"]),
        address: str(b["address"]), items: str(b["items"]), sheets: numOrNull(b["sheets"]), m2: numOrNull(b["m2"]), by,
      }),
    );
    if (r) return { ok: true, ...r };
  });

  app.post("/api/kd/drivers", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager"]))) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = str(b["name"])?.trim();
    if (!name) return reply.code(400).send({ error: "Nama driver wajib." });
    const raw = str(b["phone"])?.trim() ?? null;
    const phone = raw ? normalizeNumber(raw) : null;
    if (raw && !phone) return reply.code(400).send({ error: `${raw} bukan nomor HP Indonesia yang valid.` });
    const kind = str(b["kind"]) as DriverKind | null;
    if (kind && !DRIVER_KINDS.includes(kind)) return reply.code(400).send({ error: "Jenis driver: inhouse, hired, atau app." });
    let plate: string | null | undefined;
    if (b["defaultPlate"] !== undefined) {
      const rawPlate = str(b["defaultPlate"])?.trim() || null;
      plate = rawPlate ? normalizePlate(rawPlate) : null;
      if (rawPlate && !plate) return reply.code(400).send({ error: `No. polisi "${rawPlate}" tidak dikenali. Contoh: B 9012 KCN.` });
    }
    const d = await ensureDriver(db, name, null);
    if (raw !== null) await db`update kd_drivers set phone_e164 = ${phone} where id = ${d.id}`;
    if (kind) await db`update kd_drivers set kind = ${kind}, default_plate = case when ${kind} = 'app' then null else default_plate end where id = ${d.id}`;
    if (plate !== undefined && kind !== "app") await db`update kd_drivers set default_plate = ${plate} where id = ${d.id}`;
    if (b["vendor"] !== undefined) await db`update kd_drivers set vendor = ${str(b["vendor"])?.trim().slice(0, 80) || null} where id = ${d.id}`;
    if (typeof b["active"] === "boolean") await db`update kd_drivers set active = ${b["active"]} where id = ${d.id}`;
    return { ok: true, drivers: await drivers(db) };
  });

  app.post("/api/kd/vehicles", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager"]))) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const plate = normalizePlate(str(b["plate"]));
    if (!plate) return reply.code(400).send({ error: "No. polisi tidak dikenali. Contoh: B 9012 KCN." });
    const owner = b["owner"] === "hired" ? "hired" : "own";
    await db`
      insert into kd_vehicles (plate, owner, note, active) values (${plate}, ${owner}, ${str(b["note"])}, ${b["active"] !== false})
      on conflict (plate) do update set owner = excluded.owner, note = coalesce(excluded.note, kd_vehicles.note), active = excluded.active`;
    return { ok: true, vehicles: await vehicles(db) };
  });

  app.post("/api/kd/import", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const q = req.query as { date?: string; apply?: string };
    const file = await req.file();
    if (!file) return reply.code(400).send({ error: "Pilih file Excel." });
    const buf = await file.toBuffer();
    if (q.apply === "1") {
      const date = q.date && ISO.test(q.date) ? q.date : null;
      if (!date) return reply.code(400).send({ error: "Pilih tanggal rencana." });
      const results = await run(reply, () => applyImport(db, buf, date, by, new Date(), file.filename ?? null));
      if (!results) return;
      req.log.info({ actor: by, date, n: results.length, ok: results.filter((r) => r.ok).length }, "kontrol: excel imported");
      return { results };
    }
    const preview = await run(reply, () => previewImport(db, buf));
    if (preview) return preview;
  });

  // ── HO actions (Dashboard) ────────────────────────────────────────────────

  app.post("/api/kd/tunda", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const who = await role(db, req, reply, ["manager", "admin"]);
    if (!who) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const doRef = str(b["doRef"]);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    const date = b["date"] == null || b["date"] === "" ? null : str(b["date"]);
    // §23.14 C1: Tunda needs a category (and a note for "lain").
    const hold = { code: str(b["holdCode"]) as never, note: str(b["holdNote"]) };
    const r = await run(reply, () => tunda(db, { doRef, toDate: date, hold, by, source: sourceOf(who, req), now: new Date() }));
    if (r) return { ok: true, ...r };
  });

  app.post("/api/kd/kirim-sekarang", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["manager", "admin"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const doRef = str((req.body as Record<string, unknown> | null)?.["doRef"]);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    const [p] = await db<{ mode: PlanMode; driver_name: string | null; driver_phone: string | null; vehicle_plate: string | null; trip: number;
      ekspedisi_name: string | null; ekspedisi_contact: string | null; note: string | null }[]>`
      select mode, driver_name, driver_phone, vehicle_plate, trip, ekspedisi_name, ekspedisi_contact, note
        from kd_plan where do_ref = ${doRef} and status <> 'unplanned'`;
    if (!p) return reply.code(409).send({ error: "Rencanakan dulu (driver / diambil / ekspedisi) di Rencana Kirim." });
    const now = new Date();
    const r = await run(reply, () =>
      savePlan(db, {
        doRef, date: wibDate(now), mode: p.mode, driver: p.driver_name, driverPhone: p.driver_phone, plate: p.vehicle_plate,
        trip: p.trip, ekspedisiName: p.ekspedisi_name, ekspedisiContact: p.ekspedisi_contact,
        note: p.note, reason: "Kirim hari ini (HO)", by, now,
      }),
    );
    if (r) return { ok: true, ...r };
  });

  app.post("/api/kd/batal", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["manager", "admin"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const doRef = str(b["doRef"]);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    await run(reply, () => cancelPlan(db, { doRef, reason: str(b["reason"]), by }));
    if (!reply.sent) return { ok: true };
  });

  app.get("/api/kd/guards", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["manager"]))) return;
    return { guards: await listGuards(db) };
  });

  app.post("/api/kd/guards", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["manager"]))) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await run(reply, () =>
      saveGuard(db, {
        id: str(b["id"]), name: str(b["name"]) ?? "", pin: str(b["pin"])?.trim() || null,
        active: typeof b["active"] === "boolean" ? b["active"] : true,
      }),
    );
    if (r) {
      req.log.info({ actor: actor(req), guardId: r.id }, "kontrol: guard saved");
      return { ok: true, guards: await listGuards(db) };
    }
  });

  /** Page PINs, from /notify → Konfigurasi (admin token only). */
  app.put("/api/kd/access", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!masterToken(req) && config.notify.adminToken) return reply.code(401).send({ error: "Token admin Kabar Pesanan salah atau belum diisi." });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = str(b["role"]) as Role | null;
    if (!r || !(ROLES as readonly string[]).includes(r)) return reply.code(400).send({ error: "role tidak dikenal." });
    const pin = b["pin"] === null || b["pin"] === "" ? null : str(b["pin"]);
    await run(reply, () => setRolePin(db, r, pin));
    if (!reply.sent) {
      req.log.info({ role: r, cleared: pin === null }, "kontrol: page PIN changed");
      return { roles: await rolesSet(db) };
    }
  });

  /**
   * "Perlu dikirim ulang" (D16) with a category (§23.14 C1). Admin and manager
   * mark a DO that went out; the gate (guard PIN, no x-kd-role) also marks a DO
   * on today's list that will not leave (C3, "Barang kembali").
   */
  app.post("/api/kd/resend", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    let by: string | null;
    let source: ChangeSource;
    if (!masterToken(req) && !hdr(req, "x-kd-role")) {
      const g = await guard(db, req, reply);
      if (!g) return;
      by = g.name;
      source = "gate";
    } else {
      const who = await role(db, req, reply, ["admin", "manager"]);
      if (!who) return;
      by = needActor(req, reply);
      if (!by) return;
      source = sourceOf(who, req);
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    const doRef = str(b["doRef"]);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    const r = await run(reply, () =>
      markResend(db, { doRef, reason: str(b["reason"]), code: b["holdCode"], by: by!, source, allowNotOut: source === "gate" }),
    );
    if (r) {
      if (source === "gate") req.log.info({ guard: by, doRef, wasOut: r.wasOut }, "kontrol: gate marked perlu dikirim ulang");
      return { ok: true, ...r };
    }
  });

  /** §23.14 C1, optional: why a DO in the queue is late (null clears). */
  app.post("/api/kd/hold", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const who = await role(db, req, reply, ["manager", "admin"]);
    if (!who) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const doRef = str(b["doRef"]);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    await run(reply, () => setHold(db, { doRef, code: b["holdCode"] ?? null, note: b["holdNote"], by, source: sourceOf(who, req) }));
    if (!reply.sent) return { ok: true };
  });

  /** "Prioritas Manager". */
  app.post("/api/kd/priority", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["manager"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const doRef = str(b["doRef"]);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    await run(reply, () => setPriority(db, { doRef, on: b["on"] !== false, by }));
    if (!reply.sent) return { ok: true };
  });

  /** "Perubahan Pengiriman Terbaru": the full list, never cut off. */
  app.get("/api/kd/feed", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const who = await role(db, req, reply, ["admin", "manager"]);
    if (!who) return;
    const q = req.query as { days?: string; all?: string };
    const days = Math.min(Math.max(Number(q.days) || 7, 1), 90);
    return { feed: await changeFeed(db, days, q.all !== "1", feedRole(who, req)) };
  });

  app.post("/api/kd/feed/seen", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const who = await role(db, req, reply, ["admin", "manager"]);
    if (!who) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ids = b["all"] === true ? "all" : Array.isArray(b["ids"]) ? (b["ids"] as unknown[]).map(String) : [];
    return { ok: true, n: await markSeen(db, ids, by, feedRole(who, req)) };
  });

  /** "Cek status DO": any DO by DO, SO, customer or driver. */
  app.get("/api/kd/find", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager", "sales"]))) return;
    const q = str((req.query as { q?: unknown }).q) ?? "";
    return { rows: await findDo(db, q, wibDate(new Date())) };
  });

  /** The dashboard's extras: today's gate activity, SPB counts, Excel fallbacks, unseen changes. */
  app.get("/api/kd/dash", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const who = await role(db, req, reply, ["manager", "admin"]);
    if (!who) return;
    const today = wibDate(new Date());
    const q = str((req.query as { date?: unknown }).date);
    const date = q && ISO.test(q) ? q : today;
    const [trips, spb, imports, feed] = await Promise.all([
      tripsOn(db, date), spbList(db, today), importLog(db, 30), changeFeed(db, 7, true, feedRole(who, req)),
    ]);
    return { date, trips, spb: { counts: spb.counts, outstanding: spb.outstanding }, imports, feed };
  });

  app.get("/api/kd/metrics", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["manager"]))) return;
    const today = wibDate(new Date());
    const q = req.query as { from?: string; to?: string };
    const to = q.to && ISO.test(q.to) ? q.to : today;
    const from = q.from && ISO.test(q.from) && q.from <= to ? q.from : addDaysIso(to, -29);
    return metrics(db, from, to, today);
  });

  /** Excel exports: do (DO list), bulanan (Rekap DO Bulanan), trip (Rekap trip per supir/vendor, without costs). */
  app.get("/api/kd/export", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin", "manager"]))) return;
    const q = req.query as { kind?: string; from?: string; to?: string };
    const kind = (["do", "bulanan", "trip"].includes(q.kind ?? "") ? q.kind : "do") as ExportKind;
    const today = wibDate(new Date());
    const to = q.to && ISO.test(q.to) ? q.to : today;
    const from = q.from && ISO.test(q.from) && q.from <= to ? q.from : to;
    if (addDaysIso(from, 92) < to) return reply.code(400).send({ error: "Rentang paling lama 3 bulan." });
    const { file, buf } = await exportXlsx(db, kind, from, to);
    return reply
      .header("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .header("content-disposition", `attachment; filename="${file}"`)
      .header("cache-control", "no-store")
      .send(buf);
  });

  // ── Accounting: SPB ────────────────────────────────────────────────────────

  app.get("/api/kd/spb", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["accounting", "manager", "admin"]))) return;
    const today = wibDate(new Date());
    return { today, ...(await spbList(db, today)) };
  });

  /** The admin hands the paper SPBs to the office: "SPB dikirim pabrik". */
  app.post("/api/kd/spb/sent", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["admin"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const refs = Array.isArray(b["doRefs"]) ? (b["doRefs"] as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 300) : [];
    const n = await run(reply, () => spbSent(db, refs, b["sent"] !== false, by));
    if (n !== undefined) return { ok: true, n };
  });

  app.post("/api/kd/spb", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await role(db, req, reply, ["accounting"]))) return;
    const by = needActor(req, reply);
    if (!by) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const doRef = str(b["doRef"]);
    if (!doRef) return reply.code(400).send({ error: "doRef wajib." });
    await run(reply, () => spbReceive(db, doRef, b["received"] !== false, by, str(b["receiverName"])));
    if (!reply.sent) return { ok: true };
  });

  // ── Gate ───────────────────────────────────────────────────────────────────

  app.get("/api/kd/gate", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const g = await guard(db, req, reply);
    if (!g) return;
    const today = wibDate(new Date());
    return {
      guard: g.name,
      today,
      mode: config.notify.live,
      holdMinutes: holdFor("delivery_departed", config.notify.holdMinutes),
      trucks: await gateList(db, today),
    };
  });

  /** "Barang kembali" (§23.14 C3): DOs that went out in the last 14 days, by DO, SO or plate. */
  app.get("/api/kd/gate/returns", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const g = await guard(db, req, reply);
    if (!g) return;
    const q = str((req.query as { q?: unknown }).q) ?? "";
    return { rows: await returnable(db, q, wibDate(new Date())) };
  });

  app.post("/api/kd/gate/exit", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const session = await guard(db, req, reply);
    if (!session) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    // Whoever presses Keluar types their own PIN again: an open page on a shared
    // phone must not let anyone else's exit be recorded under its owner (17 Dec).
    const pin = str(b["pin"])?.trim();
    if (!pin) return reply.code(400).send({ error: "Ketik PIN Anda untuk mencatat siapa yang mengeluarkan truk." });
    const g = await guardByPin(db, pin);
    if (!g) {
      fails.set(req.ip, [...recent(req.ip), Date.now()]);
      return reply.code(401).send({ error: "PIN yang Anda ketik salah." });
    }
    const ids = Array.isArray(b["planIds"]) ? (b["planIds"] as unknown[]).map(String) : [];
    const client = { ip: req.ip, ua: hdr(req, "user-agent") ?? null, device: hdr(req, "x-kd-device") ?? null };
    const r = await run(reply, () =>
      gateExit(db, { guard: g, planIds: ids, plate: str(b["plate"]), driver: str(b["driver"]), reason: str(b["reason"]), client, now: new Date() }),
    );
    if (r) {
      req.log.info({ guard: g.name, session: session.name, n: r.length, device: client.device }, "kontrol: gate exit");
      return { ok: true, guard: g.name, results: r };
    }
  });

  app.post("/api/kd/gate/undo/:id", async (req, reply) => {
    const db = db0();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const g = await guard(db, req, reply);
    if (!g) return;
    const id = (req.params as { id: string }).id;
    if (!/^\d+$/.test(id)) return reply.code(400).send({ error: "id tidak valid." });
    await run(reply, () => gateUndo(db, id, g.name));
    if (!reply.sent) {
      req.log.info({ guard: g.name, departureId: id }, "kontrol: gate exit undone");
      return { ok: true };
    }
  });
}
