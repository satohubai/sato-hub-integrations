/**
 * The first key written twice in one object of a JSON text, at any level, or
 * null for none. JSON.parse keeps the last of them without a word, so a file
 * with two caps on one token would run with whichever comes second.
 *
 * `json` must already have parsed: this reads the text token by token and does
 * not check it. A string is one token, so brackets inside it do not count. Keys
 * are compared as JSON reads them, so "a" and "\u0061" are one key.
 */
export function repeatedKey(json: string): string | null {
  const open: (Set<string> | null)[] = []; // the keys so far of each object we are in, null for an array
  let text = ""; // the last token, when that was a string
  for (const [token] of json.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:,]/g)) {
    if (token === "{") open.push(new Set());
    else if (token === "[") open.push(null);
    else if (token === "}" || token === "]") open.pop();
    else if (token === ":") {
      const key = JSON.parse(text) as string;
      const keys = open.at(-1)!;
      if (keys.has(key)) return key;
      keys.add(key);
    }
    text = token;
  }
  return null;
}
