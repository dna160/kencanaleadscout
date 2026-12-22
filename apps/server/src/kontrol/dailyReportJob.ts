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
import type { Sql } from "../db/client.js";
import { getSql } from "../db/client.js";
import { wibDate } from "../notify/rules.js";
import { SMILE_GAP_MS, SmileClient, smileConfigFromEnv } from "../notify/smile.js";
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
  smileConfigured: boolean;
}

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
           report_send_file, report_skip_sunday, to_char(report_sent_on, 'YYYY-MM-DD') as sent_on, report_last
      from notify_settings where id = 1`;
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
    smileConfigured: smileConfigFromEnv() !== null,
  };
}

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
  sendText(account: string | null, chat: string, text: string, clientId?: string): Promise<unknown>;
  sendDocument(account: string | null, chat: string, file: Buffer, fileName: string, caption?: string, clientId?: string): Promise<unknown>;
}

export interface RunDeps {
  db: AnySql;
  sender: Sender | null;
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
  if (!deps.sender) {
    outcome.failed.push({ to: "-", error: "Smile belum dihubungkan (SMILE_MCP_URL / SMILE_MCP_TOKEN)." });
    return { report, outcome };
  }
  if (!recipients.length) {
    outcome.failed.push({ to: "-", error: "Belum ada penerima. Isi grup atau nomor di Konfigurasi." });
    return { report, outcome };
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const gap = deps.gapMs ?? SMILE_GAP_MS;
  let first = true;
  const paced = async <T>(f: () => Promise<T>) => {
    if (!first) await sleep(gap);
    first = false;
    return f();
  };
  for (const to of recipients) {
    const chat = chatOf(to);
    const tag = opts.trigger === "tes" ? `tes:${now.toISOString()}` : `${date}:${opts.attempt ?? 1}`;
    try {
      await paced(() => deps.sender!.sendText(s.smileAccount, chat, text, stableUuid(`laporan-do:text:${tag}:${chat}`)));
      if (file) {
        await paced(() =>
          deps.sender!.sendDocument(s.smileAccount, chat, file, dailyReportFile(date), undefined, stableUuid(`laporan-do:file:${tag}:${chat}`)),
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

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startDailyReport(log: { info: (o: object, m: string) => void; error: (o: object, m: string) => void } = console as any): void {
  if (timer) return;
  const cfg = smileConfigFromEnv();
  const sender = cfg ? new SmileClient(cfg) : null;
  timer = setInterval(async () => {
    const db = getSql();
    if (!db || running) return;
    running = true;
    try {
      // A fresh session each run: Smile's MCP sessions expire after 30 minutes idle.
      const out = await tickDailyReport({ db, sender: cfg ? new SmileClient(cfg) : sender });
      if (out) log.info({ sent: out.sent.length, failed: out.failed }, "laporan DO harian dikirim");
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
