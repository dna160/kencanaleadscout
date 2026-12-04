/**
 * Kabar Pesanan — the factory page /kirim (PRD §22).
 *
 * GET  /api/kirim/today                      deliveries the factory may confirm      [PIN]
 * POST /api/kirim/:doId/sent                 {plate, driver?, by} "Sudah dikirim"    [PIN]
 * POST /api/kirim/departures/:id/undo        {by} within the 2-minute hold           [PIN]
 *
 * The PIN (set on /notify → Konfigurasi) comes in `x-kirim-pin`. Wrong PINs are
 * counted per IP; 8 in 10 minutes locks that IP out for the rest of the window.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";
import { getSql } from "../db/client.js";
import { DispatchError } from "../notify/dispatch.js";
import { checkPin, factoryList, markSent, undoSent } from "../notify/factory.js";
import { holdFor, wibDate } from "../notify/rules.js";

const WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS = 8;
const fails = new Map<string, number[]>();

function recent(ip: string): number[] {
  const cutoff = Date.now() - WINDOW_MS;
  const list = (fails.get(ip) ?? []).filter((t) => t > cutoff);
  if (list.length) fails.set(ip, list);
  else fails.delete(ip);
  return list;
}

/** Test hook. */
export function resetKirimLockout(): void {
  fails.clear();
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function gate(db: any, req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
  const ip = req.ip;
  if (recent(ip).length >= MAX_FAILS) {
    void reply.code(429).send({ error: "Terlalu banyak PIN salah. Coba lagi 10 menit lagi." });
    return false;
  }
  const pin = req.headers["x-kirim-pin"];
  const r = await checkPin(db, typeof pin === "string" ? pin.trim() : undefined);
  if (r === "ok") return true;
  if (r === "unset") {
    void reply.code(403).send({ error: "PIN halaman gudang belum diatur. Minta admin mengisinya di Kabar Pesanan → Konfigurasi." });
    return false;
  }
  fails.set(ip, [...recent(ip), Date.now()]);
  void reply.code(401).send({ error: "PIN salah." });
  return false;
}

function byName(body: unknown): string | null {
  const b = (body ?? {}) as { by?: unknown };
  return typeof b.by === "string" && b.by.trim() ? b.by.trim().slice(0, 60) : null;
}

export async function kirimRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/kirim/today", async (req, reply) => {
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await gate(db, req, reply))) return;
    const today = wibDate(new Date());
    const rows = await factoryList(db, today);
    return {
      today,
      holdMinutes: holdFor("delivery_departed", config.notify.holdMinutes),
      mode: config.notify.live,
      rows,
    };
  });

  app.post("/api/kirim/:doId/sent", async (req, reply) => {
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await gate(db, req, reply))) return;
    const doId = (req.params as { doId: string }).doId;
    const body = (req.body ?? {}) as { plate?: unknown; driver?: unknown };
    const by = byName(req.body);
    if (!by) return reply.code(400).send({ error: "Isi nama Anda dulu." });
    try {
      const r = await markSent(db, {
        doId,
        plate: typeof body.plate === "string" ? body.plate : "",
        driver: typeof body.driver === "string" ? body.driver : null,
        by,
        now: new Date(),
      });
      req.log.info({ actor: by, doId, departureId: r.departureId }, "factory: sudah dikirim");
      return { ok: true, ...r };
    } catch (err) {
      if (err instanceof DispatchError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.post("/api/kirim/departures/:id/undo", async (req, reply) => {
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (!(await gate(db, req, reply))) return;
    const id = (req.params as { id: string }).id;
    if (!/^\d+$/.test(id)) return reply.code(400).send({ error: "id tidak valid." });
    const by = byName(req.body) ?? "gudang";
    try {
      await undoSent(db, id, by, new Date());
      req.log.info({ actor: by, departureId: id }, "factory: sudah dikirim undone");
      return { ok: true };
    } catch (err) {
      if (err instanceof DispatchError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });
}
