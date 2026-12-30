/**
 * Laporan DO Harian (Kabar Pesanan → Konfigurasi).
 *
 * GET  /api/laporan-do/settings                    settings + last outcome           [token]
 * PUT  /api/laporan-do/settings                    partial update                    [token]
 * GET  /api/laporan-do/preview?date=               the WhatsApp text + headline figures [token]
 * GET  /api/laporan-do/xlsx?date=                  the Excel                          [token]
 * POST /api/laporan-do/kirim {date?, to?}          send now; `to` = test numbers only  [token]
 * POST /api/laporan-do/riwayat {from?}             fill kd_do_hist / kd_so_hist from Selaras [token]
 *
 * Token: the Kabar Pesanan admin token (`x-notify-token`), as the rest of Konfigurasi.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { normalizeNumber } from "@kencana/core";
import { config } from "../config.js";
import { getSql } from "../db/client.js";
import { wibDate } from "../notify/rules.js";
import { buildDailyWorkbook, dailyReportFile, gatherDailyReport, renderDailySummary } from "../kontrol/dailyReport.js";
import { missingSender, readReportSettings, recordManualSend, sendDailyReport, senderFor } from "../kontrol/dailyReportJob.js";
import { backfillHistory } from "../kontrol/doHistory.js";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function authorized(req: FastifyRequest, reply: FastifyReply): boolean {
  const required = config.notify.adminToken;
  if (!required) return true;
  if (req.headers["x-notify-token"] === required) return true;
  void reply.code(401).send({ error: "Token admin Kabar Pesanan salah atau belum diisi." });
  return false;
}

function numbersFrom(raw: unknown, errors: string[]): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,;\n]/) : [];
  const out: string[] = [];
  for (const n of list) {
    if (typeof n !== "string" || !n.trim()) continue;
    const e = normalizeNumber(n.trim());
    if (!e) errors.push(`${n} bukan nomor HP Indonesia yang valid.`);
    else if (!out.includes(e)) out.push(e);
  }
  return out;
}

let backfilling: Promise<unknown> | null = null;

export async function laporanDoRoutes(app: FastifyInstance): Promise<void> {
  const dateOf = (req: FastifyRequest) => {
    const q = (req.query as { date?: string }).date;
    return q && ISO.test(q) ? q : wibDate(new Date());
  };

  app.get("/api/laporan-do/settings", async (req, reply) => {
    if (!authorized(req, reply)) return;
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    return { settings: await readReportSettings(db), backfilling: Boolean(backfilling) };
  });

  app.put("/api/laporan-do/settings", async (req, reply) => {
    if (!authorized(req, reply)) return;
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const set: Record<string, unknown> = {};
    const errors: string[] = [];
    for (const [k, col] of [["enabled", "report_enabled"], ["sendFile", "report_send_file"], ["skipSunday", "report_skip_sunday"]] as const) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== "boolean") errors.push(`${k} harus true/false.`);
      else set[col] = b[k];
    }
    if (b["time"] !== undefined) {
      const t = typeof b["time"] === "string" ? b["time"].trim() : "";
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) errors.push("Jam kirim harus HH:MM (WIB).");
      else set["report_time"] = t;
    }
    if (b["numbers"] !== undefined) {
      const n = numbersFrom(b["numbers"], errors);
      if (n.length > 10) errors.push("Paling banyak 10 nomor.");
      set["report_numbers"] = n;
    }
    if (b["groupJid"] !== undefined) {
      const jid = typeof b["groupJid"] === "string" ? b["groupJid"].trim() : "";
      if (jid && !/^[\d-]{8,64}@g\.us$/.test(jid)) errors.push("Grup WhatsApp tidak valid (contoh 1203630000000000@g.us).");
      else {
        set["report_group_jid"] = jid || null;
        set["report_group_name"] = jid && typeof b["groupName"] === "string" ? b["groupName"].trim().slice(0, 100) || null : null;
      }
    }
    if (b["via"] !== undefined) {
      if (b["via"] !== "kabar" && b["via"] !== "smile") errors.push("Pengirim harus kabar atau smile.");
      else set["report_via"] = b["via"];
    }
    if (b["smileAccount"] !== undefined) {
      const a = typeof b["smileAccount"] === "string" ? b["smileAccount"].trim().slice(0, 60) : "";
      set["report_smile_account"] = a || null;
    }
    if (errors.length) return reply.code(400).send({ error: errors[0] });
    if (Object.keys(set).length) await db`update notify_settings set ${db(set)}, updated_at = now() where id = 1`;
    return { settings: await readReportSettings(db) };
  });

  app.get("/api/laporan-do/preview", async (req, reply) => {
    if (!authorized(req, reply)) return;
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const r = await gatherDailyReport(db, dateOf(req));
    return {
      date: r.date,
      text: renderDailySummary(r),
      today: r.today, gate: r.gate, so: r.so, mtd: r.mtd, ytd: r.ytd,
      queue: r.queue ? { total: r.queue.total, overdue2: r.queue.overdue2 } : null,
      pabrik: r.pabrik,
      satelit: r.satelit,
      coverageFrom: r.coverageFrom,
    };
  });

  app.get("/api/laporan-do/xlsx", async (req, reply) => {
    if (!authorized(req, reply)) return;
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const date = dateOf(req);
    const buf = await buildDailyWorkbook(await gatherDailyReport(db, date));
    return reply
      .header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      .header("Content-Disposition", `attachment; filename="${dailyReportFile(date)}"`)
      .send(buf);
  });

  app.post("/api/laporan-do/kirim", async (req, reply) => {
    if (!authorized(req, reply)) return;
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    const settings = await readReportSettings(db);
    const sender = senderFor(settings);
    if (!sender) return reply.code(409).send({ error: missingSender(settings) });
    const b = (req.body ?? {}) as { date?: string; to?: unknown };
    const errors: string[] = [];
    const to = b.to !== undefined ? numbersFrom(b.to, errors) : undefined;
    if (errors.length) return reply.code(400).send({ error: errors[0] });
    const date = b.date && ISO.test(b.date) ? b.date : wibDate(new Date());
    const { outcome } = await sendDailyReport({ db, sender }, { date, to, trigger: to?.length ? "tes" : "manual" });
    req.log.info({ trigger: outcome.trigger, via: settings.via, sent: outcome.sent.length, failed: outcome.failed }, "laporan DO harian: kirim");
    if (!to?.length) await recordManualSend(db, outcome, wibDate(new Date()));
    return { outcome };
  });

  app.post("/api/laporan-do/riwayat", async (req, reply) => {
    if (!authorized(req, reply)) return;
    const db = getSql();
    if (!db) return reply.code(503).send({ error: "Database tidak tersedia." });
    if (backfilling) return reply.code(409).send({ error: "Pengisian riwayat sedang berjalan." });
    const from = (req.body as { from?: string } | undefined)?.from;
    backfilling = backfillHistory(db, { from: from && ISO.test(from) ? from : undefined })
      .then((r) => req.log.info(r, "riwayat DO diisi"))
      .catch((err) => req.log.error({ err: String(err) }, "riwayat DO gagal"))
      .finally(() => (backfilling = null));
    return reply.code(202).send({ started: true });
  });
}
