/**
 * Ask a language model to fill the output columns, one request per row, over the
 * provider's own HTTP API. A provider is plain data: where it is, which wire format
 * (dialect) it speaks, and what to send by default. Everything else (retries, rate
 * limits, the response store) is the same as for any other step.
 */
import type { HttpResponse, Step, Usage } from "../step";
import { strictProblems, type OutputSchema } from "../schema";
import { ConfigError, InvalidResponse } from "../errors";

interface Provider {
  readonly baseUrl: string;
  readonly keyEnv: string;
  readonly dialect: keyof typeof DIALECTS;
  readonly defaultModel: string;
  /** Request fields for every model. */
  readonly params: Readonly<Record<string, unknown>>;
  /** Per model: request fields, and USD per million tokens [input, output]. Unlisted models get neither. */
  readonly models: Readonly<Record<string, { readonly params?: Readonly<Record<string, unknown>>; readonly price?: readonly [number, number] }>>;
}

export const PROVIDERS = {
  xai: {
    baseUrl: "https://api.x.ai/v1",
    keyEnv: "XAI_API_KEY",
    dialect: "responses",
    defaultModel: "grok-4.3",
    params: {},
    models: { "grok-4.3": { params: { reasoning: { effort: "none" } }, price: [3, 15] } },
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    keyEnv: "OPENAI_API_KEY",
    dialect: "responses",
    defaultModel: "gpt-5.6-luna",
    // Rows can hold personal data: don't keep them on OpenAI's side.
    params: { store: false },
    models: { "gpt-5.6-luna": { params: { reasoning: { effort: "none" } }, price: [0.2, 1.2] } },
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    keyEnv: "GROQ_API_KEY",
    dialect: "chat",
    defaultModel: "groq/compound",
    params: {},
    models: {},
  },
} as const satisfies Record<string, Provider>;

export type ProviderName = keyof typeof PROVIDERS;

export interface LlmStepOptions {
  readonly provider: ProviderName;
  readonly model: string;
  /** Instructions, sent as the system message: the same for every row, so providers can cache it. */
  readonly prompt: string;
  readonly schema: OutputSchema;
  /** Input columns sent with each row, as a JSON object in the user message. */
  readonly inputs: readonly string[];
  readonly search: boolean;
  readonly apiKey: string;
  readonly baseUrl?: string;
}

export type Answer = Record<string, unknown>;

export function llmStep(options: LlmStepOptions): Step<Answer> {
  const provider: Provider = PROVIDERS[options.provider];
  const dialect: Dialect<never> = DIALECTS[provider.dialect];
  if (options.search && !dialect.search) throw new ConfigError(`--search isn't available with ${options.provider}`);
  if (options.inputs.length === 0) throw new ConfigError("Send at least one input column");
  if (dialect.strict) {
    const problems = strictProblems(options.schema.jsonSchema);
    if (problems.length > 0) throw new ConfigError(`The schema can't be used for structured output:\n  ${problems.join("\n  ")}`);
  }

  const model = provider.models[options.model];
  const url = `${(options.baseUrl ?? provider.baseUrl).replace(/\/+$/, "")}/${dialect.path}`;
  const headers = { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json", accept: "application/json" };
  const params = { ...provider.params, ...model?.params };

  const parse = (res: HttpResponse) => {
    try {
      return JSON.parse(res.body) as never;
    } catch {
      throw new InvalidResponse(`The response isn't JSON: ${clip(res.body)}`, true);
    }
  };

  return {
    columns: options.schema.columns,
    reads: options.inputs,
    idempotent: true,
    request(row) {
      const data = JSON.stringify(Object.fromEntries(options.inputs.map((column) => [column, row[column] ?? ""])));
      const body = dialect.body({ model: options.model, prompt: options.prompt, data, schema: options.schema.jsonSchema, search: options.search });
      return { method: "POST", url, headers, body: JSON.stringify({ ...params, ...body }) };
    },
    decode(res) {
      const text = dialect.text(parse(res));
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new InvalidResponse(`The model's answer isn't JSON: ${clip(text)}`, true);
      }
      const result = options.schema.validate(answer);
      if ("issues" in result) throw new InvalidResponse(`The model's answer doesn't fit the schema: ${result.issues}`, true);
      return result.value;
    },
    extract: (answer) => Object.fromEntries(options.schema.columns.map((column) => [column, answer[column]])),
    usage(res): Usage | undefined {
      const tokens = dialect.usage(parse(res));
      if (!tokens) return undefined;
      const price = model?.price;
      return { ...tokens, cost: price && (tokens.input * price[0] + tokens.output * price[1]) / 1e6 };
    },
  };
}

interface Call {
  readonly model: string;
  readonly prompt: string;
  readonly data: string;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly search: boolean;
}

/** A wire format: how to ask, and where the answer and usage are in the response. */
interface Dialect<Body> {
  readonly path: string;
  /** Offers a web search tool. */
  readonly search: boolean;
  /** Enforces the JSON Schema while generating, which requires a strict-compatible schema. */
  readonly strict: boolean;
  body(call: Call): Record<string, unknown>;
  /** The answer's text. Throws `InvalidResponse`. */
  text(body: Body): string;
  usage(body: Body): Omit<Usage, "cost"> | undefined;
}

/** OpenAI's Responses API, also spoken by xAI. */
interface ResponsesBody {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { message?: string } | null;
  model?: string;
  output?: { type?: string; content?: { type?: string; text?: string; refusal?: string }[] }[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

const responses: Dialect<ResponsesBody> = {
  path: "responses",
  search: true,
  strict: true,
  body: ({ model, prompt, data, schema, search }) => ({
    model,
    input: [
      { role: "system", content: prompt },
      { role: "user", content: data },
    ],
    ...(search ? { tools: [{ type: "web_search" }] } : {}),
    text: { format: { type: "json_schema", name: "output", schema, strict: true } },
  }),
  text(body) {
    if (body.status !== undefined && body.status !== "completed") {
      const reason = body.incomplete_details?.reason ?? body.error?.message ?? body.status;
      throw new InvalidResponse(`The model didn't finish its answer (${reason})`, false);
    }
    const message = body.output?.find((item) => item.type === "message");
    const refusal = message?.content?.find((part) => part.type === "refusal")?.refusal;
    if (refusal) throw new InvalidResponse(`The model refused: ${refusal}`, false);
    const text = message?.content?.find((part) => part.type === "output_text")?.text;
    if (typeof text !== "string") throw new InvalidResponse("The response has no answer in it", true);
    return text;
  },
  usage: (body) =>
    body.usage && { input: body.usage.input_tokens ?? 0, output: body.usage.output_tokens ?? 0, model: body.model },
};

/** The Chat Completions API, with JSON mode: the schema goes in the instructions and is checked on arrival. */
interface ChatBody {
  model?: string;
  choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

const chat: Dialect<ChatBody> = {
  path: "chat/completions",
  search: false,
  strict: false,
  body: ({ model, prompt, data, schema }) => ({
    model,
    messages: [
      { role: "system", content: `${prompt}\n\nAnswer with only a JSON object that fits this JSON Schema:\n${JSON.stringify(schema)}` },
      { role: "user", content: data },
    ],
    response_format: { type: "json_object" },
  }),
  text(body) {
    const choice = body.choices?.[0];
    if (choice?.finish_reason === "length" || choice?.finish_reason === "content_filter") {
      throw new InvalidResponse(`The model didn't finish its answer (${choice.finish_reason})`, false);
    }
    if (choice?.message?.refusal) throw new InvalidResponse(`The model refused: ${choice.message.refusal}`, false);
    const text = choice?.message?.content;
    if (typeof text !== "string") throw new InvalidResponse("The response has no answer in it", true);
    return text;
  },
  usage: (body) =>
    body.usage && { input: body.usage.prompt_tokens ?? 0, output: body.usage.completion_tokens ?? 0, model: body.model },
};

const DIALECTS = { responses, chat };

function clip(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
