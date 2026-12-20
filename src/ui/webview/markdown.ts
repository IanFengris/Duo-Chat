// Small Markdown renderer for model answers.
// Only creates DOM nodes with textContent (no innerHTML), so answers cannot inject HTML.
// shortcut: covers common LLM Markdown (headings, lists, code, tables, quotes, bold/italic/links), no nested list indentation; switch to marked + DOMPurify if needed.

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong" | "em" | "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] };

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  | { t: "code"; v: string }
  | { t: "ul" | "ol"; items: Inline[][] }
  | { t: "quote"; c: Inline[] }
  | { t: "hr" }
  | { t: "table"; head: Inline[][]; rows: Inline[][][] };

// ---- inline ---------------------------------------------------------------

// Order matters: code first (nothing is formatted inside), then links, then ** before *.
const INLINE = /(`+)([\s\S]*?)\1|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*([^*\s](?:[^*]*[^*\s])?)\*|(?<![\w])_([^_\s](?:[^_]*[^_\s])?)_(?![\w])/g;

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    if (m.index! > last) out.push({ t: "text", v: s.slice(last, m.index) });
    if (m[1]) out.push({ t: "code", v: m[2].trim() });
    else if (m[3]) out.push({ t: "link", href: m[4], c: parseInline(m[3]) });
    else if (m[5] ?? m[6]) out.push({ t: "strong", c: parseInline((m[5] ?? m[6])!) });
    else if (m[7]) out.push({ t: "del", c: parseInline(m[7]) });
    else out.push({ t: "em", c: parseInline((m[8] ?? m[9])!) });
    last = m.index! + m[0].length;
  }
  if (last < s.length) out.push({ t: "text", v: s.slice(last) });
  return out;
}

// ---- file paths -------------------------------------------------------------

// A file name with extension, optionally with directories, a drive or ./ ../ in front,
// optionally followed by :line(:col) or #Lline.
const PATH_BODY = String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w@.+-]+[\\/])*[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,10}`;
const LINE_SUFFIX = String.raw`(?:(?::|#L)(\d+)(?::\d+)?)?`;
const PATH_IN_TEXT = new RegExp(String.raw`(?<![\w@/\\.:-])(${PATH_BODY})${LINE_SUFFIX}(?![\w/\\])`, "g");
const PATH_EXACT = new RegExp(String.raw`^(${PATH_BODY})${LINE_SUFFIX}$`);

export interface PathRef {
  path: string;
  line?: number;
}
export interface PathMatch extends PathRef {
  start: number;
  end: number;
}

/** File path candidates in plain text. Whether they exist is checked by the extension. */
export function findPaths(text: string): PathMatch[] {
  const out: PathMatch[] = [];
  for (const m of text.matchAll(PATH_IN_TEXT)) {
    // Version numbers and abbreviations like "1.2.3" or "z.B" are not file names.
    if (/^[\d.]+$/.test(m[1]) || /^\w\.\w$/.test(m[1])) continue;
    out.push({ path: m[1], line: m[2] ? Number(m[2]) : undefined, start: m.index!, end: m.index! + m[0].length });
  }
  return out;
}

/** The whole string is a path (for inline code and link targets). */
export function exactPath(s: string): PathRef | undefined {
  const href = s.trim().replace(/^file:\/\/\/?/i, "");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(href) || /^(mailto|javascript|command|data|vscode):/i.test(href)) return undefined;
  const m = PATH_EXACT.exec(href);
  if (!m || /^[\d.]+$/.test(m[1])) return undefined;
  return { path: m[1], line: m[2] ? Number(m[2]) : undefined };
}

/** Decides which candidates become links. known: true = exists, false = no, undefined = not checked yet. */
export interface FileLinker {
  known(path: string): boolean | undefined;
}
let linker: FileLinker = { known: () => undefined };
export function setFileLinker(l: FileLinker): void { linker = l; }

// ---- blocks ---------------------------------------------------------------

const UL = /^\s*[-*+]\s+(.*)$/;
const OL = /^\s*\d+[.)]\s+(.*)$/;
const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
const cells = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => parseInline(c.trim()));

export function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // Code block; a block that is still open (while streaming) runs to the end.
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push({ t: "code", v: body.join("\n") });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { out.push({ t: "h", level: h[1].length, c: parseInline(h[2]) }); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push({ t: "hr" }); i++; continue; }

    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = cells(line);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i].includes("|") && lines[i].trim(); i++) rows.push(cells(lines[i]));
      out.push({ t: "table", head, rows });
      continue;
    }
    const list = UL.test(line) ? UL : OL.test(line) ? OL : undefined;
    if (list) {
      const items: Inline[][] = [];
      for (; i < lines.length && list.test(lines[i]); i++) items.push(parseInline(list.exec(lines[i])![1]));
      out.push({ t: list === UL ? "ul" : "ol", items });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ""));
      out.push({ t: "quote", c: parseInline(body.join("\n")) });
      continue;
    }
    // Paragraph: up to the blank line or the next block start.
    const body: string[] = [];
    for (; i < lines.length && lines[i].trim() && !startsBlock(lines, i); i++) body.push(lines[i]);
    if (!body.length) body.push(lines[i++]);
    out.push({ t: "p", c: parseInline(body.join("\n")) });
  }
  return out;
}

function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i];
  return /^\s*```/.test(l) || /^#{1,6}\s/.test(l) || UL.test(l) || OL.test(l) || /^\s*>/.test(l)
    || (l.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]));
}

// ---- DOM ------------------------------------------------------------------

/** Collects path candidates of one render so the caller can have them checked. */
type Seen = Set<string>;

function fileLink(ref: PathRef, content: Node[], seen: Seen): Node[] {
  seen.add(ref.path);
  if (linker.known(ref.path) !== true) return content;
  const a = document.createElement("a");
  a.className = "file-link";
  a.href = "#";
  a.dataset.path = ref.path;
  if (ref.line) a.dataset.line = String(ref.line);
  a.title = `Open ${ref.path}${ref.line ? `:${ref.line}` : ""}`;
  a.append(...content);
  return [a];
}

function textWithPaths(text: string, seen: Seen): Node[] {
  const out: Node[] = [];
  let last = 0;
  for (const m of findPaths(text)) {
    if (m.start > last) out.push(document.createTextNode(text.slice(last, m.start)));
    out.push(...fileLink(m, [document.createTextNode(text.slice(m.start, m.end))], seen));
    last = m.end;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

function inlineDom(parts: Inline[], seen: Seen): Node[] {
  return parts.flatMap((p): Node[] => {
    switch (p.t) {
      case "text": return textWithPaths(p.v, seen);
      case "code": {
        const e = document.createElement("code");
        e.textContent = p.v;
        const ref = exactPath(p.v);
        return ref ? fileLink(ref, [e], seen) : [e];
      }
      case "link": {
        const content = inlineDom(p.c, seen);
        const ref = exactPath(p.href);
        if (ref && !/^https?:/i.test(p.href)) return fileLink(ref, content, seen);
        const a = document.createElement("a");
        // Only web links are clickable; anything else (javascript:, command: …) stays text.
        if (/^https?:\/\//i.test(p.href)) a.href = p.href;
        a.title = p.href;
        a.append(...content);
        return [a];
      }
      default: { const e = document.createElement(p.t); e.append(...inlineDom(p.c, seen)); return [e]; }
    }
  });
}

function blockDom(b: Block, seen: Seen): HTMLElement {
  switch (b.t) {
    case "code": { const pre = document.createElement("pre"); const c = document.createElement("code"); c.textContent = b.v; pre.append(c); return pre; }
    case "h": { const e = document.createElement(`h${Math.min(b.level + 2, 6)}` as "h3"); e.append(...inlineDom(b.c, seen)); return e; }
    case "hr": return document.createElement("hr");
    case "quote": { const e = document.createElement("blockquote"); e.append(...inlineDom(b.c, seen)); return e; }
    case "ul": case "ol": {
      const e = document.createElement(b.t);
      for (const item of b.items) { const li = document.createElement("li"); li.append(...inlineDom(item, seen)); e.append(li); }
      return e;
    }
    case "table": {
      const table = document.createElement("table");
      const row = (cs: Inline[][], tag: "th" | "td") => {
        const tr = document.createElement("tr");
        for (const c of cs) { const cell = document.createElement(tag); cell.append(...inlineDom(c, seen)); tr.append(cell); }
        return tr;
      };
      table.append(row(b.head, "th"), ...b.rows.map((r) => row(r, "td")));
      return table;
    }
    case "p": { const e = document.createElement("p"); e.append(...inlineDom(b.c, seen)); return e; }
  }
}

/** Renders text into target; returns the file path candidates it contains. */
export function renderMarkdown(target: HTMLElement, text: string): Set<string> {
  const seen: Seen = new Set();
  target.replaceChildren(...parseBlocks(text).map((b) => blockDom(b, seen)));
  return seen;
}
