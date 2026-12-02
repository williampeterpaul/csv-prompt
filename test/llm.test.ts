/**
 * End to end: the llm command against a local stand-in for the providers'
 * Responses and Chat Completions APIs, which records every request.
 */
import { test, expect, describe, beforeEach, afterAll } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTable } from "../src/table";

const CLI = join(import.meta.dir, "..", "src", "index.ts");
const SCHEMA = join(import.meta.dir, "..", "examples", "schema.json");
const KEY = "test-key-that-must-not-be-stored";

interface Seen {
  path: string;
  auth: string | null;
  body: Record<string, any>;
}
const provider = { log: [] as Seen[], servedModel: undefined as string | undefined, flaked: false };

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const body = (await req.json()) as Record<string, any>;
    provider.log.push({ path, auth: req.headers.get("authorization"), body });
    const user = path.endsWith("/responses") ? body.input[1].content : body.messages[1].content;
    const row = JSON.parse(user) as Record<string, string>;
    // "Flaky" gets an unusable answer the first time it's ever asked about.
    const flake = row.company === "Flaky" && !provider.flaked;
    if (flake) provider.flaked = true;
    const text =
      flake
        ? "Here's the JSON you asked for:"
        : JSON.stringify({ title: `${row.company} home`, tagline: `${row.company}, said ${body.model}`, reasoning: "From the name" });
    const model = provider.servedModel ?? `${body.model}-2026-07-09`;
    if (path.endsWith("/responses")) {
      return Response.json({
        status: "completed",
        model,
        output: [{ type: "message", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 1000, output_tokens: 100 },
      });
    }
    return Response.json({ model, choices: [{ finish_reason: "stop", message: { content: text } }], usage: { prompt_tokens: 500, completion_tokens: 50 } });
  },
});
afterAll(() => server.stop(true));
const baseUrl = new URL("/v1", server.url).href;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "csv-prompt-llm-"));
  provider.log = [];
  provider.servedModel = undefined;
  provider.flaked = false;
  await Bun.write(join(dir, "companies.csv"), "company,website,notes\nAcme,https://acme.test,big\nFlaky,https://flaky.test,\nAcme,https://acme.test,big\n");
});

async function cli(args: string[]) {
  const before = provider.log.length;
  const proc = Bun.spawn(["bun", CLI, "llm", "companies.csv", "--schema", SCHEMA, "--base-url", baseUrl, "--api-key", KEY, ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr, requests: provider.log.slice(before) };
}
const output = async () => parseTable(await Bun.file(join(dir, "companies.out.csv")).text());

describe("the Responses API", () => {
  test("fills the schema's columns, resamples an unusable answer, and reports tokens and cost", async () => {
    const { code, stderr, requests } = await cli(["--provider", "openai"]);
    expect(code).toBe(0);
    expect(requests.map((r) => r.path)).toEqual(["/v1/responses", "/v1/responses", "/v1/responses"]); // Acme once, Flaky twice
    expect(requests.every((r) => r.auth === `Bearer ${KEY}`)).toBe(true);
    expect(requests.map((r) => r.body.input[1].content)).toContain('{"company":"Acme","website":"https://acme.test","notes":"big"}');

    const out = await output();
    expect(out.headers).toEqual(["company", "website", "notes", "title", "tagline", "reasoning", "_error"]);
    expect(out.rows[1]).toEqual({ company: "Flaky", website: "https://flaky.test", notes: "", title: "Flaky home", tagline: "Flaky, said gpt-5.6-luna", reasoning: "From the name", _error: "" });
    expect(stderr).toContain("3,000 input + 300 output tokens, $0.0010"); // 3 × (1000 × 0.2 + 100 × 1.2) / 1e6
    expect(stderr).not.toContain("Asked for"); // a dated snapshot of the model asked for is the same model
  });

  test("a rerun asks nothing; a new prompt or new input columns ask again", async () => {
    await cli([]);
    expect((await cli([])).requests).toHaveLength(0);
    expect((await cli(["--prompt", "Be brief."])).requests).toHaveLength(2);
    expect((await cli(["--columns", "company"])).requests).toHaveLength(2);
    const sent = (await cli(["--columns", "company,website", "--prompt", "Be brief."])).requests;
    expect(sent.map((r) => r.body.input[1].content).sort()).toEqual(['{"company":"Acme","website":"https://acme.test"}', '{"company":"Flaky","website":"https://flaky.test"}']);
  });

  test("the API key is sent, but never stored", async () => {
    await cli([]);
    const store = await Bun.file(join(dir, ".csv-prompt", "store.sqlite")).arrayBuffer();
    expect(Buffer.from(store).includes(KEY)).toBe(false);
  });

  test("a different model answering is called out", async () => {
    provider.servedModel = "grok-3-mini";
    const { stderr } = await cli([]);
    expect(stderr).toContain("Asked for grok-4.3, but grok-3-mini answered");
  });
});

describe("Chat Completions", () => {
  test("groq fills the same columns through JSON mode", async () => {
    const { code, requests } = await cli(["--provider", "groq"]);
    expect(code).toBe(0);
    expect(requests[0]!.path).toBe("/v1/chat/completions");
    expect(requests[0]!.body.response_format).toEqual({ type: "json_object" });
    expect((await output()).rows[0]!.tagline).toBe("Acme, said groq/compound");
  });
});

describe("usage errors exit 2 before anything is sent", () => {
  test.each([
    ["--search with groq", ["--provider", "groq", "--search"], "--search isn't available with groq"],
    ["a schema strict mode can't enforce", ["--schema", join(import.meta.dir, "fixtures", "optional-schema.ts")], '"nickname" is optional'],
    ["an unknown input column", ["--columns", "company,revenue"], `"revenue" isn't a column`],
    ["an unknown provider", ["--provider", "acme"], 'Unknown provider "acme"'],
  ])("%s", async (_, args, message) => {
    const { code, stderr, requests } = await cli(args);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(requests).toEqual([]);
  });
});
