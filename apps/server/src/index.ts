/**
 * Fastify bootstrap — one service, three surfaces (microPRD §4, §6).
 *
 *   /          landing → links to the three surfaces
 *   /scraper   [A] upload → progress → download
 *   /calls     [B] rep call cockpit (mobile-first)
 *   /champion  [B] live champion dashboard
 *
 * Part A works with no database. Part B routes return 503 until DATABASE_URL is
 * set, so the whole app always boots and stays healthy on Railway.
 */
// First import: connection defaults must be set before anything connects.
import "./netDefaults.js";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { config, hasDatabase } from "./config.js";
import { closeDatabase, getSql, pingDatabase } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { seedLeads } from "./db/seedLeads.js";
import { enrichRoutes } from "./routes/enrich.js";
import { progressRoutes } from "./routes/progress.js";
import { resultRoutes } from "./routes/result.js";
import { leadsRoutes } from "./routes/leads.js";
import { outcomeRoutes } from "./routes/outcome.js";
import { statsRoutes } from "./routes/stats.js";
import { capturesRoutes } from "./routes/captures.js";
import { pipelineRoutes } from "./routes/pipeline.js";
import { salesLeadRoutes } from "./routes/sales-lead.js";
import { visitsRoutes } from "./routes/visits.js";
import { salespeopleRoutes } from "./routes/salespeople.js";
import { listsRoutes } from "./routes/lists.js";
import { insightsRoutes } from "./routes/insights.js";
import { accountsRoutes, startCadenceEngine } from "./routes/accounts.js";
import { escalationsRoutes } from "./routes/escalations.js";
import { miraeRoutes } from "./routes/mirae.js";
import { projectRoutes, startProjectCadenceEngine } from "./routes/project.js";
import { distributorVisitsRoutes } from "./routes/distributor-visits.js";
import { distributorSalespeopleRoutes } from "./routes/distributor-salespeople.js";
import { distributorListsRoutes } from "./routes/distributor-lists.js";
import { distributorInsightsRoutes } from "./routes/distributor-insights.js";
import { distributorAccountsRoutes, startDistributorCadenceEngine } from "./routes/distributor-accounts.js";
import { distributorEscalationsRoutes } from "./routes/distributor-escalations.js";
import { exportAllRoutes } from "./routes/export-all.js";
import { colorGatewayRoutes } from "./routes/color-gateway.js";
import { syHunterRoutes } from "./routes/sy-hunter.js";
import { stockRoutes } from "./routes/stock.js";
import { stockAtpRoutes } from "./routes/stock-atp.js";
import { estimatorRoutes } from "./routes/estimator.js";
import { runStockMigrations } from "./db/migrateStock.js";
import { runErpStockMigrations } from "./db/migrateErpStock.js";
import { runNotifyMigrations } from "./db/migrateNotify.js";
import { runKontrolMigrations } from "./db/migrateKontrol.js";
import { runOrderMigrations } from "./db/migrateOrders.js";
import { runEventMigrations } from "./db/migrateEvents.js";
import { startEventDeriver, stopEventDeriver } from "./events/runner.js";
import { orderEventRoutes } from "./routes/order-events.js";
import { startNotifyDispatcher, stopNotifyDispatcher } from "./notify/dispatcher.js";
import { startReplyAgent, stopReplyAgent } from "./notify/replyAgent.js";
import { waEventRoutes } from "./routes/wa-events.js";
import { notifyAdminRoutes } from "./routes/notify-admin.js";
import { notifyChatRoutes } from "./routes/notify-chat.js";
import { notifyDispatchRoutes } from "./routes/notify-dispatch.js";
import { kontrolRoutes } from "./routes/kontrol.js";
import { laporanDoRoutes } from "./routes/laporan-do.js";
import { runDailyReportMigrations } from "./kontrol/doHistory.js";
import { startDailyReport, stopDailyReport } from "./kontrol/dailyReportJob.js";
import { startOrderSync, stopOrderSync } from "./erp/orderSync.js";
import { erpWebhookRoutes } from "./routes/erp-webhook.js";
import { notifyRoutes } from "./routes/notify.js";
import { startErpSync, stopErpSync } from "./erp/syncWorker.js";

const PUBLIC_DIR = fileURLToPath(new URL("../public", import.meta.url));

async function bootDatabase(app: ReturnType<typeof Fastify>): Promise<void> {
  if (!hasDatabase) {
    app.log.warn("DATABASE_URL not set — Part B (call dashboard) disabled; Part A still works.");
    return;
  }
  const db = getSql();
  if (!db) return;
  try {
    await runMigrations(db);
    await runStockMigrations(db);
    await runErpStockMigrations(db);
    await runOrderMigrations(db);
    await runEventMigrations(db);
    await runNotifyMigrations(db);
    await runKontrolMigrations(db);
    await runDailyReportMigrations(db);
    const n = await seedLeads(db);
    app.log.info({ seeded: n }, "database ready (migrated + seeded)");
  } catch (err) {
    app.log.error({ err }, "database boot failed — Part B will be unavailable");
  }
}

async function main(): Promise<void> {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      transport:
        process.env.NODE_ENV === "production"
          ? undefined
          : { target: "pino-pretty", options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" } },
    },
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(fastifyMultipart, {
    limits: { fileSize: config.maxUploadBytes, files: 1 },
  });
  await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: "/", index: false });

  // Health (also Railway's healthcheck target via "/").
  app.get("/health", async () => ({ ok: true, db: await pingDatabase() }));

  // Surfaces.
  const NC = "no-cache, no-store, must-revalidate";
  app.get("/", (_req, reply) => reply.header("Cache-Control", NC).sendFile("index.html"));
  app.get("/scraper", (_req, reply) => reply.header("Cache-Control", NC).sendFile("scraper.html"));
  app.get("/calls", (_req, reply) => reply.header("Cache-Control", NC).sendFile("calls.html"));
  app.get("/champion", (_req, reply) => reply.header("Cache-Control", NC).sendFile("champion.html"));
  app.get("/handler", (_req, reply) => reply.header("Cache-Control", NC).sendFile("handler.html"));
  app.get("/sales-lead", (_req, reply) => reply.header("Cache-Control", NC).sendFile("sales-lead.html"));
  app.get("/visits", (_req, reply) => reply.header("Cache-Control", NC).sendFile("visits.html"));
  app.get("/visits-rack", (_req, reply) => reply.header("Cache-Control", NC).sendFile("visits-rack.html"));
  app.get("/visits-rep", (_req, reply) => reply.header("Cache-Control", NC).sendFile("visits-rep.html"));
  app.get("/salespeople", (_req, reply) => reply.header("Cache-Control", NC).sendFile("salespeople.html"));
  app.get("/visits-insights", (_req, reply) => reply.header("Cache-Control", NC).sendFile("visits-insights.html"));
  app.get("/myday", (_req, reply) => reply.header("Cache-Control", NC).sendFile("myday.html"));
  app.get("/account", (_req, reply) => reply.header("Cache-Control", NC).sendFile("account.html"));
  app.get("/mirae-myday", (_req, reply) => reply.header("Cache-Control", NC).sendFile("mirae-myday.html"));
  app.get("/mirae-visits", (_req, reply) => reply.header("Cache-Control", NC).sendFile("mirae-visits.html"));
  app.get("/mirae-rack", (_req, reply) => reply.header("Cache-Control", NC).sendFile("mirae-rack.html"));
  app.get("/mirae-insights", (_req, reply) => reply.header("Cache-Control", NC).sendFile("mirae-insights.html"));
  app.get("/project-visits", (_req, reply) => reply.header("Cache-Control", NC).sendFile("project-visits.html"));
  app.get("/project-rack", (_req, reply) => reply.header("Cache-Control", NC).sendFile("project-rack.html"));
  app.get("/project-myday", (_req, reply) => reply.header("Cache-Control", NC).sendFile("project-myday.html"));
  app.get("/project-insights", (_req, reply) => reply.header("Cache-Control", NC).sendFile("project-insights.html"));
  app.get("/distributor-visits",      (_req, reply) => reply.header("Cache-Control", NC).sendFile("distributor-visits.html"));
  app.get("/distributor-rack",        (_req, reply) => reply.header("Cache-Control", NC).sendFile("distributor-rack.html"));
  app.get("/distributor-rep",         (_req, reply) => reply.header("Cache-Control", NC).sendFile("distributor-rep.html"));
  app.get("/distributor-insights",    (_req, reply) => reply.header("Cache-Control", NC).sendFile("distributor-insights.html"));
  app.get("/distributor-myday",       (_req, reply) => reply.header("Cache-Control", NC).sendFile("distributor-myday.html"));
  app.get("/distributor-account",     (_req, reply) => reply.header("Cache-Control", NC).sendFile("distributor-account.html"));
  app.get("/distributor-salespeople", (_req, reply) => reply.header("Cache-Control", NC).sendFile("distributor-salespeople.html"));
  app.get("/color-gateway", (_req, reply) => reply.header("Cache-Control", NC).sendFile("color-gateway.html"));
  app.get("/sy-hunter",    (_req, reply) => reply.header("Cache-Control", NC).sendFile("sy-hunter.html"));
  app.get("/sy-handler",   (_req, reply) => reply.header("Cache-Control", NC).sendFile("sy-handler.html"));
  app.get("/sy-champion",  (_req, reply) => reply.header("Cache-Control", NC).sendFile("sy-champion.html"));
  app.get("/stock",      (_req, reply) => reply.header("Cache-Control", NC).sendFile("stock.html"));
  app.get("/stock-ppic", (_req, reply) => reply.header("Cache-Control", NC).sendFile("stock-ppic.html"));
  app.get("/notify",     (_req, reply) => reply.header("Cache-Control", NC).sendFile("notify.html"));
  app.get("/kontrol-do", (_req, reply) => reply.header("Cache-Control", NC).sendFile("kontrol-do.html"));
  // §23: the factory page became the gate view of Kontrol DO.
  app.get("/kirim",      (_req, reply) => reply.redirect("/kontrol-do#gerbang"));
  app.get("/estimator",  (_req, reply) => reply.header("Cache-Control", NC).sendFile("estimator.html"));

  // Kabar Pesanan: customer order notifications (config + test pipeline, stub channel by default).
  await app.register(notifyRoutes);
  // Kabar Pesanan WP-2: Selaras push receiver (503 until ERP_WEBHOOK_SECRET is set).
  await app.register(erpWebhookRoutes);
  // Kabar Pesanan WP-3: read-only order events + order-lane status.
  await app.register(orderEventRoutes);
  // WP-5: wa-gateway callbacks (receipts, replies, STOP) and the pairing proxy.
  await app.register(waEventRoutes);
  // WP-6: the /notify admin tabs (switches, outbox, overrides, shadow grades, pairing).
  await app.register(notifyAdminRoutes);
  // "Pesan" tab: WhatsApp-style conversations on the notification number, with admin replies.
  await app.register(notifyChatRoutes);
  await app.register(notifyDispatchRoutes);
  // PRD §23: Kontrol DO (plan, gate, dashboard, sales, SPB).
  await app.register(kontrolRoutes);
  await app.register(laporanDoRoutes);

  // [A] Scraper APIs.
  await app.register(enrichRoutes);
  await app.register(progressRoutes);
  await app.register(resultRoutes);

  // [B] Call dashboard APIs.
  await app.register(leadsRoutes);
  await app.register(outcomeRoutes);
  await app.register(statsRoutes);
  await app.register(capturesRoutes);
  await app.register(pipelineRoutes);
  await app.register(salesLeadRoutes);

  // [D] Visitation Log APIs.
  await app.register(visitsRoutes);
  await app.register(salespeopleRoutes);
  await app.register(listsRoutes);
  await app.register(insightsRoutes);
  await app.register(accountsRoutes);
  await app.register(escalationsRoutes);

  // [M] Mirae Visitation Log APIs.
  await app.register(miraeRoutes);

  // [P] Project Visitation Log APIs.
  await app.register(projectRoutes);

  // [DIST] Distributor Visitation Log APIs (full Module D clone).
  await app.register(distributorVisitsRoutes);
  await app.register(distributorSalespeopleRoutes);
  await app.register(distributorListsRoutes);
  await app.register(distributorInsightsRoutes);
  await app.register(distributorAccountsRoutes);
  await app.register(distributorEscalationsRoutes);

  // Combined raw XLSX export across all visitation divisions.
  await app.register(exportAllRoutes);

  // [E] Color Gateway APIs.
  await app.register(colorGatewayRoutes);

  // [SY] SY Hunter — BCI factory/warehouse pipeline.
  await app.register(syHunterRoutes);

  // [STK] Stok Booking (Simple) — Excel upload · book · verify overbook.
  await app.register(stockRoutes);
  // [STK 2.0] SO-driven Available-to-Promise. Owns GET /api/stock/summary —
  // stockRoutes no longer registers it, so the path cannot be shadowed.
  await app.register(stockAtpRoutes);

  // Mirae Estimator: proxy to the separate estimator service (adds X-API-Key).
  await app.register(estimatorRoutes);

  await bootDatabase(app);
  startCadenceEngine();
  startProjectCadenceEngine();
  startDistributorCadenceEngine();
  // [STK 2.0] ERP mirror poll. Self-guards on hasErp/hasDatabase, so it is safe
  // unconditionally: with no ERP configured it logs once and does nothing.
  startErpSync();
  // Kabar Pesanan WP-2: 60 s order lane (1202/1236/1082/1205 + 1130). Same
  // self-guarding: without ERP credentials or a database it logs and stays off.
  startOrderSync();
  // WP-3: derive order events from each lane batch, plus a catch-up sweep.
  startEventDeriver();
  // WP-4: plan + send messages from events. NOTIFY_LIVE=off (default) records
  // the mode and sends nothing; shadow sends only to reps.
  await startNotifyDispatcher();
  startReplyAgent();
  // Laporan DO Harian: end-of-day report to management through Smile.
  startDailyReport(app.log);

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  // Railway replaces a container by sending SIGTERM and then killing it, so this
  // is the ordinary end of every deploy — not an exceptional path.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    // A second signal during the drain must not start a second teardown: that
    // would race `stopErpSync()` against itself and could close the database out
    // from under the release it is trying to perform.
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "shutting down");
    await app.close();
    // BEFORE closeDatabase(): handing the ERP run guard back is a write, so it
    // needs the connection. Skipping it used to leave `erp_sync_state.running`
    // set until the staleness rule expired it nine minutes later — nine minutes
    // in which the replacement process declined every tick and /stock told the
    // operator to confirm with PPIC about an ERP that was perfectly healthy.
    // It never throws, and it releases only rows this process owns.
    await stopOrderSync();
    stopReplyAgent();
    stopDailyReport();
    await stopNotifyDispatcher();
    await stopEventDeriver();
    const erp = await stopErpSync();
    app.log.info({ ...erp }, "erp sync stopped");
    await closeDatabase();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

void main();
