import { EditorState, type Extension, type Line, type Text, type Transaction, type TransactionSpec } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { dialectMarkdownParser } from "./dialectParser";
import { treeUpTo } from "./syntax";

/**
 * N8 (spec: editor-fidelity / 编辑不改变未触及行的结构 + 规整登记表 N8): a line
 * the user did not edit keeps its structure. GFM continues a table through every
 * following non-blank line and a paragraph absorbs the lines after it, so typing
 * on the ONLY blank line between two top-level blocks would pull the block below
 * into the one above. When user input (typing, paste, drop, IME commit) turns
 * such a lone separator into text, the same transaction also inserts one line
 * break after the edited line: the block below stays separated, and the keystroke
 * and the break are one undo step. The edited line itself keeps its GFM meaning,
 * except that column-0 text right under a table or a list item starts a
 * paragraph (`paragraphBreak` below).
 *
 * Only for a separator directly in the document node (start state's tree):
 * blank lines inside fenced code, front matter, HTML blocks, lists and quotes
 * are content or part of their container. Never for undo / redo, agent / remote
 * edits, `setDoc` or structure keys — none of them carries these user events.
 */

/** The user events this rule answers (`input.type` covers `input.type.compose`). */
const USER_INPUT = ["input.type", "input.paste", "input.drop"] as const;

const isBlank = (line: Line) => /^[ \t]*$/.test(line.text);

/** The lone top-level separator line of `state` at line number `n`, or null. */
function loneSeparator(state: EditorState, doc: Text, n: number): Line | null {
  if (n <= 1 || n >= doc.lines) return null;
  const line = doc.line(n);
  if (!isBlank(line) || isBlank(doc.line(n - 1)) || isBlank(doc.line(n + 1))) return null;
  // Complete through the block around the line (and so the block after it): no guessing.
  const tree = treeUpTo(state, line.from);
  for (const side of [-1, 1] as const) {
    const pos = side < 0 ? line.from : line.to;
    if (tree.resolveInner(pos, side).name !== "Document") return null;
  }
  return line;
}

/**
 * The line break N8 adds for `tr`, as a change in `tr`'s START document, or
 * null when the rule does not apply. Pure: reads the transaction only.
 */
export function separatorBreak(tr: Transaction): { from: number; insert: string } | null {
  if (!tr.docChanged || !USER_INPUT.some((e) => tr.isUserEvent(e))) return null;
  const ranges: { fromA: number; toA: number; toB: number }[] = [];
  tr.changes.iterChanges((fromA, toA, _fromB, toB) => ranges.push({ fromA, toA, toB }));
  if (ranges.length !== 1) return null;
  const { fromA, toA, toB } = ranges[0];
  const start = tr.startState;
  const at = start.doc.lineAt(fromA);
  if (start.doc.lineAt(toA).number !== at.number) return null; // touches more than one line
  const sep = loneSeparator(start, start.doc, at.number);
  if (!sep) return null;
  // In the result: the edited line is text and the old "below" line follows it directly.
  const doc = tr.newDoc;
  const edited = doc.lineAt(toB);
  if (isBlank(edited)) return null;
  const below = doc.lineAt(tr.changes.mapPos(sep.to + 1, 1));
  if (below.number !== edited.number + 1) return null;
  // The buffer's own break; the file's style (LF / CRLF) is restored on save.
  return { from: sep.to, insert: start.lineBreak };
}

/**
 * Typing at column 0 under a table or a list starts a paragraph (spec:
 * live-preview-editor / 块下第 0 列打字另起段落; founder decision 2026-11-28).
 * GFM makes a non-blank line right under a table row another row, and one right
 * under a list item's text a lazy continuation of that item — so text typed on an
 * EMPTY line directly under either, starting at column 0, would be swallowed by
 * the block above. User input (typing, paste, drop, IME commit) that turns such
 * a line into text also puts one line break before the typed text, in the same
 * transaction: the typed text is a paragraph of its own, the keystroke and the
 * break are one undo step. It shapes the input at the edit point only; no byte
 * the user did not touch changes (and N8, after the line, still keeps a block
 * below separate).
 *
 * Decided by parsing the result, not by guessing GFM's rules: the top-level
 * block holding the line above is parsed together with the edited line, and the
 * break is added only when that line lands inside a `Table` or a `ListItem` that
 * began above it. So `-` / `2. ` (a new item) and an indented line (written into
 * the item on purpose) are left alone, as is text under a paragraph, a quote or
 * a heading.
 *
 * Returns the break as a change in `tr`'s RESULT document, or null.
 */
export function paragraphBreak(tr: Transaction): { from: number; insert: string } | null {
  if (!tr.docChanged || !USER_INPUT.some((e) => tr.isUserEvent(e))) return null;
  const ranges: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
  tr.changes.iterChanges((fromA, toA, fromB, toB) => ranges.push({ fromA, toA, fromB, toB }));
  if (ranges.length !== 1) return null;
  const { fromA, toA, fromB, toB } = ranges[0];
  const start = tr.startState;
  const line = start.doc.lineAt(fromA);
  // An empty line, typed into from its start (column 0), the line above it not blank.
  if (line.length !== 0 || toA !== fromA || toB === fromB || line.number === 1) return null;
  const above = start.doc.line(line.number - 1);
  if (isBlank(above)) return null;
  // The top-level block the line above belongs to (complete through it).
  let top: SyntaxNode | null = treeUpTo(start, above.to).resolveInner(above.to, -1);
  while (top?.parent && top.parent.name !== "Document") top = top.parent;
  if (!top || top.name === "Document" || top.from > above.from) return null;
  // Parse that block with the edited line as it now reads.
  const doc = tr.newDoc;
  const edited = doc.lineAt(fromB);
  // Text at column 0: a line typed indented belongs to the item on purpose.
  if (edited.from !== fromB || isBlank(edited) || /^[ \t]/.test(edited.text)) return null;
  const base = top.from;
  const tree = dialectMarkdownParser.parse(doc.sliceString(base, edited.to));
  const at = fromB - base;
  for (let n: SyntaxNode | null = tree.resolveInner(at, 1); n; n = n.parent) {
    if ((n.name === "Table" || n.name === "ListItem") && n.from < at) return { from: fromB, insert: start.lineBreak };
  }
  return null;
}

/** The input filter (N8 + the paragraph break), installed once in the editor (`base.ts`). */
export const separatorKeepsBlocks: Extension = EditorState.transactionFilter.of((tr) => {
  const add = separatorBreak(tr);
  const before = paragraphBreak(tr);
  if (!add && !before) return tr;
  const specs: TransactionSpec[] = [];
  if (add) specs.push({ changes: add });
  // In the result document; N8's break sits after the edited line, so it does not move this one.
  if (before) specs.push({ changes: before, sequential: true });
  return [tr, ...specs];
});
