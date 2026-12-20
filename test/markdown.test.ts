import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBlocks, parseInline } from "../src/ui/webview/markdown";

test("bold, italic, code, link", () => {
  assert.deepEqual(parseInline("a **fett** b"), [
    { t: "text", v: "a " }, { t: "strong", c: [{ t: "text", v: "fett" }] }, { t: "text", v: " b" },
  ]);
  assert.deepEqual(parseInline("*k*"), [{ t: "em", c: [{ t: "text", v: "k" }] }]);
  assert.deepEqual(parseInline("`**x**`"), [{ t: "code", v: "**x**" }]); // nothing is formatted inside code
  assert.deepEqual(parseInline("[d](https://x.de)"), [{ t: "link", href: "https://x.de", c: [{ t: "text", v: "d" }] }]);
  assert.deepEqual(parseInline("**a *b***")[0].t, "strong");
});

test("snake_case and 2 * 3 stay text", () => {
  assert.deepEqual(parseInline("my_var_name"), [{ t: "text", v: "my_var_name" }]);
  assert.deepEqual(parseInline("2 * 3 * 4"), [{ t: "text", v: "2 * 3 * 4" }]);
});

test("blocks: heading, lists, code, table, quote", () => {
  const b = parseBlocks("# Titel\n\n- eins\n- **zwei**\n\n1. a\n2. b\n\n```ts\nconst x = 1;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> zitat\n\nText\nzweite Zeile");
  assert.deepEqual(b.map((x) => x.t), ["h", "ul", "ol", "code", "table", "quote", "p"]);
  assert.equal((b[3] as { v: string }).v, "const x = 1;");
  assert.equal((b[4] as { rows: unknown[] }).rows.length, 1);
});

test("open code block while streaming", () => {
  const b = parseBlocks("Hier:\n```\nhalb fertig");
  assert.deepEqual(b.map((x) => x.t), ["p", "code"]);
});
