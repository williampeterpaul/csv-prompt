/**
 * End to end: the CLI against a local API that counts every request and can
 * inject faults. The assertions are invariants, checked against the server's
 * own counts rather than the CLI's report.
 */
import { test, expect, describe, beforeEach, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTable } from "../src/table";

const CLI = join(import.meta.dir, "..", "src", "index.ts");

// ── The API ────────────────────────────────────────────────────────────────

type Fault = "429" | "503" | "500" | "slow" | "drop";
const FAULTS: Fault[] = ["429", "503", "500", "slow", "drop"];

const api = {
  /** Every request, as "METHOD /path?query body". */
  log: [] as string[],
  /** While set, the first attempt at each request after this point in the log fails with a fault picked from the request. */
  faultsFrom: undefined as number | undefined,
  /** Milliseconds every response waits. */
  delay: 0,
};
const injectFaults = () => (api.faultsFrom = api.log.length);

function faultFor(key: string): Fault {
  let h = 0;
  for (const c of key) h = (h * 31 + c.codePointAt(0)!) >>> 0;
  return FAULTS[h % FAULTS.length]!;
}

const server = Bun.serve({
  port: 0,
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.text() : "";
    const key = `${req.method} ${url.pathname}${url.search}${body ? ` ${body}` : ""}`;
    api.log.push(key);
    if (api.delay) await Bun.sleep(api.delay);

    if (api.faultsFrom !== undefined && api.log.slice(api.faultsFrom).filter((k) => k === key).length === 1) {
      const fault = url.pathname === "/search" ? "502" : faultFor(key);
      if (fault === "429") return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
      if (fault === "503") return new Response("busy", { status: 503 });
      if (fault === "500" || fault === "502") return new Response("oops", { status: Number(fault) });
      if (fault === "slow") await Bun.sleep(1500);
      if (fault === "drop") {
        return new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{"tru')), c.error(new Error("drop"))) }), {
          headers: { "content-type": "application/json" },
        });
      }
    }

    if (url.pathname.startsWith("/orgs/")) {
      const org = decodeURIComponent(url.pathname.slice("/orgs/".length));
      if (org === "missing") return Response.json({ message: "Not Found" }, { status: 404 });
      if (org === "html") return new Response("<!doctype html><p>Sign in", { headers: { "content-type": "text/html" } });
      return Response.json({ login: org, name: org.toUpperCase(), size: [...org].length, tags: [org.slice(0, 1)], meta: { "a/b": "slash", note: null } });
    }
    if (url.pathname === "/search" && req.method === "POST") {
      const { q } = JSON.parse(body);
      return Response.json({ hits: [{ title: `About ${q}` }], total: 1 });
    }
    if (url.pathname === "/private") return Response.json({ message: "Bad credentials" }, { status: 401 });
    return new Response("no route", { status: 404 });
  },
});
afterAll(() => server.stop(true));
const base = server.url.href.replace(/\/$/, "");

// ── Running the CLI ─────────────────────────────────────────────────────────

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "csv-prompt-e2e-"));
  api.log = [];
  api.faultsFrom = undefined;
  api.delay = 0;
});

interface Result {
  code: number;
  stdout: string;
  stderr: string;
  /** Requests the server received during this run. */
  requests: string[];
}

async function cli(args: string[], { stdin, signals = [] }: { stdin?: string; signals?: { afterRequests: number; signal: NodeJS.Signals }[] } = {}): Promise<Result> {
  const before = api.log.length;
  const proc = Bun.spawn(["bun", CLI, ...args], { cwd: dir, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const watching = signals.map(async ({ afterRequests, signal }) => {
    while (api.log.length - before < afterRequests && proc.exitCode === null) await Bun.sleep(5);
    proc.kill(signal);
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  await Promise.all(watching);
  return { code, stdout, stderr, requests: api.log.slice(before) };
}

const csv = (path: string) => Bun.file(join(dir, path)).text();
const write = (path: string, text: string) => Bun.write(join(dir, path), text);

const ORGS = ["acme", "Beta Inc", "acme", "café", "naïve/slash", 'quote"d', "comma,co", "日本", "a+b&c=d", "😀", "missing", "x".repeat(30)];
const orgsCsv = () => ["org", ...ORGS.map((o) => (/[",]/.test(o) ? `"${o.replaceAll('"', '""')}"` : o))].join("\n") + "\n";
const EXTRACT = JSON.stringify({ name: "/name", size: "/size", first_tag: "/tags/0", tags: "/tags", slash: "/meta/a~1b", note: "/meta/note", absent: "/nope" });
const orgs = (...extra: string[]) => ["http", "orgs.csv", "--url", `${base}/orgs/{org}`, "--extract", EXTRACT, "--timeout", "0.5", ...extra];

// ── Invariants ──────────────────────────────────────────────────────────────

describe("the output is a function of the input and the stored responses", () => {
  test("a run under injected faults converges to the fault-free output", async () => {
    await write("orgs.csv", orgsCsv());
    const clean = await cli(orgs("-o", "clean.csv", "--store", "clean.sqlite"));
    expect(clean.code).toBe(1); // "missing" is a 404
    expect(clean.requests).toHaveLength(new Set(ORGS).size);

    injectFaults();
    const faulty = await cli(orgs("-o", "faulty.csv", "--store", "faulty.sqlite", "--retries", "3"));
    expect(faulty.code).toBe(1);
    expect(await csv("faulty.csv")).toBe(await csv("clean.csv"));
    expect(faulty.requests.length).toBeGreaterThan(new Set(ORGS).size);
  }, 20_000);

  test("a second run sends nothing and writes the same bytes", async () => {
    await write("orgs.csv", orgsCsv());
    await cli(orgs("-o", "first.csv"));
    const second = await cli(orgs("-o", "second.csv"));
    expect(second.requests.filter((r) => !r.includes("/missing"))).toEqual([]); // failures are asked again
    expect(await csv("second.csv")).toBe(await csv("first.csv"));
  });

  test("concurrency doesn't change the output", async () => {
    await write("orgs.csv", orgsCsv());
    api.delay = 20;
    await cli(orgs("-o", "one.csv", "--store", "one.sqlite", "--concurrency", "1"));
    await cli(orgs("-o", "many.csv", "--store", "many.sqlite", "--concurrency", "16"));
    expect(await csv("many.csv")).toBe(await csv("one.csv"));
  });

  test("changing what's extracted sends nothing", async () => {
    await write("orgs.csv", orgsCsv());
    await cli(orgs());
    const rerun = await cli(["http", "orgs.csv", "--url", `${base}/orgs/{org}`, "--extract", '{"login": "/login"}', "-o", "logins.csv"]);
    expect(rerun.requests.filter((r) => !r.includes("/missing"))).toEqual([]);
    const out = parseTable(await csv("logins.csv"));
    expect(out.headers).toEqual(["org", "login", "_error"]);
    expect(out.rows[3]).toEqual({ org: "café", login: "café", _error: "" });
  });

  test("only rows whose request changed are sent again", async () => {
    await write("orgs.csv", "org\nacme\nbeta\ngamma\n");
    await cli(orgs());
    await write("orgs.csv", "org\nacme\nbeta-two\ngamma\ndelta\nacme\n");
    const rerun = await cli(orgs());
    expect(rerun.requests.sort()).toEqual(["GET /orgs/beta-two", "GET /orgs/delta"]);
  });

  test("--refresh sends everything again", async () => {
    await write("orgs.csv", "org\nacme\nbeta\n");
    await cli(orgs());
    expect((await cli(orgs("--refresh"))).requests).toHaveLength(2);
  });
});

describe("cells", () => {
  test("values are encoded into the URL and decoded into cells, JSON for structures", async () => {
    await write("orgs.csv", orgsCsv());
    const { code } = await cli(orgs());
    expect(code).toBe(1);
    const out = parseTable(await csv("orgs.out.csv"));
    expect(out.headers).toEqual(["org", "name", "size", "first_tag", "tags", "slash", "note", "absent", "_error"]);
    const byOrg = Object.fromEntries(out.rows.map((r) => [r.org, r]));
    expect(byOrg["naïve/slash"]).toEqual({ org: "naïve/slash", name: "NAÏVE/SLASH", size: "11", first_tag: "n", tags: '["n"]', slash: "slash", note: "", absent: "", _error: "" });
    expect(byOrg["😀"]!.size).toBe("1");
    expect(byOrg['quote"d']!.name).toBe('QUOTE"D');
    expect(byOrg.missing!._error).toBe('HTTP 404 Not Found: {"message":"Not Found"}');
    expect(out.rows.map((r) => r.org)).toEqual(ORGS); // input order, duplicates kept
  });

  test("the summary names pointers that never matched", async () => {
    await write("orgs.csv", "org\nacme\nbeta\n");
    const { stderr } = await cli(orgs());
    expect(stderr).toContain(`"absent" (/nope) wasn't in 2 of 2 responses`);
  });

  test("a response that isn't JSON fails its row without a retry", async () => {
    await write("orgs.csv", "org\nhtml\n");
    const { code, requests } = await cli(orgs());
    expect(code).toBe(1);
    expect(requests).toHaveLength(1);
    expect(parseTable(await csv("orgs.out.csv")).rows[0]!._error).toBe("The response isn't JSON (text/html): <!doctype html><p>Sign in");
  });
});

describe("retries follow HTTP semantics", () => {
  test("a POST is never repeated after a 502, and the next run sends it again", async () => {
    await write("q.csv", "q\nrockets\n");
    injectFaults();
    const args = ["http", "q.csv", "--url", `${base}/search`, "-d", '{"q": "{q}"}', "--extract", '{"title": "/hits/0/title"}'];
    const first = await cli(args);
    expect(first.code).toBe(1);
    expect(first.requests).toEqual(['POST /search {"q":"rockets"}']);
    expect(parseTable(await csv("q.out.csv")).rows[0]!._error).toBe("HTTP 502 Bad Gateway: oops");

    const second = await cli(args);
    expect(second.code).toBe(0);
    expect(second.requests).toHaveLength(1);
    expect(parseTable(await csv("q.out.csv")).rows[0]!.title).toBe("About rockets");
  });

  test("401 stops the run instead of failing every row", async () => {
    await write("orgs.csv", ["org", ...Array.from({ length: 40 }, (_, i) => `o${i}`)].join("\n"));
    const { code, requests, stderr } = await cli(["http", "orgs.csv", "--url", `${base}/private?o={org}`, "--extract", '{"x": "/x"}', "--concurrency", "2"]);
    expect(code).toBe(1);
    expect(requests.length).toBeLessThanOrEqual(3);
    expect(stderr).toContain("Stopped early: HTTP 401 Unauthorized");
    const errors = parseTable(await csv("orgs.out.csv")).rows.map((r) => r._error ?? "");
    expect(errors.filter((e) => e.startsWith("Not sent: HTTP 401")).length).toBeGreaterThan(30);
  });
});

describe("interruptions lose nothing that was paid for", () => {
  test("Ctrl-C lets requests in flight finish, writes the output, and a rerun completes it", async () => {
    await write("orgs.csv", ["org", ...Array.from({ length: 12 }, (_, i) => `o${i}`)].join("\n"));
    api.delay = 150;
    const first = await cli(orgs("--concurrency", "2"), { signals: [{ afterRequests: 3, signal: "SIGINT" }] });
    expect(first.code).toBe(130);
    const partial = parseTable(await csv("orgs.out.csv")).rows;
    const done = partial.filter((r) => r.name).length;
    expect(done).toBe(first.requests.length); // every request sent was stored
    expect(partial.filter((r) => r._error === "Interrupted")).toHaveLength(12 - done);

    const rerun = await cli(orgs());
    expect(rerun.code).toBe(0);
    expect(rerun.requests).toHaveLength(12 - done);
  }, 15_000);

  test("after a kill -9, a rerun sends exactly what wasn't stored and converges", async () => {
    await write("orgs.csv", ["org", ...Array.from({ length: 12 }, (_, i) => `o${i}`)].join("\n"));
    await cli(orgs("-o", "clean.csv", "--store", "clean.sqlite"));

    api.delay = 100;
    const killed = await cli(orgs("--concurrency", "1"), { signals: [{ afterRequests: 4, signal: "SIGKILL" }] });
    expect(killed.code).not.toBe(0);
    expect(existsSync(join(dir, "orgs.out.csv"))).toBe(false); // never half a file

    const db = new Database(join(dir, ".csv-prompt", "store.sqlite"));
    const stored = db.query<{ n: number }, []>("SELECT count(*) AS n FROM exchanges").get()!.n;
    db.close();
    expect(stored).toBeLessThan(killed.requests.length + 1);

    api.delay = 0;
    const rerun = await cli(orgs());
    expect(rerun.code).toBe(0);
    expect(rerun.requests).toHaveLength(12 - stored);
    expect(await csv("orgs.out.csv")).toBe(await csv("clean.csv"));
  }, 15_000);
});

describe("composition", () => {
  test("stdin to stdout, and a failed row passes through the next step unsent", async () => {
    await write("orgs.csv", "org\nacme\nmissing\n");
    const first = await cli(["http", "-", "--url", `${base}/orgs/{org}`, "--extract", '{"name": "/name"}'], { stdin: await csv("orgs.csv") });
    expect(first.code).toBe(1);
    const second = await cli(["http", "-", "--url", `${base}/orgs/{name}`, "--extract", '{"upper": "/name"}'], { stdin: first.stdout });
    expect(second.requests).toEqual(["GET /orgs/ACME"]);
    const out = parseTable(second.stdout);
    expect(out.headers).toEqual(["org", "name", "upper", "_error"]);
    expect(out.rows[1]).toEqual({ org: "missing", name: "", upper: "", _error: 'HTTP 404 Not Found: {"message":"Not Found"}' });
  });

  test("a dry run sends nothing and creates no store", async () => {
    await write("orgs.csv", "org\nacme\n");
    const { code, stderr, requests } = await cli(orgs("--dry-run"));
    expect(code).toBe(0);
    expect(requests).toEqual([]);
    expect(stderr).toContain(`GET ${base}/orgs/acme`);
    expect(existsSync(join(dir, ".csv-prompt"))).toBe(false);
  });
});

describe("usage errors exit 2 before anything is sent", () => {
  test.each([
    ["an unknown column", ["--url", `${base}/orgs/{nope}`], `"nope" isn't a column`],
    ["a malformed template", ["--url", `${base}/orgs/{org`], "URI template"],
    ["an invalid pointer", ["--extract", '{"x": "name"}'], 'Column "x"'],
    ["an output that's already a column", ["--extract", '{"org": "/login"}'], 'already has "org"'],
    ["writing over the input", ["-o", "orgs.csv"], "Write to a new file"],
    ["a body on GET", ["-X", "GET", "-d", "{}"], "can't have a body"],
  ])("%s", async (_, flags, message) => {
    await write("orgs.csv", "org\nacme\n");
    const args = ["http", "orgs.csv", "--url", `${base}/orgs/{org}`, "--extract", '{"name": "/name"}'];
    for (let i = 0; i < flags.length; i += 2) {
      const at = args.indexOf(flags[i]!);
      if (at >= 0) args[at + 1] = flags[i + 1]!;
      else args.push(flags[i]!, flags[i + 1]!);
    }
    const { code, stderr, requests } = await cli(args);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(requests).toEqual([]);
  });
});
