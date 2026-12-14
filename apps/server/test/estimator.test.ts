/**
 * /api/estimator/* — the proxy in front of the Mirae Estimator service.
 *
 * What must hold: the browser never needs (or sees) the estimator key; only the
 * review screen's paths are forwarded; method, query string, JSON and multipart
 * bodies arrive at the estimator unchanged; the estimator's status and download
 * headers come back unchanged; and a missing config or unreachable estimator is
 * a clear error rather than a hang. `fetch` is stubbed, so no network is used.
 */
import Fastify, { type FastifyInstance } from "fastify";
import fastifyMultipart from "@fastify/multipart";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const est = vi.hoisted(() => ({ configured: true }));

vi.mock("../src/config.js", async () => {
  const actual = await vi.importActual<typeof import("../src/config.js")>("../src/config.js");
  return {
    ...actual,
    config: {
      ...actual.config,
      estimator: { url: "http://estimator.test:8000", apiKey: "sekret-key", timeoutMs: 1000, uploadTimeoutMs: 1000 },
    },
    get hasEstimator() {
      return est.configured;
    },
  };
});

const { estimatorRoutes, isAllowedEstimatorPath } = await import("../src/routes/estimator.js");

type Call = { url: string; method: string; headers: Record<string, string>; body: string };
let calls: Call[] = [];
let respond: () => Response = () => Response.json([]);

async function readBody(body: unknown): Promise<string> {
  if (body == null) return "";
  if (typeof body === "string") return body;
  return await new Response(body as BodyInit).text();
}

let app: FastifyInstance;
beforeAll(async () => {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: await readBody(init.body),
    });
    return respond();
  });
  app = Fastify();
  await app.register(fastifyMultipart);
  await app.register(estimatorRoutes);
});
afterAll(async () => {
  await app.close();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  calls = [];
  est.configured = true;
  respond = () => Response.json([]);
});

describe("allowlist", () => {
  it("accepts the review screen's paths only", () => {
    expect(isAllowedEstimatorPath("GET", "projects/1/lines")).toBe(true);
    expect(isAllowedEstimatorPath("GET", "pages/5/image")).toBe(true);
    expect(isAllowedEstimatorPath("GET", "projects/1/export.xlsx")).toBe(true);
    expect(isAllowedEstimatorPath("PATCH", "lines/7")).toBe(true);
    expect(isAllowedEstimatorPath("POST", "flags/3/resolve")).toBe(true);
    expect(isAllowedEstimatorPath("POST", "projects/2/uploads")).toBe(true);
    expect(isAllowedEstimatorPath("POST", "projects/2/uploads/complete")).toBe(true);
    expect(isAllowedEstimatorPath("GET", "projects/2/uploads")).toBe(false);
    expect(isAllowedEstimatorPath("POST", "projects/2/uploads/other")).toBe(false);
    expect(isAllowedEstimatorPath("POST", "projects/x/uploads")).toBe(false);
    expect(isAllowedEstimatorPath("POST", "catalogue/import")).toBe(false);
    expect(isAllowedEstimatorPath("GET", "projects/1/../../docs")).toBe(false);
    expect(isAllowedEstimatorPath("DELETE", "projects/1")).toBe(false);
    expect(isAllowedEstimatorPath("PATCH", "projects/1")).toBe(false);
  });

  it("404s a path outside the list without calling the estimator", async () => {
    const r = await app.inject({ method: "POST", url: "/api/estimator/catalogue/import" });
    expect(r.statusCode).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("forwarding", () => {
  it("adds the key server-side and passes the query string through", async () => {
    respond = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png", "cache-control": "private, max-age=3600" } });
    const r = await app.inject({ method: "GET", url: "/api/estimator/pages/5/image?bbox=60.0,90.0,780.0,298.0" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("image/png");
    expect(r.headers["cache-control"]).toBe("private, max-age=3600");
    expect(r.rawPayload.length).toBe(4);
    expect(calls[0].url).toBe("http://estimator.test:8000/pages/5/image?bbox=60.0,90.0,780.0,298.0");
    expect(calls[0].headers["X-API-Key"]).toBe("sekret-key");
    expect(JSON.stringify(r.headers)).not.toContain("sekret-key");
  });

  it("re-sends a JSON body and returns the estimator's error status and detail", async () => {
    respond = () => Response.json({ detail: "width cannot be negative" }, { status: 422 });
    const r = await app.inject({ method: "PATCH", url: "/api/estimator/lines/7", payload: { width: -1, note: "x" } });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toEqual({ detail: "width cannot be negative" });
    expect(calls[0].method).toBe("PATCH");
    expect(calls[0].headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls[0].body)).toEqual({ width: -1, note: "x" });
  });

  it("streams a multipart upload through untouched", async () => {
    respond = () => Response.json({ added: [{ id: 2, filename: "a.pdf", pages: 1 }] }, { status: 201 });
    const boundary = "----leadscoutTest";
    const payload =
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.pdf"\r\n` +
      `Content-Type: application/pdf\r\n\r\n%PDF-1.4 fake\r\n--${boundary}--\r\n`;
    const r = await app.inject({
      method: "POST",
      url: "/api/estimator/projects/1/drawings",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    expect(r.statusCode).toBe(201);
    expect(calls[0].headers["Content-Type"]).toBe(`multipart/form-data; boundary=${boundary}`);
    expect(calls[0].body).toBe(payload);
  });

  it("forwards the direct-upload start and complete calls as JSON", async () => {
    respond = () =>
      Response.json(
        { key: "projects/2/incoming/abc.pdf", upload_url: "https://bucket.example/signed", method: "PUT",
          headers: { "Content-Type": "application/pdf" }, expires_in: 3600 },
        { status: 201 },
      );
    const start = await app.inject({
      method: "POST",
      url: "/api/estimator/projects/2/uploads",
      payload: { filename: "icar.pdf", size: 31_700_000 },
    });
    expect(start.statusCode).toBe(201);
    expect(start.json().upload_url).toBe("https://bucket.example/signed");
    expect(calls[0].url).toBe("http://estimator.test:8000/projects/2/uploads");
    expect(JSON.parse(calls[0].body)).toEqual({ filename: "icar.pdf", size: 31_700_000 });

    respond = () =>
      Response.json({ added: [], skipped: [{ filename: "icar.pdf", reason: "already uploaded as icar.pdf" }] }, { status: 201 });
    const done = await app.inject({
      method: "POST",
      url: "/api/estimator/projects/2/uploads/complete",
      payload: { key: "projects/2/incoming/abc.pdf", filename: "icar.pdf" },
    });
    expect(done.statusCode).toBe(201);
    expect(done.json().skipped).toHaveLength(1);
    expect(calls[1].url).toBe("http://estimator.test:8000/projects/2/uploads/complete");
    expect(calls[1].headers["X-API-Key"]).toBe("sekret-key");
  });

  it("passes the export download headers back", async () => {
    respond = () =>
      new Response("xlsx-bytes", {
        headers: {
          "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "content-disposition": 'attachment; filename="Penawaran-DEMO.xlsx"',
          "set-cookie": "should=not-pass",
        },
      });
    const r = await app.inject({ method: "GET", url: "/api/estimator/projects/1/export.xlsx" });
    expect(r.headers["content-disposition"]).toBe('attachment; filename="Penawaran-DEMO.xlsx"');
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect(r.payload).toBe("xlsx-bytes");
  });
});

describe("failure modes", () => {
  it("503s when the estimator is not configured", async () => {
    est.configured = false;
    const r = await app.inject({ method: "GET", url: "/api/estimator/projects" });
    expect(r.statusCode).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it("502s when the estimator cannot be reached", async () => {
    respond = () => {
      throw new TypeError("fetch failed");
    };
    const r = await app.inject({ method: "GET", url: "/api/estimator/projects" });
    expect(r.statusCode).toBe(502);
  });
});
