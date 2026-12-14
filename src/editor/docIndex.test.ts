import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { createEditorState } from ".";
import { headingIndex, frontmatterRange } from "./headingIndex";
import { definedLabels, frontmatterOfState, hasMath, headingsOfState, mermaidStarts, reparsedIn } from "./docIndex";
import { referenceLabels } from "./linkRefs";
import { boundedTree, progressiveTree, withCompleteTree } from "./syntax";

/**
 * The document index (change: editor-scale) is kept over what each edit
 * touched; these hold it equal to the from-scratch answers — the heading
 * model's own `headingIndex` on the whole text, and a walk of the whole tree —
 * after every one of a few thousand random edits.
 */

const PIECES = [
  "# Title\n",
  "## Section\n",
  "### Deep\n",
  "#nospace\n",
  "   # three spaces\n",
  "text\n",
  "\n",
  "```\n",
  "```js\n",
  "~~~\n",
  "````\n",
  "```mermaid\ngraph TD\nA-->B\n```\n",
  "---\n",
  "title: x\n",
  "- item\n",
  "> quote\n",
  "[r]: https://e.com\n",
  "see [r] here\n",
  "$x$ math\n",
  "$$\ny\n$$\n",
  "| a | b |\n| - | - |\n| 1 | 2 |\n",
];

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** The whole-tree answers the index replaces. */
function scratch(state: EditorState) {
  const tree = boundedTree(state, state.doc.length, 10_000).tree;
  const read = (a: number, b: number) => state.sliceDoc(a, b);
  const labels = [...(referenceLabels(tree, read) as Map<string, unknown>).keys()].sort();
  let math = false;
  const mermaid: number[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name === "InlineMath" || n.name === "BlockMath") math = true;
      if (n.name === "FencedCode" && n.node.parent?.name === "Document") {
        const info = n.node.getChild("CodeInfo");
        if (info && state.sliceDoc(info.from, info.to).trim().split(/\s+/)[0] === "mermaid") mermaid.push(n.from);
      }
    },
  });
  return { labels, math, mermaid };
}

describe("document index — equal to the from-scratch answers after every edit", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`random edits, seed ${seed}`, () => {
      const r = rng(seed);
      const pick = () => PIECES[Math.floor(r() * PIECES.length)];
      let state = withCompleteTree(createEditorState({ doc: Array.from({ length: 30 }, pick).join("") }));
      for (let step = 0; step < 400; step++) {
        const len = state.doc.length;
        const from = Math.floor(r() * (len + 1));
        const to = r() < 0.5 ? from : Math.min(len, from + Math.floor(r() * 40));
        const insert = r() < 0.7 ? pick() : r() < 0.5 ? "#" : r() < 0.5 ? "`" : "\n";
        state = withCompleteTree(state.update({ changes: { from, to, insert } }).state);
        const text = state.doc.toString();
        expect(headingsOfState(state)).toEqual(headingIndex(text));
        expect(frontmatterOfState(state)).toEqual(frontmatterRange(text));
        const s = scratch(state);
        expect([...definedLabels(state)].sort()).toEqual(s.labels);
        expect(hasMath(state)).toBe(s.math);
        expect(mermaidStarts(state)).toEqual(s.mermaid);
      }
    });
  }

  it("frontmatter that opens, closes and goes away re-reads every heading after it", () => {
    let state = createEditorState({ doc: "---\ntitle: x\n# not a heading\n" });
    expect(headingsOfState(state).map((h) => h.text)).toEqual(["not a heading"]);
    state = state.update({ changes: { from: state.doc.length, insert: "---\n# after\n" } }).state;
    expect(headingsOfState(state)).toEqual(headingIndex(state.doc.toString()));
    expect(headingsOfState(state).map((h) => h.text)).toEqual(["after"]);
    state = state.update({ changes: { from: 0, to: 1 } }).state;
    expect(headingsOfState(state)).toEqual(headingIndex(state.doc.toString()));
  });

  it("an opened fence hides every heading below it; closing it brings them back", () => {
    const doc = "# a\n\n" + Array.from({ length: 200 }, (_, i) => `## h${i}\n\ntext\n`).join("");
    let state = createEditorState({ doc });
    state = state.update({ changes: { from: 4, insert: "```\n" } }).state;
    expect(headingsOfState(state).map((h) => h.text)).toEqual(["a"]);
    state = state.update({ changes: { from: state.doc.length, insert: "```\n# z\n" } }).state;
    expect(headingsOfState(state)).toEqual(headingIndex(state.doc.toString()));
  });
});

describe("reparsedRange — the region an edit changed", () => {
  it("is the edited block (and its neighbour), not the document", () => {
    const doc = Array.from({ length: 500 }, (_, i) => `para ${i}\n\n`).join("");
    const state = withCompleteTree(createEditorState({ doc }));
    const at = doc.indexOf("para 250");
    const next = withCompleteTree(state.update({ changes: { from: at, insert: "x" } }).state);
    const region = reparsedIn(next)!;
    expect(region.to - region.from).toBeLessThan(40);
    expect(region.from).toBeLessThanOrEqual(at);
    expect(region.to).toBeGreaterThan(at);
  });

  it("an opened fence runs to the end", () => {
    const doc = Array.from({ length: 50 }, (_, i) => `para ${i}\n\n`).join("");
    const state = withCompleteTree(createEditorState({ doc }));
    const next = withCompleteTree(state.update({ changes: { from: 0, insert: "```\n" } }).state);
    expect(reparsedIn(next)).toEqual({ from: 0, to: next.doc.length });
  });

  it("the background parse growing reads only what it added", () => {
    const doc = "para\n\n".repeat(20_000);
    const state = createEditorState({ doc });
    const before = progressiveTree(state).length;
    const grown = withCompleteTree(state);
    const region = reparsedIn(grown)!;
    expect(region.from).toBeGreaterThan(before - 100);
    expect(region.to).toBe(doc.length);
  });
});
