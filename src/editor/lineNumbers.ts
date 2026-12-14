import { EditorView, gutters, highlightActiveLineGutter, lineNumbers } from "@codemirror/view";

/**
 * Source mode's line numbers (spec: live-preview-editor / 源码模式显示行号;
 * change: editor-margin-and-mode-switch, design D3).
 *
 * CodeMirror's own gutter, installed ONLY by source mode's branch of the mode
 * compartment (`modeExtensions` in base.ts) — so switching modes turns it on
 * and off by reconfiguring that compartment, never by rebuilding the document.
 * A wrapped line is numbered on its first visual line only (the gutter's own
 * behaviour); the caret's line is drawn in `--ome-fg`, the rest in
 * `--ome-muted-fg`.
 *
 * WHERE IT SITS. The text column is centred by `margin: 0 auto` on
 * `.cm-content` (theme.ts `editorLayoutTheme`). CodeMirror puts its gutter in
 * the scroller's flex row BEFORE the content, which would push the column
 * right by half the gutter's width — the text would move when the mode
 * changes. So the gutter box is given NO width: it takes the left auto margin
 * and the content gives up its own, which leaves the content exactly where
 * `margin: 0 auto` put it; the numbers overflow leftward out of that
 * zero-width box (`justify-content: flex-end`), into the margin right next to
 * the text. On a narrow pane they land in the scroller's side padding
 * (`--ome-padding-x`). `fixed: false`: a sticky gutter would pin itself to the
 * scroller's left edge, far from the text.
 *
 * Every selector is a CHILD chain from the root, like the layout theme, so an
 * editor nested in a block widget never inherits it.
 */
const lineNumberTheme = EditorView.theme({
  "& > .cm-scroller > .cm-gutters": {
    width: "0",
    marginLeft: "auto",
    justifyContent: "flex-end",
    // Hand CodeMirror's default gutter skin back: no grey band, no rule.
    backgroundColor: "transparent",
    border: "none",
    color: "var(--ome-muted-fg)",
  },
  "& > .cm-scroller > .cm-gutters ~ .cm-content": { marginLeft: "0" },
  "& > .cm-scroller > .cm-gutters .cm-lineNumbers .cm-gutterElement": {
    // The gap between a number and its line is the only padding.
    padding: "0 0.9em 0 0",
    fontVariantNumeric: "tabular-nums",
  },
  // The caret's line: darker ink, no band (it is where the caret is, not a state).
  "& > .cm-scroller > .cm-gutters .cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--ome-fg)",
  },
});

/** The extensions source mode adds: the gutter, its caret-line class, its look. */
export const sourceLineNumbers = [gutters({ fixed: false }), lineNumbers(), highlightActiveLineGutter(), lineNumberTheme];
