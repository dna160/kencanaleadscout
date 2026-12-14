/**
 * Mirae Estimator — server-side proxy for the /estimator review screen.
 *
 * The estimator is its own Railway service (`mirae-estimator`): it parses the
 * drawing PDFs, calls the models and prices the lines. LeadScout never does any
 * of that. These routes only forward the review screen's requests to the
 * estimator's HTTP API and add the `X-API-Key` header, so the key stays on the
 * server and the browser talks to LeadScout alone.
 *
 *   /api/estimator/<estimator path>  →  ${ESTIMATOR_URL}/<estimator path>
 *
 * Only the paths the review screen uses are forwarded (ALLOWED below); anything
 * else is a 404 here, so LeadScout does not become an open door to the whole
 * estimator API (catalogue import, for one, stays out).
 *
 * GET   projects · projects/:id · projects/:id/{lines,flags,pages,corrections,export.xlsx}
 *       pages/:id/image?bbox= · catalogue/items
 * POST  projects · projects/:id/run[?force=true] · flags/:id/{resolve,reopen}
 *       projects/:id/uploads · projects/:id/uploads/complete  (direct-to-bucket upload)
 *       projects/:id/drawings (multipart PDFs; fallback when the estimator has no bucket)
 * PATCH lines/:id
 *
 * Drawing PDFs normally never pass through here: /uploads returns a one-time
 * signed URL and the browser PUTs the file straight to the estimator's bucket,
 * then calls /uploads/complete. Streaming a 30 MB set through LeadScout and the
 * estimator took minutes or stalled; the direct PUT takes seconds. The signed
 * URL comes back in a response body, which this proxy never logs.
 *
 * Errors from the estimator pass through unchanged (status + JSON `detail`).
 * 503 when ESTIMATOR_URL / ESTIMATOR_API_KEY are not set, 502/504 when the
 * estimator cannot be reached in time.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config, hasEstimator } from "../config.js";

const ALLOWED: Record<string, RegExp[]> = {
  GET: [
    /^projects$/,
    /^projects\/\d+$/,
    /^projects\/\d+\/(lines|flags|pages|corrections|export\.xlsx)$/,
    /^pages\/\d+\/image$/,
    /^catalogue\/items$/,
  ],
  POST: [
    /^projects$/,
    /^projects\/\d+\/(drawings|run|uploads|uploads\/complete)$/,
    /^flags\/\d+\/(resolve|reopen)$/,
  ],
  PATCH: [/^lines\/\d+$/],
};

/** Response headers worth passing back; everything else (server, cookies…) is dropped. */
const PASS_HEADERS = ["content-type", "content-disposition", "cache-control"];

export function isAllowedEstimatorPath(method: string, path: string): boolean {
  return (ALLOWED[method] ?? []).some((re) => re.test(path));
}

async function forward(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  if (!hasEstimator) {
    return reply.code(503).send({
      detail: "Estimator belum dikonfigurasi di LeadScout (ESTIMATOR_URL dan ESTIMATOR_API_KEY).",
    });
  }
  const path = (req.params as { "*": string })["*"] ?? "";
  if (!isAllowedEstimatorPath(req.method, path)) {
    return reply.code(404).send({ detail: "Not found" });
  }

  const rawUrl = req.raw.url ?? "";
  const q = rawUrl.indexOf("?");
  const target = `${config.estimator.url}/${path}${q === -1 ? "" : rawUrl.slice(q)}`;

  const headers: Record<string, string> = { "X-API-Key": config.estimator.apiKey, Accept: "*/*" };
  let body: RequestInit["body"];
  let upload = false;
  const contentType = req.headers["content-type"] ?? "";
  if (req.method !== "GET") {
    if (contentType.startsWith("multipart/form-data")) {
      // @fastify/multipart's parser leaves the stream unread, so the PDFs go
      // straight through without being buffered or parsed here.
      upload = true;
      headers["Content-Type"] = contentType;
      if (req.headers["content-length"]) headers["Content-Length"] = String(req.headers["content-length"]);
      body = req.raw as unknown as RequestInit["body"];
    } else if (req.body !== undefined && req.body !== null) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(req.body);
    }
  }

  const timeoutMs = upload ? config.estimator.uploadTimeoutMs : config.estimator.timeoutMs;
  let res: Response;
  try {
    res = await globalThis.fetch(target, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
      // Required by undici when the body is a stream.
      ...(upload ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (err) {
    const timedOut = (err as Error)?.name === "TimeoutError";
    req.log.warn({ err: (err as Error)?.message, path }, "estimator request failed");
    return reply.code(timedOut ? 504 : 502).send({
      detail: timedOut ? "Estimator tidak menjawab tepat waktu." : "Estimator tidak bisa dihubungi.",
    });
  }

  reply.code(res.status);
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) reply.header(h, v);
  }
  return reply.send(Buffer.from(await res.arrayBuffer()));
}

export async function estimatorRoutes(app: FastifyInstance): Promise<void> {
  app.route({ method: ["GET", "POST", "PATCH"], url: "/api/estimator/*", handler: forward });
}
