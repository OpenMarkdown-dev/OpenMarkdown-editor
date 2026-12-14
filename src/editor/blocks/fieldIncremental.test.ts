import { describe, expect, it } from "vitest";
import { EditorSelection, type EditorState } from "@codemirror/state";
import type { Decoration, DecorationSet } from "@codemirror/view";
import { createEditorState } from "..";
import { blockDecorationField } from "./field";
import { withCompleteTree } from "../syntax";
import { activeEditField, setActiveEdit } from "../tableInlineEdit";

/**
 * The block field rebuilds only what changed (change: editor-scale, design
 * D4). These hold its incremental answer equal to a from-scratch build of the
 * same state after every one of many random edits and selection moves: the
 * same blocks at the same places, each widget equal (`eq`) to the fresh one.
 */

type Field = { blocks: DecorationSet; failed: DecorationSet };
const fresh = (state: EditorState): Field =>
  (blockDecorationField as unknown as { createF: (s: EditorState) => Field }).createF(state);

function rows(set: DecorationSet) {
  const out: { from: number; to: number; deco: Decoration }[] = [];
  set.between(0, 1e9, (from, to, deco) => {
    out.push({ from, to, deco });
  });
  return out;
}

function expectSame(state: EditorState, where: string) {
  const live = state.field(blockDecorationField);
  const ref = fresh(state);
  const a = rows(live.blocks);
  const b = rows(ref.blocks);
  const shape = (r: typeof a) => r.map((x) => `${x.from}-${x.to}:${(x.deco.spec as { blockId?: string }).blockId}`);
  expect(shape(a), where).toEqual(shape(b));
  a.forEach((x, i) => {
    const w1 = x.deco.spec.widget;
    const w2 = b[i].deco.spec.widget;
    expect(w1.constructor === w2.constructor && w1.eq(w2), `${where}: widget at ${x.from}`).toBe(true);
  });
  expect(rows(live.failed).map((x) => `${x.from}-${x.to}`), where).toEqual(rows(ref.failed).map((x) => `${x.from}-${x.to}`));
}

const PIECES = [
  "para text\n\n",
  "| a | b |\n| - | - |\n| 1 | 2 |\n\n",
  "| x |\n| :-: |\n| **y** |\n\n",
  "$$\nx^2\n$$\n\n",
  "- item\n  | t |\n  | - |\n  | c |\n\n",
  "> quote\n> | q |\n> | - |\n> | r |\n\n",
  "```js\ncode\n```\n\n",
  "```\n",
  "# Heading\n\n",
  "[r]: https://e.com\n\n",
  "| broken\n\n",
];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("block field — incremental equals from scratch", () => {
  for (const seed of [11, 12, 13, 14, 15, 16, 17, 18]) {
    it(`random edits and caret moves, seed ${seed}`, () => {
      const r = rng(seed);
      const pick = () => PIECES[Math.floor(r() * PIECES.length)];
      const lead = seed % 2 ? "---\ntitle: x\n---\n\n" : "";
      let state = withCompleteTree(createEditorState({ doc: lead + Array.from({ length: 25 }, pick).join("") }));
      for (let step = 0; step < 250; step++) {
        const len = state.doc.length;
        const roll = r();
        if (roll < 0.55) {
          const from = Math.floor(r() * (len + 1));
          const to = r() < 0.6 ? from : Math.min(len, from + Math.floor(r() * 30));
          const insert = r() < 0.5 ? pick() : r() < 0.5 ? "|" : r() < 0.5 ? "\n" : "x";
          state = state.update({ changes: { from, to, insert }, selection: EditorSelection.cursor(from + insert.length) }).state;
        } else if (roll < 0.85) {
          const a = Math.floor(r() * (len + 1));
          const b = r() < 0.7 ? a : Math.floor(r() * (len + 1));
          state = state.update({ selection: EditorSelection.single(a, b) }).state;
        } else if (roll < 0.93) {
          // Enter a table cell, if there is a table.
          const at = state.doc.toString().indexOf("| a |");
          state = state.update({ effects: setActiveEdit.of(at >= 0 ? { tableFrom: at, row: 1, col: 0 } : null) }).state;
        } else {
          state = state.update({ effects: setActiveEdit.of(null) }).state;
        }
        state = withCompleteTree(state);
        expectSame(state, `seed ${seed} step ${step}`);
      }
    });
  }

  it("the edit session's table is the one redrawn", () => {
    const doc = "| a | b |\n| - | - |\n| 1 | 2 |\n\ntext\n\n| a | b |\n| - | - |\n| 1 | 2 |\n";
    let state = withCompleteTree(createEditorState({ doc }));
    const second = doc.lastIndexOf("| a |");
    state = state.update({ effects: setActiveEdit.of({ tableFrom: second, row: 1, col: 1 }) }).state;
    expect(state.field(activeEditField)?.tableFrom).toBe(second);
    expectSame(state, "entered");
    state = state.update({ changes: { from: 0, insert: "new line\n\n" } }).state;
    expectSame(state, "typed above");
  });

  it("is not a no-op: a keystroke far from every block keeps the blocks' decorations", () => {
    const doc = "| a |\n| - |\n| 1 |\n\n" + "para\n\n".repeat(200) + "| z |\n| - |\n| 9 |\n";
    const state = withCompleteTree(createEditorState({ doc }));
    const mid = doc.indexOf("para") + 600;
    const next = state.update({ changes: { from: mid, insert: "x" }, selection: EditorSelection.cursor(mid + 1) }).state;
    const before = rows(state.field(blockDecorationField).blocks);
    const after = rows(next.field(blockDecorationField).blocks);
    // The same decoration objects, mapped — not rebuilt.
    expect(after.map((x) => x.deco)).toEqual(before.map((x) => x.deco));
    expect(after[1].from).toBe(before[1].from + 1);
  });
});

