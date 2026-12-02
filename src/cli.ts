/**
 * Command-line parsing: argv in, a plain description of the run out. All
 * side effects (reading the CSV, sending requests) happen in index.ts.
 */
import { parseArgs, type ParseArgsConfig } from "node:util";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { HttpStepOptions } from "./steps/http";
import type { LlmStepOptions } from "./steps/llm";
import { PROVIDERS, type ProviderName } from "./steps/llm";
import { ConfigError } from "./errors";

export interface Shared {
  /** CSV path, or "-" for stdin. */
  readonly input: string;
  /** CSV path, or "-" for stdout. */
  readonly output: string;
  readonly store: string;
  readonly concurrency: number;
  readonly rate: number;
  readonly retries: number;
  readonly timeoutMs: number;
  readonly refresh: boolean;
  readonly dryRun: boolean;
}

/** The llm step's options before the schema is loaded and the input's columns are known. */
export type LlmOptions = Omit<LlmStepOptions, "schema" | "inputs"> & {
  /** Schema file. */
  readonly schema: string;
  /** Input columns to send; all of them when absent. */
  readonly inputs?: readonly string[];
};

export type Command =
  | { readonly kind: "help"; readonly text: string }
  | ({ readonly kind: "http"; readonly step: HttpStepOptions } & Shared)
  | ({ readonly kind: "llm"; readonly step: LlmOptions } & Shared);

export const DEFAULT_STORE = ".csv-prompt/store.sqlite";

const SHARED = {
  output: { type: "string", short: "o" },
  concurrency: { type: "string", default: "5" },
  "rate-limit": { type: "string", default: "20" },
  retries: { type: "string", default: "5" },
  timeout: { type: "string" },
  store: { type: "string", default: DEFAULT_STORE },
  refresh: { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
} as const satisfies ParseArgsConfig["options"];

const SHARED_HELP = `Run options:
  -o, --output <path|->     Where to write the CSV (default: <input>.out.csv, or stdout for stdin)
  --concurrency <n>         Requests in flight at once (default: 5)
  --rate-limit <n>          Requests started per second, retries included (default: 20)
  --retries <n>             Further attempts after a failure that may pass (default: 5)
  --timeout <seconds>       Per attempt (default: %TIMEOUT%)
  --store <path>            Response store (default: ${DEFAULT_STORE})
  --refresh                 Send every request again, replacing stored responses
  --dry-run                 Show the requests and totals; send nothing
  -h, --help                Show this help

Responses are stored by request, so a rerun only sends requests that aren't stored yet
(new rows, or rows whose request changed) and rebuilds the output from the store.`;

const MAIN_HELP = `csv-prompt: fill CSV columns from an API or a language model, one request per row.

Usage:
  csv-prompt http <input|-> --url <template> --extract <json|@file> [options]
  csv-prompt llm  <input|-> --schema <file> [options]

Run "csv-prompt http --help" or "csv-prompt llm --help" for details.

Exit status: 0 every row filled, 1 some rows failed (see the _error column), 2 usage error, 130 interrupted.
`;

const HTTP_HELP = `csv-prompt http: call a JSON API for each row and keep fields of the response as columns.

Usage:
  csv-prompt http <input|-> --url <template> --extract <json|@file> [options]

Request:
  --url <template>          RFC 6570 URL template: {col} inserts a value URL-encoded, {+col} as-is,
                            {?a,b} adds a query. Reference other column names percent-encoded:
                            {Company%20Name}
  -X, --method <method>     Default: GET, or POST with --data
  -H, --header <line>       "Name: value", repeatable. Headers are sent as given; put row values
                            in the URL or body
  -d, --data <json|@file>   JSON body. {col} inside a string inserts the value; {{ and }} are
                            literal braces

Response:
  --extract <json|@file>    Output columns, as JSON Pointers into the response:
                            '{"name": "/name", "first_tag": "/tags/0"}'

${SHARED_HELP.replace("%TIMEOUT%", "30")}
`;

const LLM_HELP = `csv-prompt llm: ask a language model to fill columns for each row, with structured output.

Usage:
  csv-prompt llm <input|-> --schema <file> [options]

Model:
  -s, --schema <file>       JSON Schema (.json), or a zod schema as the default export (.ts).
                            Its top-level properties are the output columns
  -p, --prompt <text|@file> Instructions (default: "${"Fill in each field as described in the schema."}")
  -c, --columns <a,b>       Input columns to send (default: all but the outputs and _error)
  --provider <name>         ${Object.keys(PROVIDERS).join(", ")} (default: xai)
  -m, --model <id>          Default: the provider's (${Object.values(PROVIDERS)
    .map((p) => p.defaultModel)
    .join(", ")})
  --search                  Let the model search the web (xai, openai)
  --api-key <key>           Default: ${Object.values(PROVIDERS)
    .map((p) => p.keyEnv)
    .join(", ")} from the environment
  --base-url <url>          Another endpoint speaking the provider's API

${SHARED_HELP.replace("%TIMEOUT%", "120")}
`;

export const DEFAULT_PROMPT = "Fill in each field as described in the schema.";

export async function parseCommand(argv: readonly string[]): Promise<Command> {
  const [name, ...rest] = argv;
  if (name === "http") return parseHttp(rest);
  if (name === "llm") return parseLlm(rest);
  if (name === undefined || name === "-h" || name === "--help" || name === "help") return { kind: "help", text: MAIN_HELP };
  throw new ConfigError(`Unknown command "${name}". Use "http" or "llm"; see csv-prompt --help`);
}

async function parseHttp(argv: readonly string[]): Promise<Command> {
  const { values, positionals } = parse(argv, {
    ...SHARED,
    url: { type: "string" },
    extract: { type: "string" },
    method: { type: "string", short: "X" },
    header: { type: "string", short: "H", multiple: true },
    data: { type: "string", short: "d" },
  });
  if (values.help) return { kind: "help", text: HTTP_HELP };
  if (!values.url) throw new ConfigError("--url is required");
  if (!values.extract) throw new ConfigError("--extract is required");

  const extract = json(await argument(values.extract), "--extract");
  if (typeof extract !== "object" || extract === null || Array.isArray(extract)) {
    throw new ConfigError(`--extract must be a JSON object of column names to JSON Pointers, like '{"name": "/name"}'`);
  }
  const headers: Record<string, string> = {};
  for (const line of values.header ?? []) {
    const colon = line.indexOf(":");
    if (colon <= 0) throw new ConfigError(`--header must look like "Name: value" (got "${line}")`);
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return {
    kind: "http",
    ...(await shared(values, positionals, 30)),
    step: {
      url: values.url,
      method: values.method,
      headers,
      body: values.data === undefined ? undefined : await argument(values.data),
      extract: extract as Record<string, string>,
    },
  };
}

async function parseLlm(argv: readonly string[]): Promise<Command> {
  const { values, positionals } = parse(argv, {
    ...SHARED,
    schema: { type: "string", short: "s" },
    prompt: { type: "string", short: "p" },
    columns: { type: "string", short: "c" },
    provider: { type: "string", default: "xai" },
    model: { type: "string", short: "m" },
    search: { type: "boolean", default: false },
    "api-key": { type: "string" },
    "base-url": { type: "string" },
  });
  if (values.help) return { kind: "help", text: LLM_HELP };
  if (!values.schema) throw new ConfigError("--schema is required");
  if (!(values.provider in PROVIDERS)) {
    throw new ConfigError(`Unknown provider "${values.provider}"; use ${Object.keys(PROVIDERS).join(", ")}`);
  }
  const provider = PROVIDERS[values.provider as ProviderName];
  const apiKey = values["api-key"] ?? process.env[provider.keyEnv];
  const run = await shared(values, positionals, 120);
  if (!apiKey && !run.dryRun) throw new ConfigError(`Set ${provider.keyEnv}, or pass --api-key`);
  const inputs = values.columns?.split(",").map((c) => c.trim());
  if (inputs?.some((c) => c === "")) throw new ConfigError(`--columns takes column names separated by commas (got "${values.columns}")`);

  return {
    kind: "llm",
    ...run,
    step: {
      schema: values.schema,
      provider: values.provider as ProviderName,
      model: values.model ?? provider.defaultModel,
      prompt: values.prompt === undefined ? DEFAULT_PROMPT : await argument(values.prompt),
      inputs,
      search: values.search,
      apiKey: apiKey ?? "",
      baseUrl: values["base-url"],
    },
  };
}

function parse<O extends NonNullable<ParseArgsConfig["options"]>>(argv: readonly string[], options: O) {
  try {
    return parseArgs({ args: [...argv], options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new ConfigError((error as Error).message);
  }
}

type SharedValues = { [K in keyof typeof SHARED]: (typeof SHARED)[K]["type"] extends "boolean" ? boolean : string | undefined };

async function shared(values: Partial<SharedValues>, positionals: string[], timeoutSeconds: number): Promise<Shared> {
  if (positionals.length !== 1) throw new ConfigError(positionals.length === 0 ? "Name the input CSV, or - for stdin" : `Expected one input CSV, got ${positionals.join(", ")}`);
  const input = positionals[0]!;
  if (input !== "-" && !(await Bun.file(input).exists())) throw new ConfigError(`${input} doesn't exist`);

  let output = values.output;
  if (output === undefined) {
    const ext = extname(input);
    output = input === "-" ? "-" : join(dirname(input), `${basename(input, ext)}.out${ext || ".csv"}`);
  }
  if (input !== "-" && output !== "-" && resolve(output) === resolve(input)) {
    throw new ConfigError("Write to a new file: the input is what reruns start from (they reuse stored responses)");
  }

  return {
    input,
    output,
    store: values.store ?? DEFAULT_STORE,
    concurrency: number(values.concurrency!, "--concurrency", { min: 1, integer: true }),
    rate: number(values["rate-limit"]!, "--rate-limit", { min: 1, integer: true }),
    retries: number(values.retries!, "--retries", { min: 0, integer: true }),
    timeoutMs: number(values.timeout ?? String(timeoutSeconds), "--timeout", { min: 0.001 }) * 1000,
    refresh: Boolean(values.refresh),
    dryRun: Boolean(values["dry-run"]),
  };
}

function number(value: string, flag: string, { min, integer = false }: { min: number; integer?: boolean }): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n < min || (integer && !Number.isInteger(n))) {
    throw new ConfigError(`${flag} must be ${integer ? "a whole number" : "a number"} of at least ${min} (got "${value}")`);
  }
  return n;
}

/** An argument's value, or the contents of the file it names as @file (as in curl). */
async function argument(value: string): Promise<string> {
  if (!value.startsWith("@")) return value;
  const path = value.slice(1);
  const file = Bun.file(path);
  if (!(await file.exists())) throw new ConfigError(`${path} doesn't exist`);
  return file.text();
}

function json(text: string, flag: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${flag} isn't valid JSON: ${(error as Error).message}`);
  }
}
