import { describe, expect, it } from "vitest";
import { gutterLineClass } from "@codemirror/view";
import { createEditorState } from ".";
import type { EditorMode } from "./host";

/**
 * Line numbers are source mode's alone (spec: live-preview-editor / 源码模式
 * 显示行号; change: editor-margin-and-mode-switch). `EditorView` can't be built
 * in node, but the state's facets can be read: the caret-line gutter marker
 * (`highlightActiveLineGutter`, installed only with the line numbers) is a
 * `gutterLineClass` provider, present in source mode and in no other.
 */
const hasGutter = (mode: EditorMode) => createEditorState({ doc: "# a\n\nb\n", mode }).facet(gutterLineClass).length > 0;

describe("source-mode line numbers", () => {
  it("source mode has them", () => {
    expect(hasGutter("source")).toBe(true);
  });

  it("live preview and reading mode have none", () => {
    expect(hasGutter("live")).toBe(false);
    expect(hasGutter("reading")).toBe(false);
  });
});
