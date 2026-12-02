/**
 * Call a JSON API once per row: an RFC 6570 URL template, an optional JSON body
 * template, and RFC 6901 JSON Pointers that pick the output columns out of the response.
 */
import type { Row, Step } from "../step";
import { parseUriTemplate } from "../uri-template";
import { parseJsonTemplate } from "../json-template";
import { parsePointer, resolvePointer } from "../pointer";
import { ConfigError, InvalidResponse } from "../errors";

export interface HttpStepOptions {
  /** RFC 6570 URL template. A variable names the column it percent-encodes: {Company%20Name}. */
  readonly url: string;
  /** Defaults to GET, or POST when there's a body. */
  readonly method?: string;
  /**
   * Sent as given. Row values go in the URL or body, never headers: headers aren't part
   * of a request's identity, so two rows differing only in a header would share a response.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** JSON body template with {column} placeholders in its string values. */
  readonly body?: string;
  /** Output column → JSON Pointer into the response. */
  readonly extract: Readonly<Record<string, string>>;
}

/** RFC 9110 §9.2.2. */
const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "TRACE", "PUT", "DELETE"]);

export function httpStep(options: HttpStepOptions): Step<unknown> {
  const url = config(() => parseUriTemplate(options.url));
  const body = options.body === undefined ? undefined : config(() => parseJsonTemplate(options.body!));
  const method = (options.method ?? (body ? "POST" : "GET")).toUpperCase();
  if (body && (method === "GET" || method === "HEAD")) throw new ConfigError(`A ${method} request can't have a body`);

  const pointers = Object.entries(options.extract).map(([column, pointer]) => {
    if (typeof pointer !== "string") throw new ConfigError(`Column "${column}" needs a JSON Pointer string, like "/name"`);
    return [column, config(() => parsePointer(pointer), `Column "${column}": `)] as const;
  });
  if (pointers.length === 0) throw new ConfigError("Name at least one column to extract");

  const headers: Record<string, string> = { accept: "application/json" };
  if (body) headers["content-type"] = "application/json";
  for (const [name, value] of Object.entries(options.headers ?? {})) headers[name.toLowerCase()] = value;

  // URL variables are percent-encoded column names; body placeholders are column names as they are.
  const columnOf = new Map(url.variables.map((v) => [v, config(() => decodeURIComponent(v), `{${v}}: `)]));
  const vars = (row: Row) => Object.fromEntries(url.variables.map((v) => [v, row[columnOf.get(v)!]]));

  return {
    columns: pointers.map(([column]) => column),
    reads: [...new Set([...columnOf.values(), ...(body?.names ?? [])])],
    idempotent: IDEMPOTENT.has(method),
    request(row) {
      const target = url.expand(vars(row));
      // A row can supply the whole URL ({+url}); it mustn't reach beyond HTTP, such as file: URLs.
      const protocol = URL.canParse(target) ? new URL(target).protocol : "";
      if (protocol !== "http:" && protocol !== "https:") throw new Error(`"${target}" isn't an http(s) URL`);
      return { method, url: target, headers, body: body?.render(row) };
    },
    decode(res) {
      if (res.body.trim() === "") return null;
      try {
        return JSON.parse(res.body);
      } catch {
        const type = res.headers["content-type"] ?? "no content type";
        const start = res.body.replace(/\s+/g, " ").trim().slice(0, 80);
        throw new InvalidResponse(`The response isn't JSON (${type}): ${start}`, false);
      }
    },
    extract: (payload) => Object.fromEntries(pointers.map(([column, tokens]) => [column, resolvePointer(payload, tokens)])),
  };
}

/** Run a parser on user input, reporting its syntax errors as configuration errors. */
function config<T>(parse: () => T, context = ""): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof URIError) throw new ConfigError(context + error.message);
    throw error;
  }
}
