import { test, expect, describe, afterAll } from "bun:test";
import fc from "fast-check";
import { send, classify, retryAfterMs, backoffMs, MAX_RETRY_AFTER_MS } from "./transport";
import { HttpError, InvalidResponse, TransportError } from "./errors";

describe("classify", () => {
  const now = Date.parse("2026-12-02T10:00:00Z");
  const http = (status: number, headers: Record<string, string> = {}) => new HttpError(status, headers, `HTTP ${status}`);

  test.each([
    [429, {}, undefined],
    [503, {}, undefined],
    [429, { "retry-after": "3" }, 3000],
    [503, { "retry-after": "Wed, 02 Dec 2026 10:00:10 GMT" }, 10_000],
  ])("%i is always retried, after Retry-After, and throttles the run", (status, headers, afterMs) => {
    for (const idempotent of [true, false]) {
      expect(classify(http(status, headers), idempotent, now)).toEqual({ kind: "retry", afterMs, throttled: true });
    }
  });

  test("a Retry-After too long to wait for ends the run", () => {
    const verdict = classify(http(429, { "retry-after": String(MAX_RETRY_AFTER_MS / 1000 + 1) }), true, now);
    expect(verdict).toMatchObject({ kind: "stop", reason: expect.stringContaining("retry after 2026-12-02T10:05:01") });
  });

  test.each([401, 407])("%i ends the run", (status) => {
    expect(classify(http(status), true, now)).toMatchObject({ kind: "stop" });
  });

  test.each([408, 500, 502, 504])("%i is retried only for idempotent requests", (status) => {
    expect(classify(http(status), true, now)).toEqual({ kind: "retry", throttled: false });
    expect(classify(http(status), false, now)).toEqual({ kind: "fail" });
  });

  test.each([400, 403, 404, 405, 409, 410, 422, 501])("%i is never retried", (status) => {
    expect(classify(http(status), true, now)).toEqual({ kind: "fail" });
  });

  test("a dropped connection is retried only if idempotent; one that never opened, always", () => {
    expect(classify(new TransportError("reset", true), true)).toEqual({ kind: "retry", throttled: false });
    expect(classify(new TransportError("reset", true), false)).toEqual({ kind: "fail" });
    expect(classify(new TransportError("refused", false), false)).toEqual({ kind: "retry", throttled: false });
  });

  test("a rejected 2xx is retried when the step says asking again could help", () => {
    expect(classify(new InvalidResponse("bad sample", true), true)).toEqual({ kind: "retry", throttled: false });
    expect(classify(new InvalidResponse("not JSON", false), true)).toEqual({ kind: "fail" });
  });

  test("anything else is a bug, and never retried", () => {
    expect(classify(new TypeError("undefined is not a function"), true)).toEqual({ kind: "fail" });
  });
});

test.each([
  ["120", 120_000],
  ["0", 0],
  ["Wed, 02 Dec 2026 10:01:00 GMT", 60_000],
  ["Wednesday, 02-Dec-26 10:01:00 GMT", 60_000],
  ["Wed Dec  2 10:01:00 2026", 60_000],
  ["Wed, 02 Dec 2026 09:00:00 GMT", 0],
  ["2026-12-02T10:01:00Z", undefined],
  ["1.5", undefined],
  ["-1", undefined],
  ["soon", undefined],
  [undefined, undefined],
])("Retry-After %p waits %p ms", (value, expected) => {
  expect(retryAfterMs(value, Date.parse("2026-12-02T10:00:00Z"))).toBe(expected);
});

test("backoff is full jitter under an exponential cap", () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 40 }), (attempt) => {
      const ms = backoffMs(attempt, 1000, 30_000);
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThan(Math.min(30_000, 1000 * 2 ** attempt));
    })
  );
});

describe("send", () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/echo") {
        const headers = new Headers({ "content-type": "application/json" });
        headers.append("set-cookie", "session=secret");
        const echo = { method: req.method, auth: req.headers.get("authorization"), body: await req.text() };
        return new Response(JSON.stringify(echo), { headers });
      }
      if (path === "/missing") return Response.json({ message: "Not Found" }, { status: 404 });
      if (path === "/slow") return Bun.sleep(1000).then(() => new Response("late"));
      return new Response(null, { status: 500 });
    },
  });
  // Accepts the connection, then drops it without answering.
  const dropper = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end() } });
  afterAll(() => {
    server.stop(true);
    dropper.stop(true);
  });
  const url = (path: string) => new URL(path, server.url).href;

  test("sends the request as given and returns the response, without cookies", async () => {
    const res = await send(
      { method: "POST", url: url("/echo"), headers: { authorization: "Bearer t" }, body: '{"q":1}' },
      { timeoutMs: 5000 }
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ method: "POST", auth: "Bearer t", body: '{"q":1}' });
    expect(res.headers["content-type"]).toBe("application/json");
    expect(res.headers).not.toHaveProperty("set-cookie");
  });

  test("a non-2xx response is an HttpError carrying the status and the API's explanation", async () => {
    const error = await send({ method: "GET", url: url("/missing"), headers: {} }, { timeoutMs: 5000 }).catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(404);
    expect(error.message).toBe('HTTP 404 Not Found: {"message":"Not Found"}');
  });

  test("a timeout is a TransportError that may have reached the server", async () => {
    const error = await send({ method: "GET", url: url("/slow"), headers: {} }, { timeoutMs: 50 }).catch((e) => e);
    expect(error).toBeInstanceOf(TransportError);
    expect(error.sent).toBe(true);
    expect(error.message).toContain("within 0.05s");
  });

  test("aborting rejects with the abort reason, not a transport error", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("Interrupted")), 20);
    const error = await send({ method: "GET", url: url("/slow"), headers: {} }, { timeoutMs: 5000, signal: controller.signal }).catch((e) => e);
    expect(error).not.toBeInstanceOf(TransportError);
    expect(error.message).toBe("Interrupted");
  });

  test("a refused connection sent nothing; a dropped one might have", async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response() });
    const closedUrl = closed.url.href;
    closed.stop(true);
    const refused = await send({ method: "POST", url: closedUrl, headers: {} }, { timeoutMs: 5000 }).catch((e) => e);
    expect(refused).toBeInstanceOf(TransportError);
    expect(refused.sent).toBe(false);

    const dropped = await send({ method: "POST", url: `http://127.0.0.1:${dropper.port}/`, headers: {} }, { timeoutMs: 5000 }).catch((e) => e);
    expect(dropped).toBeInstanceOf(TransportError);
    expect(dropped.sent).toBe(true);
  });
});
