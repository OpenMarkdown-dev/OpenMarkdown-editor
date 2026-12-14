import { ensureSyntaxTree, syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { Prec, type ChangeDesc, type EditorState } from "@codemirror/state";
import { keymap, ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";

/**
 * The ONE place the markdown syntax tree is read (spec: live-preview-editor /
 * 语法树只从一处取; change: syntax-access). Every caller names what it needs,
 * and each need has exactly one accessor:
 *
 * | need                                   | accessor                          | cost / guarantee                         |
 * | -------------------------------------- | --------------------------------- | ---------------------------------------- |
 * | a key or command at a position         | `treeUpTo(state, pos)`            | unbounded but local; always complete     |
 * | the same, for library code that reads  | `withTreeUpTo` / `forceTreeUpTo`  | as above, and the state's field holds it |
 * |   the state's own language field       |                                   |                                          |
 * | a whole-document listing               | `boundedTree(state, upto?)`       | bounded budget; says `complete` or not   |
 * | a decoration                           | `progressiveTree(state)` +        | whatever is parsed; MUST rebuild when    |
 * |                                        |   `treeChanged(update)`           |   `treeChanged` says the tree grew;      |
 * |                                        |                                   |   NEVER forces the parse further         |
 * | a test / fixture state                 | `withCompleteTree(state)`         | unbounded; whole document                |
 *
 * Why it matters (docs/dev-notes.md 「语法树「半截」」): `@codemirror/language`
 * parses for only 20ms when a state is created and on every transaction, then
 * freezes a partial tree in the state's language field. `ensureSyntaxTree`
 * advances the shared parse and returns a fuller tree but does NOT update that
 * field, which is what `syntaxTree(state)` — and library code such as
 * `foldable`, lang-markdown's `headerIndent` and its Enter / Backspace commands
 * — read. So a tree is either asked for with a named guarantee here, or not at
 * all; the gate `syntaxGate.test.ts` fails any other call to the library's
 * tree functions.
 *
 * What brings the parse to what the user looks at is `viewportParse` below —
 * the one driver, in bounded slices — never a decoration (change: editor-scale;
 * spec: live-preview-editor / 每次操作的工作量不随文档长度增长).
 */

/**
 * Milliseconds a whole-document consumer may spend parsing in one call. One
 * cold pass covers roughly 1.5MB of markdown (≈10× `fixtures/perf/long-document.md`,
 * measured ~3MB/s in node); the work is kept in the shared parse, so the next
 * call continues where this one stopped and a larger document converges.
 */
export const WHOLE_DOC_BUDGET_MS = 500;

/** A tree with an explicit answer to "does it reach where I asked?". */
export interface BoundedTree {
  tree: Tree;
  /** True when `tree` is the full parse through the requested position. */
  complete: boolean;
}

/**
 * One whole-document answer per state: a state never changes, so neither does
 * its bounded tree, and a caller that asks repeatedly for the same state must
 * not spend the budget again each time.
 */
const wholeDoc = new WeakMap<EditorState, BoundedTree>();

/** End of the line holding `pos` (clamped into the document). */
function lineEndAt(state: EditorState, pos: number): number {
  return state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length))).to;
}

/**
 * Whether every top-level block that starts on or before `lineEnd` is closed in
 * `tree`: some top-level block starts after it. A markdown block only ends when
 * the parser has seen the line that does not continue it, so the next sibling
 * is the proof (blank lines alone are not — a list resumes after them).
 */
function closedThrough(tree: Tree, lineEnd: number): boolean {
  const last = tree.topNode.lastChild;
  return !!last && last.from > lineEnd;
}

/**
 * The tree, complete through the end of the top-level block that holds `pos`
 * (or the document end). What a key or a command at `pos` reads: the block
 * around the caret, its list siblings and everything before it are final.
 * Unbounded, but local — it parses no further than that block (an unclosed
 * fence is the one block that runs to the end of the document, and its end is
 * exactly what the fence key needs to know).
 */
export function treeUpTo(state: EditorState, pos: number): Tree {
  const len = state.doc.length;
  const lineEnd = lineEndAt(state, pos);
  let upto = lineEnd;
  for (let step = 1024; ; step *= 2) {
    const tree = ensureSyntaxTree(state, upto, Infinity);
    if (!tree) return syntaxTree(state); // no language: the empty tree
    if (upto >= len || closedThrough(tree, lineEnd)) return tree;
    upto = Math.min(len, upto + step);
  }
}

/**
 * `state`, or a copy whose language field holds `tree`. An empty transaction
 * is how the field catches up with the shared parse (its `apply` takes the
 * context's tree when nothing else changed).
 */
function adopt(state: EditorState, tree: Tree): EditorState {
  return syntaxTree(state) === tree ? state : state.update({}).state;
}

/** `treeUpTo`, with the state's own field holding it — for library calls on a bare state. */
export function withTreeUpTo(state: EditorState, pos: number): EditorState {
  return adopt(state, treeUpTo(state, pos));
}

/**
 * `treeUpTo` for a view: after this, `view.state`'s field holds the tree
 * complete through `pos`'s block, so library commands read it too. Dispatches
 * an empty transaction when the field is behind — call it from a key handler
 * or a command, never from inside an update.
 */
export function forceTreeUpTo(view: EditorView, pos: number): void {
  if (syntaxTree(view.state) !== treeUpTo(view.state, pos)) view.dispatch({});
}

/**
 * The body editor's key choke point: before ANY binding sees a key — the
 * structure entry, the registry's editor-scope commands, and CodeMirror's own
 * defaults that read the tree at the caret (syntax selection, bracket
 * matching, indentation) — the view's field holds the tree complete through
 * the caret's block. Never takes the key. Skipped while an IME composition is
 * open (the composition owns the input; nothing is dispatched under it).
 */
export const settleTreeOnKey = Prec.highest(
  keymap.of([
    {
      any: (view) => {
        if (!view.composing) forceTreeUpTo(view, view.state.selection.main.head);
        return false;
      },
    },
  ]),
);

/**
 * A whole-document (or "everything before `upto`") consumer's tree: parse for
 * at most `budgetMs`, then report honestly. On a miss the tree is what the
 * parse reached — the caller MUST surface `complete: false`, never present the
 * prefix as the whole.
 */
export function boundedTree(
  state: EditorState,
  upto: number = state.doc.length,
  budgetMs: number = WHOLE_DOC_BUDGET_MS,
): BoundedTree {
  const to = Math.max(0, Math.min(upto, state.doc.length));
  const whole = to === state.doc.length && budgetMs === WHOLE_DOC_BUDGET_MS;
  const known = whole ? wholeDoc.get(state) : undefined;
  if (known) return known;
  const tree = ensureSyntaxTree(state, to, budgetMs);
  let result: BoundedTree;
  if (tree) result = { tree, complete: true };
  else {
    // Out of budget: let the field take what the parse reached so far (a
    // detached state — nothing is dispatched), so the caller gets the longest
    // prefix.
    const caught = state.update({}).state;
    result = { tree: syntaxTree(caught), complete: syntaxTreeAvailable(caught, to) };
  }
  if (whole) wholeDoc.set(state, result);
  return result;
}

/**
 * The tree as parsed so far — for decorations only. Contract: a decoration
 * built from it MUST rebuild when `treeChanged(update)` is true, so what the
 * background parse adds later shows up.
 */
export function progressiveTree(state: EditorState): Tree {
  return syntaxTree(state);
}

/** Whether the parsed tree differs between an update's start and end state. */
export function treeChanged(update: Pick<ViewUpdate, "state" | "startState">): boolean {
  return syntaxTree(update.state) !== syntaxTree(update.startState);
}

/**
 * Whether the shared parse has reached `pos` — said, not done: never parses.
 * What the viewport driver and the scale gate ask (change: editor-scale).
 */
export function parseReached(state: EditorState, pos: number): boolean {
  return syntaxTreeAvailable(state, pos);
}

/** The top-level block holding `pos`, else the first one after it (null past the last). */
function topAt(tree: Tree, pos: number): SyntaxNode | null {
  return tree.topNode.childAfter(pos);
}

/**
 * Where two parses of a document disagree: the range of the NEW document whose
 * top-level blocks may differ from the old tree's mapped through `changes`, or
 * null when nothing does (change: editor-scale, design D3). What incremental
 * consumers (the document index, the block field) rebuild — never the whole
 * document unless the parse really changed all of it (an opened fence).
 *
 * It starts at the top-level block before the first change (an edit can join
 * the block above: a `---` under a paragraph turns it into a heading) and ends
 * where the two trees agree again — the first top-level block past the last
 * change that both trees have, at the same mapped place, with the same name
 * and end (a block the old parse cut short at its end never counts). Without a doc change (the background parse grew the tree), it is
 * the old tree's last block, which the old parse cut short, to the new end.
 * Cost: a few `childAfter` steps (logarithmic) per block until they agree.
 */
export function reparsedRange(
  oldTree: Tree,
  newTree: Tree,
  changes: ChangeDesc,
): { from: number; to: number } | null {
  if (oldTree === newTree) return null;
  let a = -1;
  let b = -1;
  changes.iterChangedRanges((_fA, _tA, fromB, toB) => {
    if (a < 0) a = fromB;
    b = toB;
  });
  if (a < 0) {
    // Growth only: from the old parse's last (cut) block to the new end.
    if (newTree.length <= oldTree.length) return newTree.length === oldTree.length ? null : { from: 0, to: newTree.length };
    a = b = Math.max(0, oldTree.length - 1);
  }
  const first = topAt(newTree, Math.max(0, a - 1));
  const from = first ? Math.min(a, (first.prevSibling ?? first).from) : Math.min(a, newTree.length);
  const back = changes.invertedDesc;
  for (let c = topAt(newTree, b); c; c = c.nextSibling) {
    if (c.from < b) continue;
    const at = back.mapPos(c.from, 1);
    const o = oldTree.topNode.childAfter(at);
    if (o && o.from === at && o.name === c.name && changes.mapPos(o.to, 1) === c.to && (o.to < oldTree.length || oldTree.length >= changes.length)) {
      return { from, to: c.from };
    }
  }
  return { from, to: Math.max(b, newTree.length) };
}

/**
 * A state whose field holds the complete tree of the whole document —
 * unbounded. For test and fixture factories, which must never see a partial
 * tree whatever the machine's load.
 */
export function withCompleteTree(state: EditorState): EditorState {
  const tree = ensureSyntaxTree(state, state.doc.length, Infinity);
  return tree ? adopt(state, tree) : state;
}

/**
 * Milliseconds a newly opened view may parse toward its viewport before its
 * first paint. Measured in WebKit (change: editor-scale, design D2): the parse
 * runs at ~1 MB/s there, so this covers a note of ~200 KB opened at its end —
 * it paints rendered in its first frame, as it always did (it used to block
 * for the whole parse, at any size). A larger note paints its text at once and
 * renders as `viewportParse` reaches the viewport.
 */
export const OPEN_PARSE_BUDGET_MS = 200;

/** Milliseconds of one background slice of `viewportParse`; input runs between slices. */
export const PARSE_SLICE_MS = 16;

/**
 * Brings the parse to the end of the viewport — the one driver (change:
 * editor-scale, design D2). CodeMirror's own worker parses toward the viewport
 * too, but stops after 3s per 30s, so a large note opened at its end would
 * stay unrendered for half a minute; a decoration that forced the parse
 * instead froze the window for the whole document. This continues ONE parse
 * in slices of `PARSE_SLICE_MS` and yields to input between them. A slice
 * never stops the parse short of the viewport: a parse cut at a position and
 * resumed re-walks every block before it (Lezer's reuse is per top-level
 * block), which made slicing quadratic in the note. The tree is published
 * when the parse reaches the viewport, as an empty transaction (how the
 * state's field takes it); `treeChanged` then rebuilds what reads it — the
 * block field and the index over the region it added. The first run happens
 * before the view's first paint with `OPEN_PARSE_BUDGET_MS`. Skipped while an
 * IME composition is open.
 */
export const viewportParse = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | null = null;
    private alive = true;

    constructor(private readonly view: EditorView) {
      queueMicrotask(() => this.run(OPEN_PARSE_BUDGET_MS));
    }

    update(u: ViewUpdate) {
      if (u.viewportChanged || u.docChanged) this.schedule();
    }

    /** Where the parse must reach: the end of the rendered viewport. */
    private target(): number {
      return Math.min(this.view.state.doc.length, this.view.viewport.to);
    }

    private schedule() {
      if (this.timer || !this.alive) return;
      if (parseReached(this.view.state, this.target())) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.run(PARSE_SLICE_MS);
      }, 0);
    }

    private run(budgetMs: number) {
      if (!this.alive) return;
      const view = this.view;
      if (view.composing) return this.schedule();
      // Continues the parse in progress (`ensureSyntaxTree` keeps it in the
      // shared context); null until it reaches the viewport's end.
      const tree = ensureSyntaxTree(view.state, this.target(), budgetMs);
      if (!tree) return this.schedule();
      if (tree !== syntaxTree(view.state)) view.dispatch({});
    }

    destroy() {
      this.alive = false;
      if (this.timer) clearTimeout(this.timer);
    }
  },
);
