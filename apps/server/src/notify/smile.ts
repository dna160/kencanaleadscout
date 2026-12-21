/**
 * Smile as a sender: LeadScout talks to Smile's MCP endpoint (streamable HTTP,
 * JSON-RPC) with a Smile token, and calls the same tools Claude uses:
 * `send_message` and `send_media` (a document as base64, at most 16 MB).
 *
 * Env:
 *   SMILE_MCP_URL    e.g. https://<smile-host>/mcp
 *   SMILE_MCP_TOKEN  a read_write MCP token made in Smile (Settings → MCP tokens)
 *
 * Smile enforces its own send policy: a number with auto_send may write to any
 * contact, paced and capped (3 automated sends a minute). Callers pace sends
 * with `SMILE_GAP_MS` between them so a report to several numbers is never
 * refused half-way. `client_id` makes a retry within 24 h a no-op in Smile.
 */
import { randomUUID } from "node:crypto";

export interface SmileConfig {
  url: string;
  token: string;
  fetch?: typeof fetch;
}

export class SmileError extends Error {
  constructor(message: string, readonly code: string | null = null) {
    super(message);
  }
}

/** Smile allows 3 automated sends a minute on an auto_send number. */
export const SMILE_GAP_MS = 21_000;

export function smileConfigFromEnv(env = process.env): SmileConfig | null {
  const url = env["SMILE_MCP_URL"]?.trim();
  const token = env["SMILE_MCP_TOKEN"]?.trim();
  return url && token ? { url, token } : null;
}

/** Reads a JSON-RPC reply that may come back as JSON or as an SSE stream. */
function parseRpc(body: string, contentType: string | null, id: number): any {
  if ((contentType ?? "").includes("text/event-stream")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data);
        if (msg && msg.id === id) return msg;
      } catch {
        /* keep reading */
      }
    }
    throw new SmileError("Smile: balasan stream tanpa hasil.");
  }
  return body ? JSON.parse(body) : null;
}

export class SmileClient {
  private session: string | null = null;
  private nextId = 1;
  private readonly f: typeof fetch;

  constructor(private readonly cfg: SmileConfig) {
    this.f = cfg.fetch ?? fetch;
  }

  private async post(payload: Record<string, unknown>, expectReply: boolean): Promise<any> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.cfg.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    };
    if (this.session) headers["mcp-session-id"] = this.session;
    const res = await this.f(this.cfg.url, { method: "POST", headers, body: JSON.stringify(payload) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.session = sid;
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new SmileError("Token Smile ditolak (401/403). Periksa SMILE_MCP_TOKEN.", "unauthorized");
    if (!res.ok) throw new SmileError(`Smile HTTP ${res.status}: ${text.slice(0, 200)}`, "http");
    if (!expectReply) return null;
    const msg = parseRpc(text, res.headers.get("content-type"), payload["id"] as number);
    if (msg?.error) throw new SmileError(`Smile: ${msg.error.message ?? "error"}`, String(msg.error.code ?? "rpc"));
    return msg?.result;
  }

  private async init(): Promise<void> {
    if (this.session) return;
    await this.post(
      {
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "leadscout-laporan-do", version: "1.0.0" } },
      },
      true,
    );
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, false);
  }

  /** Calls one Smile tool; a refusal (isError) becomes a SmileError with Smile's code. */
  async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.init();
    const result = await this.post({ jsonrpc: "2.0", id: this.nextId++, method: "tools/call", params: { name, arguments: args } }, true);
    const text = (result?.content ?? []).find((c: any) => c?.type === "text")?.text as string | undefined;
    let data: any = result?.structuredContent ?? null;
    if (!data && text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { text };
      }
    }
    if (result?.isError) {
      const code = data?.code ?? data?.error?.code ?? null;
      throw new SmileError(`Smile menolak ${name}: ${data?.message ?? data?.error?.message ?? text ?? "error"}`, code);
    }
    return data ?? {};
  }

  sendText(account: string | null, chat: string, text: string, clientId = randomUUID()) {
    return this.call("send_message", { ...(account ? { account } : {}), chat, text, client_id: clientId });
  }

  sendDocument(account: string | null, chat: string, file: Buffer, fileName: string, caption?: string, clientId = randomUUID()) {
    return this.call("send_media", {
      ...(account ? { account } : {}),
      chat,
      data: file.toString("base64"),
      file_name: fileName,
      mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      kind: "document",
      ...(caption ? { caption } : {}),
      client_id: clientId,
    });
  }

  listInstances() {
    return this.call("list_instances", {});
  }
}
