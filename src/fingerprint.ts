import type { HttpRequest } from "./step";

/**
 * RFC 8785 JSON Canonicalization Scheme: object keys sorted by UTF-16 code
 * units, numbers and strings serialised as ECMAScript does.
 * https://www.rfc-editor.org/rfc/rfc8785
 */
export function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const members = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`);
    return `{${members.join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new TypeError(`Can't canonicalize ${value}`);
  }
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError(`Can't canonicalize a ${typeof value}`);
  return json;
}

/**
 * A request's identity: what it asks for, not who is asking. Method, URL
 * and body are included; headers are not, because they carry credentials
 * and content negotiation rather than the question itself.
 */
export function fingerprint(req: HttpRequest): { key: string; identity: string } {
  const identity = canonicalize({
    method: req.method.toUpperCase(),
    url: new URL(req.url).href,
    body: req.body === undefined ? null : parseBody(req.body),
  });
  const key = new Bun.CryptoHasher("sha256").update(identity).digest("hex");
  return { key, identity };
}

function parseBody(body: string): { json: unknown } | { text: string } {
  try {
    return { json: JSON.parse(body) };
  } catch {
    return { text: body };
  }
}
