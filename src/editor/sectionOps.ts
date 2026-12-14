/**
 * Section-level read/write on plain markdown text (spec: section-write).
 *
 * Pure string functions — no CodeMirror imports — so vitest can assert the
 * shared vectors in `fixtures/section-write/` (the arbitration source this
 * implementation and the Rust mirror `src-tauri/crates/openmd-section` must both
 * satisfy). The algorithm is deliberately identical on both sides: a
 * fence/frontmatter-aware ATX line scan, NOT the Lezer tree — Lezer also
 * yields headings inside blockquotes/lists and knows no YAML frontmatter,
 * neither of which may anchor a write (design D1/D3). Everything here is
 * synchronous, so the bridge can verify-compute-dispatch in one JS task
 * (design D4 re-verify invariant). Which lines are headings, where sections
 * end, paths, anchors and matching all come from the one heading model
 * (`headingIndex.ts`; change: heading-model).
 */

import { frontmatterRange, headingIndex, resolveHeading, splitLines, type Heading } from "./headingIndex";

/** A section is a heading of the one heading model (`headingIndex.ts`). */
export type Section = Heading;

export type WriteOperation = "append" | "prepend" | "replace";

export interface WriteArgs {
  heading?: string;
  operation: string;
  content: string;
  baseHash?: string;
}

export interface WritePlan {
  from: number;
  to: number;
  insert: string;
}

export type WriteResult =
  | {
      ok: true;
      plan: WritePlan;
      newText: string;
      /** Absent when the written content itself re-anchors ambiguously. */
      newBaseHash?: string;
    }
  | { ok: false; code: string; params: Record<string, string> };

export type ReadResult =
  | {
      ok: true;
      text: string;
      baseHash: string;
      range?: { fromLine: number; toLine: number };
      outline?: string[];
    }
  | { ok: false; code: string; params: Record<string, string> };

/** Mirror of the document store's normalization (content fidelity). */
export function normalizeEol(raw: string): string {
  return raw.includes("\r\n") ? raw.replaceAll("\r\n", "\n") : raw;
}

/**
 * FNV-1a 64 over UTF-8 bytes, lowercase hex, 16 digits. Opaque token on the
 * wire (design D2: the spec promises no algorithm); shared vectors pin the
 * TS/Rust pair to identical output.
 */
export function fnv1a64(text: string): string {
  const PRIME = 0x100000001b3n;
  const MASK = 0xffffffffffffffffn;
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * PRIME) & MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Char offset where document-level content starts (after frontmatter). */
export function bodyStart(text: string): number {
  return frontmatterRange(text)?.bodyFrom ?? 0;
}

/** Every section of `text` — the heading index (spec: 一个标题模型). */
export function parseSections(text: string): Section[] {
  return headingIndex(text);
}

type AnchorHit =
  | { kind: "hit"; section: Section }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "notFound" };

/**
 * Anchor resolution — the heading model's (`resolveHeading`); a write never
 * guesses, so several matches are refused with every candidate's anchor.
 */
function resolveAnchor(sections: Section[], query: string): AnchorHit {
  const hit = resolveHeading(sections, query);
  if (hit.kind === "hit") return { kind: "hit", section: hit.heading };
  // A candidate always has text (it matched a non-empty last segment), so an anchor.
  if (hit.kind === "ambiguous") return { kind: "ambiguous", candidates: hit.candidates.map((h) => h.anchor!) };
  return { kind: "notFound" };
}

function trailingNewlines(s: string): number {
  let n = 0;
  while (n < s.length && s[s.length - 1 - n] === "\n") n++;
  return n;
}

function leadingNewlines(s: string): number {
  let n = 0;
  while (n < s.length && s[n] === "\n") n++;
  return n;
}

function isBlank(lineText: string): boolean {
  return lineText.trim().length === 0;
}

/** Offset after the last non-blank line inside [from,to) — or `from`. */
function appendAt(text: string, from: number, to: number): number {
  const region = splitLines(text.slice(from, to));
  for (let i = region.length - 1; i >= 0; i--) {
    if (!isBlank(region[i].text)) {
      return Math.min(from + region[i].start + region[i].text.length + 1, to);
    }
  }
  return from;
}

/** Offset of the first non-blank line inside [from,to) — or `from`. */
function prependAt(text: string, from: number, to: number): number {
  const region = splitLines(text.slice(from, to));
  for (const line of region) {
    if (!isBlank(line.text)) return from + line.start;
  }
  return from;
}

/**
 * Separator rule (design open question 2, pinned by the vectors): one blank
 * line between the block and existing content on each side; the block always
 * ends its line. Blocks arrive stripped of leading/trailing newline runs.
 */
function insertionBetween(before: string, after: string, block: string): string {
  const sepBefore =
    before.length === 0 ? "" : "\n".repeat(Math.max(0, 2 - trailingNewlines(before)));
  const sepAfter =
    after.length === 0 ? "\n" : "\n".repeat(Math.max(1, 2 - leadingNewlines(after)));
  return sepBefore + block + sepAfter;
}

function err(code: string, params: Record<string, string> = {}): {
  ok: false;
  code: string;
  params: Record<string, string>;
} {
  return { ok: false, code, params };
}

/**
 * Section read (spec: 节级读). No heading = document level: outline (every
 * section's anchor, directly usable as the heading), whole content, whole-text hash.
 */
export function readSection(text: string, heading?: string): ReadResult {
  const sections = parseSections(text);
  if (heading === undefined || heading.trim() === "") {
    return {
      ok: true,
      // Every entry reads back its section; a heading with no text names nothing.
      outline: sections.flatMap((s) => (s.anchor === null ? [] : [s.anchor])),
      text,
      baseHash: fnv1a64(text),
    };
  }
  const hit = resolveAnchor(sections, heading);
  if (hit.kind === "notFound") return err("NOT_FOUND", { heading });
  if (hit.kind === "ambiguous") {
    return err("AMBIGUOUS_HEADING", { candidates: JSON.stringify(hit.candidates) });
  }
  const sec = hit.section;
  const content = text.slice(sec.from, sec.to);
  return {
    ok: true,
    text: content,
    baseHash: fnv1a64(content),
    range: { fromLine: sec.fromLine, toLine: sec.toLine },
  };
}

/**
 * Plan a section write against normalized text (spec: 写操作语义 / 乐观并发).
 * Returns the precise change for a CM6 dispatch plus the resulting text —
 * pure computation, no side effects; both the live-buffer and the disk path
 * consume the plan.
 */
export function planWrite(text: string, args: WriteArgs): WriteResult {
  const { heading, operation, baseHash } = args;
  if (operation !== "append" && operation !== "prepend" && operation !== "replace") {
    return err("INVALID_ARGS", { detail: `unknown operation: ${operation}` });
  }

  // Leading/trailing newline runs are separator territory (insertionBetween
  // owns them); internal structure passes through verbatim.
  const block = normalizeEol(args.content).replace(/^\n+/, "").replace(/\n+$/, "");
  if (block === "" && operation !== "replace") {
    return err("INVALID_ARGS", { detail: "content is empty" });
  }

  const sections = parseSections(text);
  let region: { from: number; to: number };
  let hashRegion: { from: number; to: number };
  let anchor: string | undefined;

  if (heading === undefined || heading.trim() === "") {
    // Document-level anchor: whole-file replace is exactly the shape this
    // capability exists to eliminate (spec: 文档级 replace 被拒绝).
    if (operation === "replace") {
      return err("INVALID_ARGS", { detail: "document-level replace is not allowed" });
    }
    region = { from: bodyStart(text), to: text.length };
    hashRegion = { from: 0, to: text.length };
  } else {
    const hit = resolveAnchor(sections, heading);
    if (hit.kind === "notFound") return err("NOT_FOUND", { heading });
    if (hit.kind === "ambiguous") {
      return err("AMBIGUOUS_HEADING", { candidates: JSON.stringify(hit.candidates) });
    }
    anchor = heading;
    region = { from: hit.section.bodyFrom, to: hit.section.to };
    hashRegion = { from: hit.section.from, to: hit.section.to };
  }

  if (operation === "replace" && !baseHash) {
    return err("INVALID_ARGS", { detail: "replace requires baseHash" });
  }
  if (baseHash) {
    const current = text.slice(hashRegion.from, hashRegion.to);
    const currentHash = fnv1a64(current);
    if (currentHash !== baseHash) {
      return err("CONFLICT", { text: current, baseHash: currentHash });
    }
  }

  let plan: WritePlan;
  if (operation === "replace") {
    const insert =
      block === ""
        ? ""
        : insertionBetween(text.slice(0, region.from), text.slice(region.to), block);
    plan = { from: region.from, to: region.to, insert };
  } else {
    const at =
      operation === "append"
        ? appendAt(text, region.from, region.to)
        : prependAt(text, region.from, region.to);
    plan = {
      from: at,
      to: at,
      insert: insertionBetween(text.slice(0, at), text.slice(at), block),
    };
  }

  const newText = text.slice(0, plan.from) + plan.insert + text.slice(plan.to);

  // Re-anchor in the result for the fresh token; written content may itself
  // introduce a colliding heading — then no honest hash exists and the agent
  // re-reads (returning a wrong-region hash would be worse than none).
  let newBaseHash: string | undefined;
  if (anchor === undefined) {
    newBaseHash = fnv1a64(newText);
  } else {
    const reHit = resolveAnchor(parseSections(newText), anchor);
    if (reHit.kind === "hit") {
      newBaseHash = fnv1a64(newText.slice(reHit.section.from, reHit.section.to));
    }
  }
  return { ok: true, plan, newText, newBaseHash };
}

// ---- edit_note: content-anchored edits, applied atomically (change mcp-local-hub) ----
//
// One referee per file: whoever applies an edit (the live buffer, the disk
// under a lock, the cloud's Durable Object) resolves it against the text AS IT
// IS at that moment. AI edits are anchored by CONTENT — an exact old text, or a
// heading — never by position, so a person typing elsewhere never invalidates
// them. Only a semantic conflict (the anchor text gone or ambiguous, a missing
// heading, a stale hash on a whole-section replace) goes back to the AI.

/** One edit of `edit_note`, validated. */
export type NoteEdit =
  | { kind: "text"; oldText: string; newText: string }
  | { kind: "insert"; heading?: string; at: "append" | "prepend"; content: string }
  | { kind: "replace"; heading: string; content: string; baseHash: string };

/** Most edits in one call. */
export const MAX_EDITS = 50;

export type EditsParse = { ok: true; edits: NoteEdit[] } | { ok: false; code: string; params: Record<string, string> };

/**
 * The `edits` argument → validated edits. Each item is exactly one of
 * `{old_text, new_text}`, `{heading?, append | prepend}`, `{heading, replace,
 * baseHash}`; anything else is INVALID_ARGS naming the item's index.
 */
export function parseEdits(raw: unknown): EditsParse {
  if (!Array.isArray(raw) || raw.length === 0) return err("INVALID_ARGS", { detail: "edits must be a non-empty array" });
  if (raw.length > MAX_EDITS) return err("INVALID_ARGS", { detail: `at most ${MAX_EDITS} edits in one call` });
  const out: NoteEdit[] = [];
  for (let i = 0; i < raw.length; i++) {
    const bad = (detail: string) => err("INVALID_ARGS", { index: String(i), detail });
    const e = raw[i] as Record<string, unknown> | null;
    if (typeof e !== "object" || e === null || Array.isArray(e)) return bad("each edit is an object");
    const ops = (["append", "prepend", "replace"] as const).filter((k) => e[k] !== undefined);
    const heading = e.heading === undefined ? undefined : e.heading;
    if (heading !== undefined && typeof heading !== "string") return bad("heading must be a string");
    const h = typeof heading === "string" && heading.trim() !== "" ? heading : undefined;
    if (e.old_text !== undefined) {
      if (ops.length > 0 || h !== undefined || e.baseHash !== undefined) return bad("an old_text edit takes only old_text and new_text");
      if (typeof e.old_text !== "string" || e.old_text === "") return bad("old_text must be a non-empty string");
      if (typeof e.new_text !== "string") return bad("new_text must be a string (it may be empty)");
      out.push({ kind: "text", oldText: normalizeEol(e.old_text), newText: normalizeEol(e.new_text) });
      continue;
    }
    if (ops.length !== 1) return bad("each edit is exactly one of: old_text + new_text, append, prepend, replace");
    const op = ops[0];
    const content = e[op];
    if (typeof content !== "string") return bad(`${op} must be a string`);
    if (op === "replace") {
      if (h === undefined) return bad("replace needs a heading (document-level replace is not allowed)");
      if (typeof e.baseHash !== "string" || e.baseHash === "") return bad("replace requires baseHash from read_note");
      out.push({ kind: "replace", heading: h, content, baseHash: e.baseHash });
    } else {
      if (e.baseHash !== undefined) return bad("append and prepend take no baseHash");
      out.push({ kind: "insert", at: op, content, ...(h !== undefined ? { heading: h } : {}) });
    }
  }
  return { ok: true, edits: out };
}

export interface EditsPlan {
  ok: true;
  /** The precise changes, ascending, in the ORIGINAL text's coordinates: one CM6 dispatch. */
  changes: WritePlan[];
  newText: string;
  /** Fresh baseHash of every named section an edit touched, by anchor. */
  hashes: Record<string, string>;
}

export type EditsResult = EditsPlan | { ok: false; code: string; params: Record<string, string> };

/** The deepest named section holding offset `at`. */
function sectionAt(sections: Section[], at: number): Section | undefined {
  let best: Section | undefined;
  for (const s of sections) if (s.anchor !== null && s.from <= at && at < Math.max(s.to, s.from + 1) && (!best || s.from >= best.from)) best = s;
  return best;
}

/** Do two changes claim the same text? An insertion is a point; a point inside or at the start of a replaced range, or two points at one place, is an overlap. */
function overlaps(a: WritePlan, b: WritePlan): boolean {
  const pa = a.from === a.to;
  const pb = b.from === b.to;
  if (pa && pb) return a.from === b.from;
  if (pa) return b.from <= a.from && a.from < b.to;
  if (pb) return a.from <= b.from && b.from < a.to;
  return a.from < b.to && b.from < a.to;
}

/**
 * Plan `edits` against `text`, all or nothing: every edit resolves against the
 * same current text; any failure, or two edits claiming the same text, plans
 * nothing (spec: section-write / edit_note).
 */
export function planEdits(text: string, edits: NoteEdit[]): EditsResult {
  const changes: (WritePlan & { index: number; heading?: string })[] = [];
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    const index = String(i);
    if (e.kind === "text") {
      const first = text.indexOf(e.oldText);
      if (first < 0) return err("NOT_FOUND", { index, detail: "old_text does not occur in the note (copy it from read_note)" });
      let count = 0;
      for (let at = first; at >= 0; at = text.indexOf(e.oldText, at + 1)) count++;
      if (count > 1) return err("AMBIGUOUS_TEXT", { index, count: String(count), detail: `old_text occurs ${count} times; include more of the surrounding text` });
      changes.push({ from: first, to: first + e.oldText.length, insert: e.newText, index: i });
    } else {
      const r = planWrite(text, {
        heading: e.heading,
        operation: e.kind === "replace" ? "replace" : e.at,
        content: e.content,
        baseHash: e.kind === "replace" ? e.baseHash : undefined,
      });
      if (!r.ok) return err(r.code, { ...r.params, index });
      changes.push({ ...r.plan, index: i, ...(e.heading !== undefined ? { heading: e.heading } : {}) });
    }
  }
  const sorted = [...changes].sort((a, b) => a.from - b.from || a.to - b.to || a.index - b.index);
  for (let i = 0; i < sorted.length; i++)
    for (let j = i + 1; j < sorted.length && sorted[j].from <= sorted[i].to; j++)
      if (overlaps(sorted[i], sorted[j]))
        return err("OVERLAPPING_EDITS", { index: String(Math.max(sorted[i].index, sorted[j].index)), other: String(Math.min(sorted[i].index, sorted[j].index)), detail: "two edits claim the same text; nothing was applied" });

  let newText = "";
  let at = 0;
  let delta = 0;
  const touched = new Map<string, number | null>(); // anchor → a position in the new text, or null = resolve by heading
  for (const c of sorted) {
    newText += text.slice(at, c.from) + c.insert;
    at = c.to;
    if (c.heading !== undefined) touched.set(c.heading, null);
    else touched.set(`\u0000${c.index}`, c.from + delta);
    delta += c.insert.length - (c.to - c.from);
  }
  newText += text.slice(at);

  const sections = parseSections(newText);
  const hashes: Record<string, string> = {};
  const found: [string, string][] = [];
  for (const [key, pos] of touched) {
    if (pos === null) {
      const hit = resolveAnchor(sections, key);
      if (hit.kind === "hit" && hit.section.anchor !== null) found.push([hit.section.anchor, fnv1a64(newText.slice(hit.section.from, hit.section.to))]);
    } else {
      const s = sectionAt(sections, pos);
      if (s?.anchor) found.push([s.anchor, fnv1a64(newText.slice(s.from, s.to))]);
    }
  }
  for (const [k, v] of found) hashes[k] = v;
  return { ok: true, changes: sorted.map(({ from, to, insert }) => ({ from, to, insert })), newText, hashes };
}
