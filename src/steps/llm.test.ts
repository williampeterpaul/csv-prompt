import { test, expect, describe } from "bun:test";
import { join } from "node:path";
import { llmStep, type LlmStepOptions } from "./llm";
import { loadSchema } from "../schema";
import { fingerprint } from "../fingerprint";
import { ConfigError, InvalidResponse } from "../errors";

const root = join(import.meta.dir, "..", "..");
const schema = await loadSchema(join(root, "examples", "schema.json"));
const optional = await loadSchema(join(root, "test", "fixtures", "optional-schema.ts"));

const xai: LlmStepOptions = {
  provider: "xai",
  model: "grok-4.3",
  prompt: "Describe the company.",
  schema,
  inputs: ["company", "website"],
  search: false,
  apiKey: "secret",
};
const groq: LlmStepOptions = { ...xai, provider: "groq", model: "groq/compound" };
const row = { company: "Acme", website: "https://acme.test", notes: "not sent" };
const ok = (body: unknown) => ({ status: 200, headers: {}, body: JSON.stringify(body) });

/** A Responses API body with `text` as the answer. */
const answer = (text: string, extra: object = {}) =>
  ok({
    status: "completed",
    model: "grok-4.3",
    output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 1000, output_tokens: 200 },
    ...extra,
  });
const valid = JSON.stringify({ title: "Acme", tagline: "Rockets", reasoning: "From the homepage" });

function rejection(fn: () => unknown): InvalidResponse {
  try {
    fn();
  } catch (error) {
    if (error instanceof InvalidResponse) return error;
    throw error;
  }
  throw new Error("Expected an InvalidResponse");
}

describe("the Responses API (xai, openai)", () => {
  test("the prompt is the system message and the row is JSON in the user message", () => {
    const req = llmStep(xai).request(row);
    expect(req.method).toBe("POST");
    expect(req.url).toBe("https://api.x.ai/v1/responses");
    expect(req.headers.authorization).toBe("Bearer secret");
    expect(JSON.parse(req.body!)).toEqual({
      reasoning: { effort: "none" },
      model: "grok-4.3",
      input: [
        { role: "system", content: "Describe the company." },
        { role: "user", content: '{"company":"Acme","website":"https://acme.test"}' },
      ],
      text: { format: { type: "json_schema", name: "output", schema: schema.jsonSchema, strict: true } },
    });
  });

  test("openai keeps nothing on its side; --search adds the web search tool", () => {
    const body = JSON.parse(llmStep({ ...xai, provider: "openai", model: "gpt-5.6-luna", search: true }).request(row).body!);
    expect(body.store).toBe(false);
    expect(body.tools).toEqual([{ type: "web_search" }]);
    expect(llmStep({ ...xai, provider: "openai", model: "gpt-5.6-luna" }).request(row).url).toBe("https://api.openai.com/v1/responses");
  });

  test("model-specific settings go only to that model, and --base-url moves the endpoint", () => {
    const req = llmStep({ ...xai, model: "grok-5", baseUrl: "http://localhost:8080/v1/" }).request(row);
    expect(req.url).toBe("http://localhost:8080/v1/responses");
    expect(JSON.parse(req.body!)).not.toHaveProperty("reasoning");
  });

  test("a valid answer becomes the columns", () => {
    const step = llmStep(xai);
    expect(step.extract(step.decode(answer(valid)))).toEqual({ title: "Acme", tagline: "Rockets", reasoning: "From the homepage" });
  });

  test.each([
    ["an answer that isn't JSON is resampled", answer("Sure! Here it is:"), "isn't JSON", true],
    ["an answer that doesn't fit is resampled", answer('{"title": "Acme"}'), "doesn't fit the schema: tagline", true],
    ["no answer at all is resampled", ok({ status: "completed", output: [] }), "no answer", true],
    ["a refusal isn't", ok({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "I can't help with that." }] }] }), "refused: I can't help", false],
    ["a cut-off answer isn't", ok({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }), "(max_output_tokens)", false],
  ])("%s", (_, res, message, retryable) => {
    const error = rejection(() => llmStep(xai).decode(res));
    expect(error.message).toContain(message);
    expect(error.retryable).toBe(retryable);
  });

  test("usage: tokens, the model that answered, and the cost when the model's price is known", () => {
    expect(llmStep(xai).usage!(answer(valid))).toEqual({ input: 1000, output: 200, model: "grok-4.3", cost: (1000 * 3 + 200 * 15) / 1e6 });
    expect(llmStep({ ...xai, model: "grok-5" }).usage!(answer(valid))).toEqual({ input: 1000, output: 200, model: "grok-4.3", cost: undefined });
  });

  test("a schema strict mode can't enforce is refused before anything is sent", () => {
    expect(() => llmStep({ ...xai, schema: optional })).toThrow(ConfigError);
    expect(() => llmStep({ ...xai, schema: optional })).toThrow('"nickname" is optional');
  });
});

describe("Chat Completions (groq)", () => {
  test("JSON mode, with the schema in the instructions", () => {
    const req = llmStep(groq).request(row);
    expect(req.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    const body = JSON.parse(req.body!);
    expect(body.model).toBe("groq/compound");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages[0].content).toStartWith("Describe the company.\n\nAnswer with only a JSON object that fits this JSON Schema:\n{");
    expect(body.messages[1]).toEqual({ role: "user", content: '{"company":"Acme","website":"https://acme.test"}' });
  });

  test("answers are checked against the schema on arrival", () => {
    const step = llmStep(groq);
    const res = (content: string, finish_reason = "stop") =>
      ok({ model: "groq/compound", choices: [{ finish_reason, message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    expect(step.decode(res(valid))).toEqual(JSON.parse(valid));
    expect(rejection(() => step.decode(res('{"title": 1}'))).retryable).toBe(true);
    expect(rejection(() => step.decode(res('{"title": "Ac', "length"))).retryable).toBe(false);
    expect(step.usage!(res(valid))).toEqual({ input: 10, output: 5, model: "groq/compound", cost: undefined });
  });

  test("optional fields are fine without strict mode; --search isn't available", () => {
    expect(() => llmStep({ ...groq, schema: optional })).not.toThrow();
    expect(() => llmStep({ ...groq, search: true })).toThrow("--search isn't available with groq");
  });
});

test("a request's identity covers what's asked and who's asked, not the key", () => {
  const key = (changes: Partial<LlmStepOptions>, r: Record<string, string> = row) => fingerprint(llmStep({ ...xai, ...changes }).request(r)).key;
  const base = key({});
  expect(key({ apiKey: "another" })).toBe(base);
  expect(key({}, { ...row, notes: "edited, but not sent" })).toBe(base);
  for (const changed of [key({ prompt: "Other" }), key({ model: "grok-5" }), key({ inputs: ["company"] }), key({ search: true }), key({}, { ...row, company: "Acme Inc" })]) {
    expect(changed).not.toBe(base);
  }
});
