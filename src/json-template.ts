/**
 * JSON request bodies with `{column}` placeholders inside string values.
 *
 * The template is parsed as JSON first and placeholders are expanded only
 * inside string values, then the result is serialised again. So the body is
 * always valid JSON and values never need escaping by hand. Literal braces
 * are written `{{` and `}}`, as in Python, Rust and C# format strings
 * (GraphQL queries need this; pass row values through `variables`).
 */

export interface JsonTemplate {
  /** Placeholder names, in order of first use. */
  readonly names: readonly string[];
  /** Fill in the placeholders and serialise. */
  render(values: Readonly<Record<string, string>>): string;
}

type Part = string | { readonly name: string };
type Build = (values: Readonly<Record<string, string>>) => unknown;

/** Parse a template. Throws `SyntaxError` for invalid JSON or a malformed placeholder. */
export function parseJsonTemplate(source: string): JsonTemplate {
  let doc: unknown;
  try {
    doc = JSON.parse(source);
  } catch (e) {
    throw new SyntaxError(`Body template isn't valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  const names = new Set<string>();
  const build = compile(doc, names);
  return { names: [...names], render: (values) => JSON.stringify(build(values)) };
}

function compile(node: unknown, names: Set<string>): Build {
  if (typeof node === "string") {
    const parts = parseFormat(node);
    const text = parts.every((p) => typeof p === "string") ? parts.join("") : undefined;
    if (text !== undefined) return () => text;
    for (const p of parts) if (typeof p !== "string") names.add(p.name);
    return (values) => parts.map((p) => (typeof p === "string" ? p : values[p.name] ?? "")).join("");
  }
  if (Array.isArray(node)) {
    const items = node.map((n) => compile(n, names));
    return (values) => items.map((build) => build(values));
  }
  if (node !== null && typeof node === "object") {
    const entries = Object.entries(node).map(([k, n]) => [k, compile(n, names)] as const);
    return (values) => Object.fromEntries(entries.map(([k, build]) => [k, build(values)]));
  }
  return () => node;
}

/** Split a format string into literal text and `{name}` placeholders. */
export function parseFormat(text: string): Part[] {
  const parts: Part[] = [];
  let lit = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" && text[i + 1] === "{") {
      lit += "{";
      i++;
    } else if (c === "}" && text[i + 1] === "}") {
      lit += "}";
      i++;
    } else if (c === "{") {
      const close = text.indexOf("}", i);
      const name = close === -1 ? "" : text.slice(i + 1, close);
      if (close === -1 || name === "" || name.includes("{")) {
        throw new SyntaxError(`Malformed placeholder in ${JSON.stringify(text)} (write {{ for a literal "{")`);
      }
      if (lit) parts.push(lit);
      lit = "";
      parts.push({ name });
      i = close;
    } else if (c === "}") {
      throw new SyntaxError(`Unmatched "}" in ${JSON.stringify(text)} (write }} for a literal "}")`);
    } else {
      lit += c;
    }
  }
  if (lit) parts.push(lit);
  return parts;
}
