/** A CSV row, keyed by column name. */
export type Row = Readonly<Record<string, string>>;

/** A request as plain data, so it can be fingerprinted, stored and printed. */
export interface HttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** A response as received: the raw material every output column is derived from. */
export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** What a metered response cost. */
export interface Usage {
  /** Tokens. */
  readonly input: number;
  readonly output: number;
  /** USD, when the model's price is known. */
  readonly cost?: number;
  /** The model that answered, as the provider names it (often a dated snapshot of the one asked for). */
  readonly model?: string;
}

/**
 * One way of turning a row into columns: build an HTTP request, then read
 * the response. Every step is an HTTP exchange, so retries, rate limits and
 * the response store work the same way for all of them.
 */
export interface Step<P = unknown> {
  /** Output columns, in order. */
  readonly columns: readonly string[];
  /** Input columns the step reads; checked against the CSV header before any request. */
  readonly reads: readonly string[];
  /** Whether a request may be repeated after an ambiguous failure (RFC 9110 §9.2.2). */
  readonly idempotent: boolean;
  /** Build the request for a row. Pure: the same row always gives the same request. */
  request(row: Row): HttpRequest;
  /** Check a 2xx response and return its payload. Throws `InvalidResponse`. */
  decode(res: HttpResponse): P;
  /** Pick the output values from a payload. Pure; `undefined` means the value wasn't there. */
  extract(payload: P): Readonly<Record<string, unknown>>;
  /** Tokens (and cost) for metered steps. */
  usage?(res: HttpResponse): Usage | undefined;
}

/** CSV cell text for a value: JSON for arrays and objects, empty for null or missing. */
export function cell(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
