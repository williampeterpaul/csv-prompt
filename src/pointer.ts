/**
 * RFC 6901 JSON Pointer: addresses one value in a JSON document,
 * e.g. "/data/tags/0". https://www.rfc-editor.org/rfc/rfc6901
 */

/** Split a pointer into reference tokens. Throws `SyntaxError` for an invalid pointer. */
export function parsePointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    throw new SyntaxError(`JSON Pointer must be empty or start with "/" (got "${pointer}")`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((token) => {
      if (/~(?![01])/.test(token)) {
        throw new SyntaxError(`Invalid escape in JSON Pointer "${pointer}" ("~" must be followed by 0 or 1)`);
      }
      return token.replaceAll("~1", "/").replaceAll("~0", "~");
    });
}

/** The value the tokens point to, or `undefined` if there is none. */
export function resolvePointer(doc: unknown, tokens: readonly string[]): unknown {
  let cur = doc;
  for (const token of tokens) {
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9]\d*)$/.test(token)) return undefined;
      cur = cur[Number(token)];
    } else if (cur !== null && typeof cur === "object" && Object.hasOwn(cur, token)) {
      cur = (cur as Record<string, unknown>)[token];
    } else {
      return undefined;
    }
  }
  return cur;
}
