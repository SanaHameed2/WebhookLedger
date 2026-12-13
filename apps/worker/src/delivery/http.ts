import { performance } from "node:perf_hooks";
import { Agent, request } from "undici";
import { errorClassForStatus, isSuccessStatus, parseRetryAfterMs, redact, validateDestinationUrl } from "@wl/domain";
import { BLOCKED_ADDRESS_CODE, makeSafeLookup, systemResolver, type Resolver } from "./safe-lookup.js";

export type HttpOutcome = "success" | "http_error" | "timeout" | "network_error" | "ssrf_blocked";

export interface HttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}

export interface HttpResult {
  readonly outcome: HttpOutcome;
  readonly httpStatus: number | null;
  readonly latencyMs: number;
  readonly errorClass: string | null;
  /** Already redacted and length-limited. */
  readonly errorMessage: string | null;
  /** First bytes of the response body, redacted. */
  readonly snippet: string | null;
  readonly retryAfterMs: number | undefined;
}

export interface HttpDeliverer {
  deliver(req: HttpRequest): Promise<HttpResult>;
  close(): Promise<void>;
}

export interface DelivererOptions {
  /** Development/test only: permit http:// and private addresses. Never true in production (config refuses). */
  readonly allowPrivateNetworks: boolean;
  readonly resolver?: Resolver;
  readonly maxSnippetBytes?: number;
}

const TIMEOUT_CODES = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"]);

function codeOf(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { code?: unknown; cause?: unknown };
  if (typeof e.code === "string") return e.code;
  return e.cause !== undefined ? codeOf(e.cause) : undefined;
}

function nameOf(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : undefined;
}

async function readCapped(body: AsyncIterable<Uint8Array> & { destroy(error?: Error): unknown }, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      const buf = Buffer.from(chunk);
      chunks.push(buf.subarray(0, Math.max(0, maxBytes - total)));
      total += buf.length;
      if (total >= maxBytes) break;
    }
  } finally {
    body.destroy(); // never download the rest of an arbitrarily large response
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Outbound HTTP for webhook deliveries.
 *  - Redirects are NOT followed (a 3xx is a permanent failure): following them would let a destination bounce
 *    the request to an internal address.
 *  - Hostnames are resolved by makeSafeLookup, which rejects any internal address and pins the connection to
 *    the validated IP (DNS-rebinding defence). The URL is also re-validated at delivery time, because the
 *    stored value may predate a policy change or have been written by other means.
 *  - Hard timeouts and a response-size cap bound the resources one slow or hostile destination can use.
 */
export function createHttpDeliverer(opts: DelivererOptions): HttpDeliverer {
  const maxSnippet = opts.maxSnippetBytes ?? 2048;
  const agent = new Agent({
    connect: { lookup: makeSafeLookup(opts.resolver ?? systemResolver, { allowPrivate: opts.allowPrivateNetworks }), timeout: 10_000 },
    keepAliveTimeout: 10_000,
  });

  return {
    async deliver(req) {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      const fail = (outcome: HttpOutcome, errorClass: string, message: string): HttpResult => ({
        outcome, httpStatus: null, latencyMs: elapsed(), errorClass, errorMessage: redact(message), snippet: null, retryAfterMs: undefined,
      });

      const check = validateDestinationUrl(req.url, opts.allowPrivateNetworks ? { allowHttp: true, allowPrivateNetworks: true } : {});
      if (!check.ok) return fail("ssrf_blocked", "ssrf_blocked", `destination rejected by URL policy: ${check.reason}`);

      try {
        const res = await request(req.url, {
          method: "POST",
          headers: { ...req.headers },
          body: req.body,
          dispatcher: agent,
          headersTimeout: req.timeoutMs,
          bodyTimeout: req.timeoutMs,
          signal: AbortSignal.timeout(req.timeoutMs),
        });
        const snippet = redact(await readCapped(res.body, maxSnippet), maxSnippet);
        const status = res.statusCode;
        const header = res.headers["retry-after"];
        const retryAfterMs = parseRetryAfterMs(typeof header === "string" ? header : undefined, Date.now());
        if (isSuccessStatus(status)) {
          return { outcome: "success", httpStatus: status, latencyMs: elapsed(), errorClass: null, errorMessage: null, snippet, retryAfterMs: undefined };
        }
        return { outcome: "http_error", httpStatus: status, latencyMs: elapsed(), errorClass: errorClassForStatus(status), errorMessage: `destination responded ${status}`, snippet, retryAfterMs };
      } catch (err) {
        const code = codeOf(err);
        if (code === BLOCKED_ADDRESS_CODE) return fail("ssrf_blocked", "ssrf_blocked", err instanceof Error ? err.message : "blocked address");
        const name = nameOf(err);
        if (name === "TimeoutError" || name === "AbortError" || (code !== undefined && TIMEOUT_CODES.has(code))) {
          return fail("timeout", "timeout", `no complete response within ${req.timeoutMs} ms`);
        }
        return fail("network_error", "network_error", `${code ?? name ?? "error"}: ${err instanceof Error ? err.message : "request failed"}`);
      }
    },
    close: () => agent.close(),
  };
}
