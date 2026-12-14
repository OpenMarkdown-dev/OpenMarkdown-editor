import { RangeSet, RangeValue, StateField, type EditorState, type Text, type Transaction } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  frontmatterOf,
  headingsOf,
  isFenceLine,
  lineToken,
  scanStep,
  type FenceState,
  type FrontmatterRange,
  type Heading,
  type HeadingLine,
  type LineToken,
} from "./headingIndex";
import { progressiveTree, reparsedRange } from "./syntax";
import { labelKey } from "./linkRefs";
import { MERMAID_INFO } from "./mermaid";

/**
 * The document index (change: editor-scale, design D3) — the ONE place the
 * editor keeps what it needs to know about the whole document, kept up to date
 * over the changed region only: an edit rescans the lines it touched and the
 * blocks the parse changed, and maps everything else through the change
 * (`RangeSet.map`, which moves untouched chunks without visiting them). Its
 * consumers read it instead of scanning the document themselves (spec:
 * live-preview-editor / 每次操作的工作量不随文档长度增长):
 *
 * | what                          | from                          | read by                                     |
 * | ----------------------------- | ----------------------------- | ------------------------------------------- |
 * | heading lines (the one model) | `lineToken` / `scanStep` per  | `outline.ts` (outline, `@`, reveal, links), |
 * |   and the frontmatter         |   line (`headingIndex.ts`)    |   heading folds, the signpost, the sidebar  |
 * | reference definitions' labels | the parse, changed blocks     | live preview's link brackets                |
 * | whether there is any math     | the parse, changed blocks     | the formula converter's load trigger        |
 * | the mermaid fences            | the parse, changed blocks     | the diagram render driver                   |
 * | the region the parse changed  | `reparsedRange` (syntax.ts)   | the block field's incremental rebuild       |
 *
 * Headings come from the line scan, never the syntax tree (spec: section-write
 * / 一个标题模型): the tokens here are that scan's own per-line pieces, so the
 * outline is the same as `headingIndex(doc.toString())` — `docIndex.test.ts`
 * holds the two equal over random edits. The syntax-derived parts read the
 * tree as parsed so far (`progressiveTree`) and catch up as it grows, like a
 * decoration.
 */

// ------------------------------------------------------------ heading lines

/** One line that matters to the heading model, with the scan's state after it. */
class LineMark extends RangeValue {
  point = true;
  constructor(
    readonly token: LineToken,
    /** The scan's verdict: a heading (outside fences and the frontmatter). */
    readonly heading: boolean,
    /** The fence the scan is inside after this line. */
    readonly fence: FenceState,
  ) {
    super();
  }
  eq(other: RangeValue): boolean {
    return other instanceof LineMark && other.heading === this.heading && sameFence(other.fence, this.fence) && sameToken(other.token, this.token);
  }
}

const sameFence = (a: FenceState, b: FenceState) => a === b || (!!a && !!b && a.ch === b.ch && a.len === b.len);
const sameToken = (a: LineToken, b: LineToken) => JSON.stringify(a) === JSON.stringify(b);

/** A token as first found, before the scan has stepped over it. */
const unresolved = (token: LineToken) => new LineMark(token, false, null);

interface Lines {
  marks: RangeSet<LineMark>;
  frontmatter: FrontmatterRange | null;
}

/** The marks of the lines in `[from, to]` (whole lines), unresolved. */
function scanLines(doc: Text, from: number, to: number): { from: number; value: LineMark }[] {
  const out: { from: number; value: LineMark }[] = [];
  let line = doc.lineAt(from);
  for (;;) {
    // Cheap precheck: every token starts (after ≤3 spaces) with #, `, ~ or -.
    const c = /^ {0,3}([#`~-])/.exec(line.text);
    if (c) {
      const token = lineToken(line.text);
      if (token) out.push({ from: line.from, value: unresolved(token) });
    }
    if (line.to >= to || line.number === doc.lines) break;
    line = doc.line(line.number + 1);
  }
  return out;
}

/** The frontmatter, from the first two lines and the first `---` mark from line 2 on. */
function frontmatterIn(doc: Text, marks: RangeSet<LineMark>): FrontmatterRange | null {
  if (doc.lines < 2) return null;
  const line2 = doc.line(2);
  return frontmatterOf(doc.line(1).text, line2.text, closeFrom(doc, marks, line2.from), doc.length);
}

function closeFrom(doc: Text, marks: RangeSet<LineMark>, from: number) {
  const line1 = doc.line(1).text;
  // Only a document that opens like frontmatter needs its close looked up.
  if (!isFenceLine(line1)) return null;
  for (const it = marks.iter(from); it.value; it.next()) {
    if (it.value.token.kind === "dashes") {
      const line = doc.lineAt(it.from);
      return { line: line.number, start: line.from, textLen: line.length };
    }
  }
  return null;
}

/** The last mark strictly before `pos`, or null — found by widening windows. */
function markBefore(marks: RangeSet<LineMark>, pos: number): LineMark | null {
  for (let span = 4096; ; span *= 4) {
    const lo = Math.max(0, pos - span);
    let last: LineMark | null = null;
    if (pos > 0) {
      marks.between(lo, pos - 1, (from, _to, value) => {
        if (from < pos) last = value;
      });
    }
    if (last || lo === 0) return last;
  }
}

/**
 * Step the scan over the marks from `from` on, starting in `fence`, until past
 * `until` the stored verdicts agree again; returns the set with every changed
 * verdict replaced. Marks inside the frontmatter are never headings and leave
 * the fence closed (the scan starts after it).
 */
function rescan(marks: RangeSet<LineMark>, from: number, until: number, fence: FenceState, fm: FrontmatterRange | null): RangeSet<LineMark> {
  const replaced: { from: number; value: LineMark }[] = [];
  for (const it = marks.iter(from); it.value; it.next()) {
    const mark = it.value;
    let heading = false;
    let after: FenceState = null;
    if (!fm || it.from > fm.to) {
      const step = scanStep(fence, mark.token);
      heading = step.heading;
      after = step.fence;
    }
    fence = after;
    const same = mark.heading === heading && sameFence(mark.fence, after);
    if (same && it.from > until) break;
    if (!same) replaced.push({ from: it.from, value: new LineMark(mark.token, heading, after) });
  }
  if (!replaced.length) return marks;
  const at = new Set(replaced.map((r) => r.from));
  return marks.update({
    filter: (f) => !at.has(f),
    filterFrom: replaced[0].from,
    filterTo: replaced[replaced.length - 1].from,
    add: replaced.map((r) => r.value.range(r.from)),
  });
}

function buildLines(doc: Text): Lines {
  const found = scanLines(doc, 0, doc.length);
  let marks = RangeSet.of(found.map((m) => m.value.range(m.from)));
  const frontmatter = frontmatterIn(doc, marks);
  marks = rescan(marks, 0, doc.length, null, frontmatter);
  return { marks, frontmatter };
}

function updateLines(value: Lines, tr: Transaction): Lines {
  const doc = tr.state.doc;
  // The new document's lines that hold a change, merged.
  const spans: [number, number][] = [];
  tr.changes.iterChangedRanges((_fA, _tA, fromB, toB) => {
    const a = doc.lineAt(fromB).from;
    const b = doc.lineAt(toB).to;
    const last = spans[spans.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else spans.push([a, b]);
  });
  if (!spans.length) return value;
  const lo = spans[0][0];
  const hi = spans[spans.length - 1][1];
  const inSpan = (pos: number) => spans.some(([a, b]) => a <= pos && pos <= b);
  let marks = value.marks.map(tr.changes).update({
    filter: (from) => !inSpan(from),
    filterFrom: lo,
    filterTo: hi,
    add: spans.flatMap(([a, b]) => scanLines(doc, a, b)).map((m) => m.value.range(m.from)),
    sort: true,
  });
  const frontmatter = frontmatterIn(doc, marks);
  const old = value.frontmatter;
  const moved = old ? tr.changes.mapPos(old.to) : -1;
  if (!frontmatter !== !old || (frontmatter && frontmatter.to !== moved)) {
    // The frontmatter itself changed: every verdict after it may have.
    marks = rescan(marks, 0, doc.length, null, frontmatter);
  } else {
    const before = markBefore(marks, lo);
    const start = frontmatter && lo <= frontmatter.to ? 0 : lo;
    marks = rescan(marks, start, hi, start === 0 ? null : before?.fence ?? null, frontmatter);
  }
  return { marks, frontmatter };
}

// ------------------------------------------------------- syntax-derived parts

class Point extends RangeValue {
  point = true;
}
class Reference extends RangeValue {
  point = true;
  constructor(readonly key: string) {
    super();
  }
  eq(other: RangeValue): boolean {
    return other instanceof Reference && other.key === this.key;
  }
}
const POINT = new Point();

/** The block containers a reference definition can sit in (CommonMark; as `linkRefs.ts`). */
const CONTAINERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);

interface Parsed {
  /** The tree this part was read from. */
  tree: Tree;
  references: RangeSet<Reference>;
  /** Defined labels (`labelKey`-normalised). */
  labels: ReadonlySet<string>;
  math: RangeSet<Point>;
  /** Top-level fenced code whose info string is `mermaid`. */
  mermaid: RangeSet<Point>;
  /** The region of the new document the last update re-read (null: none). */
  reparsed: { from: number; to: number } | null;
}

function inContainers(node: SyntaxNode): boolean {
  for (let p = node.parent; p; p = p.parent) if (!CONTAINERS.has(p.name)) return false;
  return true;
}

/** Read the parts out of `[from, to)` of `tree`. */
function readRegion(state: EditorState, tree: Tree, from: number, to: number) {
  const references: ReturnType<Reference["range"]>[] = [];
  const math: ReturnType<Point["range"]>[] = [];
  const mermaid: ReturnType<Point["range"]>[] = [];
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (node.from < from) return; // read by the block it started in
      if (node.from >= to) return false;
      if (CONTAINERS.has(node.name)) return;
      switch (node.name) {
        case "LinkReference": {
          const n = node.node;
          const label = n.getChild("LinkLabel");
          if (label && n.getChild("URL") && inContainers(n)) {
            references.push(new Reference(labelKey(state.sliceDoc(label.from, label.to).slice(1, -1))).range(node.from));
          }
          return false;
        }
        case "InlineMath":
        case "BlockMath":
          math.push(POINT.range(node.from));
          return false;
        case "FencedCode": {
          const n = node.node;
          const info = n.getChild("CodeInfo");
          if (n.parent?.name === "Document" && info && state.sliceDoc(info.from, info.to).trim().split(/\s+/)[0] === MERMAID_INFO) {
            mermaid.push(POINT.range(node.from));
          }
          return false;
        }
      }
      // Any other block: only a formula can be inside it, and only after a `$`
      // (a quick look at its text instead of a walk of its inline nodes).
      if (!node.type.isTop && node.node.parent && CONTAINERS.has(node.node.parent.name) && !state.sliceDoc(node.from, node.to).includes("$")) return false;
    },
  });
  return { references, math, mermaid };
}

function labelsOf(references: RangeSet<Reference>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const it = references.iter(); it.value; it.next()) out.add(it.value.key);
  return out;
}

function buildParsed(state: EditorState): Parsed {
  const tree = progressiveTree(state);
  const r = readRegion(state, tree, 0, state.doc.length);
  const references = RangeSet.of(r.references);
  return { tree, references, labels: labelsOf(references), math: RangeSet.of(r.math), mermaid: RangeSet.of(r.mermaid), reparsed: { from: 0, to: state.doc.length } };
}

function updateParsed(value: Parsed, tr: Transaction): Parsed {
  const tree = progressiveTree(tr.state);
  if (tree === value.tree && !tr.docChanged) return value.reparsed ? { ...value, reparsed: null } : value;
  const region = reparsedRange(value.tree, tree, tr.changes);
  const map = <T extends RangeValue>(set: RangeSet<T>) => (tr.docChanged ? set.map(tr.changes) : set);
  let references = map(value.references);
  let math = map(value.math);
  let mermaid = map(value.mermaid);
  if (region) {
    const { from, to } = region;
    const r = readRegion(tr.state, tree, from, to);
    const keep = (f: number) => f < from || f >= to;
    references = references.update({ filter: keep, filterFrom: from, filterTo: to, add: r.references });
    math = math.update({ filter: keep, filterFrom: from, filterTo: to, add: r.math });
    mermaid = mermaid.update({ filter: keep, filterFrom: from, filterTo: to, add: r.mermaid });
  }
  const labels = references === value.references ? value.labels : sameKeys(references, value.references) ? value.labels : labelsOf(references);
  return { tree, references, labels, math, mermaid, reparsed: region };
}

/** Whether two reference sets define the same labels (cheap: definitions are few). */
function sameKeys(a: RangeSet<Reference>, b: RangeSet<Reference>): boolean {
  if (a.size !== b.size) return false;
  const ia = a.iter();
  const ib = b.iter();
  for (; ia.value && ib.value; ia.next(), ib.next()) if (ia.value.key !== ib.value.key) return false;
  return true;
}

// ------------------------------------------------------------------- field

export interface DocumentIndex {
  lines: Lines;
  parsed: Parsed;
}

export const documentIndex = StateField.define<DocumentIndex>({
  create: (state) => ({ lines: buildLines(state.doc), parsed: buildParsed(state) }),
  update(value, tr) {
    const lines = tr.docChanged ? updateLines(value.lines, tr) : value.lines;
    const parsed = updateParsed(value.parsed, tr);
    return lines === value.lines && parsed === value.parsed ? value : { lines, parsed };
  },
});

/** The index of `state` — built on demand for a state without the field (a bare test state). */
const detached = new WeakMap<EditorState, DocumentIndex>();
export function indexOf(state: EditorState): DocumentIndex {
  const own = state.field(documentIndex, false);
  if (own) return own;
  let built = detached.get(state);
  if (!built) {
    built = { lines: buildLines(state.doc), parsed: buildParsed(state) };
    detached.set(state, built);
  }
  return built;
}

// ----------------------------------------------------------------- queries

/** A heading line of the model: where it starts and its level. */
export interface HeadingMark {
  from: number;
  level: number;
}

/** The heading that starts exactly at `lineFrom`, or null. */
export function headingLineAt(state: EditorState, lineFrom: number): HeadingMark | null {
  let hit: HeadingMark | null = null;
  indexOf(state).lines.marks.between(lineFrom, lineFrom, (from, _to, mark) => {
    if (from === lineFrom && mark.heading && mark.token.kind === "atx") {
      hit = { from, level: mark.token.level };
      return false;
    }
  });
  return hit;
}

/** The heading lines starting in `[from, to]`, in order. */
export function headingLinesIn(state: EditorState, from: number, to: number): HeadingMark[] {
  const out: HeadingMark[] = [];
  indexOf(state).lines.marks.between(from, to, (f, _t, mark) => {
    if (f >= from && mark.heading && mark.token.kind === "atx") out.push({ from: f, level: mark.token.level });
  });
  return out;
}

/**
 * Where the section of the heading at `heading` ends: the start of the next
 * heading of the same or a higher level, else the document end (the model's
 * `Heading.to`). Walks the heading lines after it until one closes it.
 */
export function sectionEnd(state: EditorState, heading: HeadingMark): number {
  for (const it = indexOf(state).lines.marks.iter(heading.from + 1); it.value; it.next()) {
    const m = it.value;
    if (it.from > heading.from && m.heading && m.token.kind === "atx" && m.token.level <= heading.level) return it.from;
  }
  return state.doc.length;
}

/** The frontmatter of the document (the one rule, kept by the index). */
export function frontmatterOfState(state: EditorState): FrontmatterRange | null {
  return indexOf(state).lines.frontmatter;
}

const outlines = new WeakMap<Text, Heading[]>();

/**
 * Every heading of the document with its section, path and anchor — the one
 * model's `Heading[]`, assembled from the index's heading lines (`headingsOf`)
 * once per document version, on demand: proportional to the number of
 * headings, and read only by whole-document listings (outline, palette,
 * reveal), never per keystroke.
 */
export function headingsOfState(state: EditorState): Heading[] {
  const doc = state.doc;
  let index = outlines.get(doc);
  if (!index) {
    const heads: HeadingLine[] = [];
    for (const it = indexOf(state).lines.marks.iter(); it.value; it.next()) {
      const m = it.value;
      if (!m.heading || m.token.kind !== "atx") continue;
      const line = doc.lineAt(it.from);
      heads.push({ level: m.token.level, text: m.token.text, line: line.number, start: line.from, bodyFrom: Math.min(line.to + 1, doc.length) });
    }
    // Lines as the model counts them (`splitLines`): a final newline opens none.
    const lineCount = doc.length === 0 ? 0 : doc.lines - (doc.sliceString(doc.length - 1) === "\n" ? 1 : 0);
    index = headingsOf(heads, doc.length, lineCount);
    outlines.set(doc, index);
  }
  return index;
}

/** Defined reference labels (as far as the parse has read). */
export function definedLabels(state: EditorState): ReadonlySet<string> {
  return indexOf(state).parsed.labels;
}

/** Whether the document, as parsed so far, holds any formula. */
export function hasMath(state: EditorState): boolean {
  return indexOf(state).parsed.math.size > 0;
}

/** Starts of the top-level `mermaid` fences, as parsed so far. */
export function mermaidStarts(state: EditorState): number[] {
  const out: number[] = [];
  for (const it = indexOf(state).parsed.mermaid.iter(); it.value; it.next()) out.push(it.from);
  return out;
}

/** The region of the document the last transaction's parse changed (null: none). */
export function reparsedIn(state: EditorState): { from: number; to: number } | null {
  return indexOf(state).parsed.reparsed;
}
