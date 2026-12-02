/**
 * HTTP transport and retry policy (RFC 9110). `send` makes exactly one attempt;
 * the engine decides from `classify` whether and when to make another.
 */
import { STATUS_CODES } from "node:http";
import type { HttpRequest, HttpResponse } from "./step";
import { HttpError, InvalidResponse, TransportError } from "./errors";

export interface SendOptions {
  readonly timeoutMs: number;
  /** Aborts the request; `send` then rejects with the signal's reason. */
  readonly signal?: AbortSignal;
}

/** Send one request. A non-2xx response throws `HttpError`; no response at all throws `TransportError`. */
export async function send(req: HttpRequest, { timeoutMs, signal }: SendOptions): Promise<HttpResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const host = new URL(req.url).host;
  let res: Response;
  let body: string;
  try {
    res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    body = await res.text();
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (timeout.aborted) throw new TransportError(`no response from ${host} within ${timeoutMs / 1000}s`, true);
    const code = (error as { code?: unknown }).code;
    if (code === "ConnectionRefused") throw new TransportError(`couldn't connect to ${host}`, false);
    if (code === "ECONNRESET") throw new TransportError(`${host} closed the connection`, true);
    throw new TransportError(`request to ${host} failed: ${(error as Error).message}`, true);
  }

  // Cookies are session state, not data: they never leave the transport.
  const headers = Object.fromEntries([...res.headers].filter(([name]) => name !== "set-cookie"));
  if (res.status < 200 || res.status > 299) {
    const reason = res.statusText || STATUS_CODES[res.status] || "";
    throw new HttpError(res.status, headers, `HTTP ${res.status} ${reason}`.trimEnd() + excerpt(body));
  }
  return { status: res.status, headers, body };
}

/** The start of an error body, on one line: APIs explain errors there. */
function excerpt(body: string, max = 300): string {
  const flat = body.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return `: ${flat.length > max ? `${flat.slice(0, max)}…` : flat}`;
}

/** What to do after a failed attempt. */
export type Verdict =
  /** Try again: after `afterMs` if the server said when; `throttled` pauses every request, not just this one. */
  | { readonly kind: "retry"; readonly afterMs?: number; readonly throttled: boolean }
  /** Give up on this request; the row gets the error, and the next run asks again. */
  | { readonly kind: "fail" }
  /** Give up on the run: every other request would fail the same way. */
  | { readonly kind: "stop"; readonly reason: string };

/** Waits longer than this end the run rather than holding it open: rerun later instead. */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;

/**
 * Whether a failed attempt is worth repeating (RFC 9110):
 * - 429 and 503 mean the request wasn't processed, so it's always retried, after `Retry-After`.
 * - Timeouts, dropped connections, 408, 500, 502 and 504 leave it unknown whether the request
 *   took effect, so only idempotent requests (§9.2.2) are repeated.
 * - A connection that never opened sent nothing, so any request is retried.
 * - 401 and 407 are about credentials, not the row, so they end the run.
 * - Other 4xx won't change on a retry; a 2xx the step rejects is retried if it says so.
 */
export function classify(error: unknown, idempotent: boolean, now = Date.now()): Verdict {
  const retry: Verdict = { kind: "retry", throttled: false };
  if (error instanceof HttpError) {
    const { status } = error;
    if (status === 401 || status === 407) return { kind: "stop", reason: error.message };
    if (status === 429 || status === 503) {
      const afterMs = retryAfterMs(error.headers["retry-after"], now);
      if (afterMs !== undefined && afterMs > MAX_RETRY_AFTER_MS) {
        return { kind: "stop", reason: `${error.message} (retry after ${new Date(now + afterMs).toISOString()})` };
      }
      return { kind: "retry", afterMs, throttled: true };
    }
    if (status === 408 || status === 500 || status === 502 || status === 504) return idempotent ? retry : { kind: "fail" };
    return { kind: "fail" };
  }
  if (error instanceof TransportError) return idempotent || !error.sent ? retry : { kind: "fail" };
  if (error instanceof InvalidResponse) return error.retryable ? retry : { kind: "fail" };
  return { kind: "fail" };
}

/** Milliseconds to wait from a `Retry-After` value: delay-seconds or an HTTP-date (RFC 9110 §10.2.3). */
export function retryAfterMs(value: string | undefined, now = Date.now()): number | undefined {
  if (value === undefined) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = parseHttpDate(value);
  return at === undefined ? undefined : Math.max(0, at - now);
}

// RFC 9110 §5.6.7: IMF-fixdate, and the obsolete RFC 850 and asctime forms recipients must accept.
const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const RFC850_DATE = /^[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const ASCTIME_DATE = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;

function parseHttpDate(value: string): number | undefined {
  let text: string;
  if (IMF_FIXDATE.test(value) || RFC850_DATE.test(value)) text = value;
  else if (ASCTIME_DATE.test(value)) text = `${value} GMT`; // asctime has no zone; HTTP dates are UTC
  else return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : at;
}

/** Exponential backoff with full jitter: a random wait in [0, min(cap, base × 2^attempt)). */
export function backoffMs(attempt: number, baseMs = 1000, capMs = 30_000): number {
  return Math.random() * Math.min(capMs, baseMs * 2 ** attempt);
}
