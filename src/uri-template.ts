/**
 * RFC 6570 URI Template, levels 1–4: `{var}`, `{+var}`, `{#var}`, `{.var}`,
 * `{/var}`, `{;var}`, `{?var}`, `{&var}`, with `:n` prefix and `*` explode
 * modifiers. https://www.rfc-editor.org/rfc/rfc6570
 */

export interface UriTemplate {
  /** Variable names, as written (percent-encoded where needed), in order of first use. */
  readonly variables: readonly string[];
  /** Expand with variable values. Throws `TypeError` for a prefix modifier on a list or map. */
  expand(vars: Readonly<Record<string, unknown>>): string;
}

interface Operator {
  readonly first: string;
  readonly sep: string;
  readonly named: boolean;
  readonly ifemp: string;
  readonly reserved: boolean;
}

// RFC 6570 Appendix A.
const OPERATORS: Readonly<Record<string, Operator>> = {
  "": { first: "", sep: ",", named: false, ifemp: "", reserved: false },
  "+": { first: "", sep: ",", named: false, ifemp: "", reserved: true },
  "#": { first: "#", sep: ",", named: false, ifemp: "", reserved: true },
  ".": { first: ".", sep: ".", named: false, ifemp: "", reserved: false },
  "/": { first: "/", sep: "/", named: false, ifemp: "", reserved: false },
  ";": { first: ";", sep: ";", named: true, ifemp: "", reserved: false },
  "?": { first: "?", sep: "&", named: true, ifemp: "=", reserved: false },
  "&": { first: "&", sep: "&", named: true, ifemp: "=", reserved: false },
};
const RESERVED_OPERATORS = "=,!@|";

interface VarSpec {
  readonly name: string;
  readonly prefix?: number;
  readonly explode: boolean;
}

interface Expression {
  readonly op: Operator;
  readonly specs: readonly VarSpec[];
}

const VARCHAR = "(?:[A-Za-z0-9_]|%[0-9A-Fa-f]{2})";
const VARNAME = new RegExp(`^${VARCHAR}(?:\\.?${VARCHAR})*$`);
const PREFIX = /^[1-9][0-9]{0,3}$/;

/** Parse a template. Throws `SyntaxError` if it isn't valid RFC 6570. */
export function parseUriTemplate(template: string): UriTemplate {
  const parts: (string | Expression)[] = [];
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf("{", i);
    const end = open === -1 ? template.length : open;
    if (end > i) parts.push(literal(template.slice(i, end), template));
    if (open === -1) break;
    const close = template.indexOf("}", open);
    if (close === -1) throw new SyntaxError(`Unclosed "{" in URI template "${template}"`);
    parts.push(expression(template.slice(open + 1, close), template));
    i = close + 1;
  }

  const variables = [
    ...new Set(parts.flatMap((p) => (typeof p === "string" ? [] : p.specs.map((s) => s.name)))),
  ];
  return {
    variables,
    expand: (vars) => parts.map((p) => (typeof p === "string" ? p : expandExpression(p, vars))).join(""),
  };
}

function expression(body: string, template: string): Expression {
  let op = OPERATORS[""]!;
  let list = body;
  const c = body.charAt(0);
  if (c in OPERATORS && c !== "") {
    op = OPERATORS[c]!;
    list = body.slice(1);
  } else if (c !== "" && RESERVED_OPERATORS.includes(c)) {
    throw new SyntaxError(`Operator "${c}" is reserved in URI template "${template}"`);
  }
  return { op, specs: list.split(",").map((spec) => varspec(spec, template)) };
}

function varspec(spec: string, template: string): VarSpec {
  let name = spec;
  let prefix: number | undefined;
  let explode = false;
  if (spec.endsWith("*")) {
    name = spec.slice(0, -1);
    explode = true;
  } else if (spec.includes(":")) {
    const [n = "", len = ""] = spec.split(":", 2);
    if (!PREFIX.test(len)) {
      throw new SyntaxError(`Invalid prefix ":${len}" in URI template "${template}" (must be 1–9999)`);
    }
    name = n;
    prefix = Number(len);
  }
  if (!VARNAME.test(name)) {
    throw new SyntaxError(
      `Invalid variable name "${name}" in URI template "${template}". Names use letters, digits, "_" and "."; ` +
        `percent-encode anything else, e.g. {Company%20Name}`
    );
  }
  return { name, prefix, explode };
}

/** Validate literal text and encode the characters URIs don't allow as-is (RFC 6570 §3.1). */
function literal(text: string, template: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += ch.length;
    if (ch === "%") {
      const hex = text.slice(i, i + 2);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
        throw new SyntaxError(`"%" must start a percent-encoded byte in URI template "${template}"`);
      }
      out += `%${hex}`;
      i += 2;
    } else if (cp < 0x80) {
      if (!LITERAL_ASCII.test(ch)) {
        throw new SyntaxError(`${JSON.stringify(ch)} isn't allowed in URI template "${template}"`);
      }
      out += ch;
    } else if (isUcsOrPrivate(cp)) {
      out += pctEncode(ch);
    } else {
      throw new SyntaxError(`U+${cp.toString(16).toUpperCase()} isn't allowed in URI template "${template}"`);
    }
  }
  return out;
}

// RFC 6570 §2.1 `literals`, ASCII part: everything printable except SP " % < > \ ^ ` { | }.
// The grammar also excludes "'", but it's a URI sub-delim that §3.1 copies as-is, and the
// conformance suite expects '{var}' to expand to 'value', so it's allowed.
const LITERAL_ASCII = /^[!#$&'()*+,\-./0-9:;=?@A-Z[\]_a-z~]$/;

// `ucschar` and `iprivate` from RFC 3987.
function isUcsOrPrivate(cp: number): boolean {
  if (cp >= 0xa0 && cp <= 0xd7ff) return true;
  if (cp >= 0xe000 && cp <= 0xfdcf) return true;
  if (cp >= 0xfdf0 && cp <= 0xffef) return true;
  if (cp >= 0x10000 && cp <= 0x10fffd) {
    if ((cp & 0xfffe) === 0xfffe) return false; // U+xFFFE and U+xFFFF of every plane
    return cp < 0xe0000 || cp > 0xe0fff;
  }
  return false;
}

function expandExpression({ op, specs }: Expression, vars: Readonly<Record<string, unknown>>): string {
  const out: string[] = [];
  for (const spec of specs) {
    const expanded = expandVar(op, spec, vars[spec.name]);
    if (expanded !== undefined) out.push(expanded);
  }
  return out.length === 0 ? "" : op.first + out.join(op.sep);
}

/** One variable's expansion, or `undefined` when it's undefined (RFC 6570 §2.3). */
function expandVar(op: Operator, { name, prefix, explode }: VarSpec, value: unknown): string | undefined {
  const enc = (s: string) => encode(s, op.reserved);
  const named = (s: string) => (s === "" ? name + op.ifemp : `${name}=${enc(s)}`);

  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object") {
    let s = String(value);
    if (prefix !== undefined) s = Array.from(s).slice(0, prefix).join("");
    return op.named ? named(s) : enc(s);
  }
  if (prefix !== undefined) {
    throw new TypeError(`A prefix modifier can't apply to "${name}", which is a list or map`);
  }

  if (Array.isArray(value)) {
    const items = value.filter((v) => v !== undefined && v !== null).map(String);
    if (items.length === 0) return undefined;
    if (explode) return items.map((v) => (op.named ? named(v) : enc(v))).join(op.sep);
    const joined = items.map(enc).join(",");
    return op.named ? `${name}=${joined}` : joined;
  }

  const pairs = Object.entries(value)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, String(v)] as const);
  if (pairs.length === 0) return undefined;
  if (explode) {
    return pairs.map(([k, v]) => (op.named && v === "" ? enc(k) + op.ifemp : `${enc(k)}=${enc(v)}`)).join(op.sep);
  }
  const joined = pairs.flatMap(([k, v]) => [enc(k), enc(v)]).join(",");
  return op.named ? `${name}=${joined}` : joined;
}

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const RESERVED = /^[:/?#[\]@!$&'()*+,;=]$/;

/** Percent-encode a value: only unreserved characters pass, plus reserved ones and existing %XX for `+` and `#`. */
function encode(value: string, reserved: boolean): string {
  let out = "";
  for (let i = 0; i < value.length; ) {
    const ch = String.fromCodePoint(value.codePointAt(i)!);
    i += ch.length;
    if (UNRESERVED.test(ch) || (reserved && RESERVED.test(ch))) {
      out += ch;
    } else if (reserved && ch === "%" && /^[0-9A-Fa-f]{2}$/.test(value.slice(i, i + 2))) {
      out += `%${value.slice(i, i + 2)}`;
      i += 2;
    } else {
      out += pctEncode(ch);
    }
  }
  return out;
}

function pctEncode(ch: string): string {
  return Array.from(new TextEncoder().encode(ch), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}
