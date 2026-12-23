/**
 * Laporan DO Harian — the end-of-day run.
 *
 * Settings live in Kabar Pesanan → Konfigurasi (notify_settings.report_*):
 * on/off, the WIB time (default 17:30), the recipients (a WhatsApp group
 * and/or up to 10 numbers), which Smile number sends, whether the Excel goes
 * with the text, and whether Sunday is skipped.
 *
 * Once per WIB day, at or after the set time, one replica claims the day
 * (report_sent_on) and sends to each recipient through Smile: the summary
 * text, then the Excel. Sends are paced (Smile allows 3 automated sends a
 * minute). If every recipient failed, the day is released for another try on
 * the next tick, at most three tries a day. The outcome is kept in report_last
 * for Konfigurasi to show.
 */
import { createHash } from "node:crypto";
import { normalizeNumber } from "@kencana/core";
import type { Sql } from "../db/client.js";
import { getSql } from "../db/client.js";
import { wibDate } from "../notify/rules.js";
import { SMILE_GAP_MS, SmileClient, smileConfigFromEnv } from "../notify/smile.js";
import { config } from "../config.js";
import { GatewayChannel, gatewayConfigured, type OutboundMessage, type SendResult } from "../notify/channel.js";
import { buildDailyWorkbook, dailyReportFile, gatherDailyReport, renderDailySummary, type DailyReport } from "./dailyReport.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

export interface ReportSettings {
  enabled: boolean;
  time: string; // HH:MM WIB
  numbers: string[];
  groupJid: string | null;
  groupName: string | null;
  smileAccount: string | null;
  sendFile: boolean;
  skipSunday: boolean;
  sentOn: string | null;
  last: ReportOutcome | null;
  /** "kabar": the Kabar Pesanan number through its gateway; "smile": a Smile number. */
  via: ReportVia;
  /** The last one-time test send (LAPORAN_DO_TEST_TO), with its number. */
  test: (ReportOutcome & { to: string }) | null;
  smileConfigured: boolean;
  gatewayConfigured: boolean;
}

export type ReportVia = "kabar" | "smile";

export interface ReportOutcome {
  date: string;
  at: string;
  trigger: "jadwal" | "manual" | "tes";
  attempt: number;
  sent: string[];
  failed: { to: string; error: string }[];
  summary: { dos: number; m2: number; mtdM2: number };
}

export async function readReportSettings(db: AnySql): Promise<ReportSettings> {
  const [s] = await db`
    select report_enabled, report_time, report_numbers, report_group_jid, report_group_name, report_smile_account,
           report_send_file, report_skip_sunday, to_char(report_sent_on, 'YYYY-MM-DD') as sent_on, report_last,
           to_jsonb(s) ->> 'report_via' as report_via, to_jsonb(s) -> 'report_test' as report_test
      from notify_settings s where id = 1`;
  return {
    enabled: s?.report_enabled ?? false,
    time: s?.report_time ?? "17:30",
    numbers: s?.report_numbers ?? [],
    groupJid: s?.report_group_jid ?? null,
    groupName: s?.report_group_name ?? null,
    smileAccount: s?.report_smile_account ?? null,
    sendFile: s?.report_send_file ?? true,
    skipSunday: s?.report_skip_sunday ?? true,
    sentOn: s?.sent_on ?? null,
    last: s?.report_last ?? null,
    via: s?.report_via === "smile" ? "smile" : "kabar",
    test: s?.report_test ?? null,
    smileConfigured: smileConfigFromEnv() !== null,
    gatewayConfigured: gatewayConfigured(),
  };
}

/**
 * The report through the Kabar Pesanan number: its WhatsApp gateway queues,
 * paces and caps every send (with the customer notices), so no gap is needed
 * here. "Sent" means the gateway accepted it; it goes out within minutes.
 */
export class GatewayReportSender implements Sender {
  readonly paces = true;
  constructor(private readonly ch: { send(msg: OutboundMessage): Promise<SendResult>; health?(): Promise<{ connected: boolean; detail: string }> }) {}

  /** Refuses up front while the number is not linked, instead of queueing a report that would go out stale. */
  async ready(): Promise<string | null> {
    if (!this.ch.health) return null;
    const h = await this.ch.health();
    return h.connected ? null : `Nomor Kabar Pesanan belum siap: ${h.detail}`;
  }

  private static to(chat: string): string {
    return chat.endsWith("@g.us") || chat.startsWith("+") ? chat : `+${chat}`;
  }

  /** The report goes ahead of routine notices in the gateway's queue (it still counts toward its caps). */
  static readonly PRIORITY = 5;

  private async push(msg: OutboundMessage): Promise<void> {
    const r = await this.ch.send({ ...msg, priority: GatewayReportSender.PRIORITY });
    if (r.status === "failed") throw new Error(`Gateway Kabar Pesanan: ${r.error ?? "gagal"}`);
  }

  sendText(_account: string | null, chat: string, text: string, clientId = `${Date.now()}`) {
    return this.push({ to: GatewayReportSender.to(chat), text, idempotencyKey: `laporan-do:${clientId}` });
  }

  sendDocument(_account: string | null, chat: string, file: Buffer, fileName: string, caption?: string, clientId = `${Date.now()}`) {
    return this.push({
      to: GatewayReportSender.to(chat), text: caption ?? "", idempotencyKey: `laporan-do:${clientId}`,
      document: { fileName, dataB64: file.toString("base64") },
    });
  }
}

/** The sender for the configured route, or null when that route is not set up. */
export function senderFor(s: Pick<ReportSettings, "via">): Sender | null {
  if (s.via === "smile") {
    const cfg = smileConfigFromEnv();
    return cfg ? new SmileClient(cfg) : null; // a fresh session per run: Smile's expire after 30 min idle
  }
  return gatewayConfigured() ? new GatewayReportSender(new GatewayChannel(config.notify.gatewayUrl, config.notify.gatewaySecret)) : null;
}

export const missingSender = (s: Pick<ReportSettings, "via">) =>
  s.via === "smile"
    ? "Smile belum dihubungkan (SMILE_MCP_URL / SMILE_MCP_TOKEN)."
    : "Gateway WhatsApp Kabar Pesanan belum diatur (WA_GATEWAY_URL / WA_GATEWAY_SECRET).";

/** A UUID derived from a key, so a resend of the same report to the same chat is a no-op in Smile. */
export function stableUuid(key: string): string {
  const h = createHash("sha1").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** WIB clock "HH:MM" for an instant. */
export function wibClock(now: Date): string {
  return new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(11, 16);
}

export interface Sender {
  /** True when the sender queues and paces itself (the Kabar Pesanan gateway). */
  readonly paces?: boolean;
  /** Null when it can send now, else why not. */
  ready?(): Promise<string | null>;
  sendText(account: string | null, chat: string, text: string, clientId?: string): Promise<unknown>;
  sendDocument(account: string | null, chat: string, file: Buffer, fileName: string, caption?: string, clientId?: string): Promise<unknown>;
}

export interface RunDeps {
  db: AnySql;
  /** The sender; `undefined` = the one the settings choose (senderFor). */
  sender?: Sender | null;
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
  gapMs?: number;
}

/** Number → the chat Smile understands (international digits). */
const chatOf = (to: string) => (to.endsWith("@g.us") ? to : to.replace(/^\+/, ""));

export async function sendDailyReport(
  deps: RunDeps,
  opts: { date?: string; to?: string[]; trigger: ReportOutcome["trigger"]; attempt?: number },
): Promise<{ report: DailyReport; outcome: ReportOutcome }> {
  const now = deps.now ?? new Date();
  const date = opts.date ?? wibDate(now);
  const s = await readReportSettings(deps.db);
  const report = await gatherDailyReport(deps.db, date, now);
  const text = renderDailySummary(report, { withFile: s.sendFile });
  const file = s.sendFile ? await buildDailyWorkbook(report) : null;
  const recipients = opts.to?.length ? opts.to : [...(s.groupJid ? [s.groupJid] : []), ...s.numbers];
  const outcome: ReportOutcome = {
    date,
    at: now.toISOString(),
    trigger: opts.trigger,
    attempt: opts.attempt ?? 1,
    sent: [],
    failed: [],
    summary: { dos: report.today.dos, m2: report.today.m2, mtdM2: report.mtd.m2 },
  };
  const sender = deps.sender === undefined ? senderFor(s) : deps.sender;
  if (!sender) {
    outcome.failed.push({ to: "-", error: missingSender(s) });
    return { report, outcome };
  }
  if (!recipients.length) {
    outcome.failed.push({ to: "-", error: "Belum ada penerima. Isi grup atau nomor di Konfigurasi." });
    return { report, outcome };
  }
  const notReady = sender.ready ? await sender.ready() : null;
  if (notReady) {
    outcome.failed.push({ to: "-", error: notReady });
    return { report, outcome };
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const gap = deps.gapMs ?? (sender.paces ? 0 : SMILE_GAP_MS);
  let first = true;
  const paced = async <T>(f: () => Promise<T>) => {
    if (!first && gap > 0) await sleep(gap);
    first = false;
    return f();
  };
  for (const to of recipients) {
    const chat = chatOf(to);
    const tag = opts.trigger === "tes" ? `tes:${now.toISOString()}` : `${date}:${opts.attempt ?? 1}`;
    try {
      await paced(() => sender.sendText(s.smileAccount, chat, text, stableUuid(`laporan-do:text:${tag}:${chat}`)));
      if (file) {
        await paced(() =>
          sender.sendDocument(s.smileAccount, chat, file, dailyReportFile(date), undefined, stableUuid(`laporan-do:file:${tag}:${chat}`)),
        );
      }
      outcome.sent.push(to);
    } catch (err) {
      outcome.failed.push({ to, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { report, outcome };
}

/**
 * Keeps the outcome of a manual send (Konfigurasi / API, not a test). A manual
 * send of today's report that reached someone is today's report: the schedule
 * then skips the day instead of sending it a second time.
 */
export async function recordManualSend(db: AnySql, outcome: ReportOutcome, today: string): Promise<void> {
  const done = outcome.date === today && outcome.sent.length > 0;
  await db`update notify_settings set report_last = ${db.json(outcome as any)},
                  report_sent_on = case when ${done} then ${today}::date else report_sent_on end where id = 1`;
}

const MAX_TRIES = 3;
/** A failed day is tried again only after this long, so a short Smile outage does not use up every try. */
export const RETRY_GAP_MS = 15 * 60_000;

/** One scheduler step. Returns the outcome when it ran. */
export async function tickDailyReport(deps: RunDeps): Promise<ReportOutcome | null> {
  const now = deps.now ?? new Date();
  const today = wibDate(now);
  const s = await readReportSettings(deps.db);
  if (!s.enabled || s.sentOn === today || wibClock(now) < s.time) return null;
  if (s.skipSunday && new Date(`${today}T00:00:00Z`).getUTCDay() === 0) return null;
  const retry = s.last?.date === today && s.last.trigger === "jadwal";
  const attempt = retry ? s.last!.attempt + 1 : 1;
  if (attempt > MAX_TRIES) return null;
  if (retry && now.getTime() - new Date(s.last!.at).getTime() < RETRY_GAP_MS) return null;
  const claimed = await deps.db`
    update notify_settings set report_sent_on = ${today}::date
     where id = 1 and report_sent_on is distinct from ${today}::date returning id`;
  if (!claimed.length) return null; // another replica has it
  let outcome: ReportOutcome;
  try {
    ({ outcome } = await sendDailyReport(deps, { date: today, trigger: "jadwal", attempt }));
  } catch (err) {
    outcome = {
      date: today, at: now.toISOString(), trigger: "jadwal", attempt, sent: [],
      failed: [{ to: "-", error: err instanceof Error ? err.message : String(err) }], summary: { dos: 0, m2: 0, mtdM2: 0 },
    };
  }
  const release = outcome.sent.length === 0 && attempt < MAX_TRIES;
  await deps.db`
    update notify_settings set report_last = ${deps.db.json(outcome)},
           report_sent_on = case when ${release} then null else report_sent_on end
     where id = 1`;
  return outcome;
}

/**
 * A one-time test send asked for in the environment (LAPORAN_DO_TEST_TO, one
 * number), for setting up without the Kabar Pesanan admin token. It goes to
 * that number only, whether or not the daily report is on, once per number:
 * a failed try is repeated 10 minutes later, at most three times. The outcome
 * is kept in notify_settings.report_test.
 */
export async function tickTestSend(deps: RunDeps, env: Record<string, string | undefined> = process.env): Promise<ReportOutcome | null> {
  const to = normalizeNumber(env["LAPORAN_DO_TEST_TO"]?.trim() ?? "");
  if (!to) return null;
  const now = deps.now ?? new Date();
  const [row] = await deps.db`select report_test from notify_settings where id = 1`;
  const prev = row?.report_test as (ReportOutcome & { to?: string }) | null;
  const same = prev?.to === to;
  if (same && (prev!.sent.length > 0 || prev!.attempt >= MAX_TRIES)) return null;
  if (same && now.getTime() - new Date(prev!.at).getTime() < 10 * 60_000) return null;
  const attempt = same ? prev!.attempt + 1 : 1;
  let outcome: ReportOutcome;
  try {
    ({ outcome } = await sendDailyReport(deps, { to: [to], trigger: "tes", attempt }));
  } catch (err) {
    outcome = {
      date: wibDate(now), at: now.toISOString(), trigger: "tes", attempt, sent: [],
      failed: [{ to, error: err instanceof Error ? err.message : String(err) }], summary: { dos: 0, m2: 0, mtdM2: 0 },
    };
  }
  outcome.attempt = attempt;
  await deps.db`update notify_settings set report_test = ${deps.db.json({ ...outcome, to } as any)} where id = 1`;
  return outcome;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startDailyReport(log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void } = console as any): void {
  if (timer) return;
  timer = setInterval(async () => {
    const db = getSql();
    if (!db || running) return;
    running = true;
    try {
      // The sender follows the settings (Kabar Pesanan or Smile), chosen fresh each run.
      const out = await tickDailyReport({ db });
      if (out) log.info({ sent: out.sent.length, failed: out.failed }, "laporan DO harian dikirim");
      const test = await tickTestSend({ db });
      if (test) log.info({ sent: test.sent.length, failed: test.failed }, "laporan DO harian: kirim tes");
    } catch (err) {
      log.error({ err: String(err) }, "laporan DO harian gagal");
    } finally {
      running = false;
    }
  }, 60_000);
  timer.unref?.();
}

export function stopDailyReport(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
