import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { type EditorState, type Range, StateField, type Transaction } from "@codemirror/state";
import type { SyntaxNodeRef } from "@lezer/common";
import { progressiveTree } from "../syntax";
import { definedLabels, frontmatterOfState, reparsedIn } from "../docIndex";
import { livePreviewConfig } from "../previewConfig";
import { mathReadyEffect } from "../math";
import { imageEpoch } from "../imageRefresh";
import { coveredBySelection, withSelectedState } from "../selectionPaint";
import { activeEditField } from "../tableInlineEdit";
import { activePropField, setActiveProp, setPropsSource } from "./properties";
import { blockCaret, landingHiders, landingInside, type LandingShown } from "../caret";
import { isRevealed } from "./reveal";
import { BLOCKS, BLOCKS_BY_NODE, blockEntry } from "./registry";
import { asyncRenderDone, attemptRender, failedSourceMark } from "./render";
import { type Carried, PendingWidget, blockSizeKey, carriedAt, mapCarried, rememberSize, rememberedSize, reservedSize } from "./pending";
import type { BlockCandidate, BlockEntry, BlockRange } from "./types";

/**
 * The ONE place block-level replacements are made (spec: block-editing / 块级渲染
 * 只经注册表产生). CM6 requires block decorations to come from a StateField, not
 * a ViewPlugin, so every A / B entry is collected here and the reveal rule for A
 * (`isRevealed`, `./reveal.ts`) is applied once, not per block. Every entry's
 * `widget` runs through `attemptRender` (change: block-fallback, design D1): a widget that throws
 * leaves its source in place with the failure mark.
 *
 * The failure marks are a SECOND set (design D6): the replacements are also the
 * editor's atomic ranges, and a mark in that set would make the source under it
 * uneditable.
 *
 * A `pending` answer ("mine, not yet") becomes the one placeholder
 * (`./pending.ts`) through the same `push`, so it is selected, entered and read
 * back by `blockRanges()` like the rendered block (change:
 * render-placeholder-size, design D2). Its size comes from the one order
 * (`reservedSize`): the height last drawn for this source (recorded below, by
 * `recordDrawnSizes`), else — for an A block the caret revealed and edited —
 * the height it had before (`carried`, kept in this field), else the entry's
 * minimum.
 */
interface BlockDecorations {
  blocks: DecorationSet;
  failed: DecorationSet;
  /** Revealed / pending A blocks' last drawn heights, by start (design D3, carried). */
  carried: Carried[];
}

/** The nodes a block can sit inside (CommonMark's containers). */
const CONTAINERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);

/** What one build pass produced, before it becomes (part of) the field's sets. */
interface Built {
  deco: Range<Decoration>[];
  failed: Range<Decoration>[];
  carried: Carried[];
}

/**
 * Build the blocks of `state` — the scan entries (frontmatter) when `scan`,
 * and every syntax-node entry in `ranges` (the whole document by default).
 * The one builder for the full and the incremental rebuild (change:
 * editor-scale, design D4): a block is built the same way whichever asked.
 */
function buildBlocks(
  state: EditorState,
  prevCarried: readonly Carried[],
  ranges: readonly { from: number; to: number }[] | null,
  scan: boolean,
): Built {
  const config = state.facet(livePreviewConfig);
  const deco: Range<Decoration>[] = [];
  const failed: Range<Decoration>[] = [];
  const carried: Carried[] = [];
  const scheme = state.facet(EditorView.darkTheme) ? "dark" : "light";

  const push = (entry: BlockEntry, c: BlockCandidate, sizeKey?: string) => {
    if (entry.mode === "A" && isRevealed(state, c)) return;
    // The landing inside a block that does not paint it is marked on the whole
    // widget (spec: caret-rules / 落点看得见, outcome 3) — here, the one exit,
    // so a new entry gets it without asking. A block that paints finer (the
    // table) declares `paintsLanding` and the marking is its own — for the
    // landings it does paint; one it cannot (a Find match on a table's pipe or
    // delimiter row, which no cell draws) falls back to the whole widget.
    const landing =
      landingInside(state, c.from, c.to) &&
      !entry.paintsLanding?.(state, { id: entry.id, mode: entry.mode, from: c.from, to: c.to });
    deco.push(
      Decoration.replace({
        // Every block carries its selected state from here, the one exit, so no
        // entry can miss it (spec: block-editing / 块的选中态只经框架产生). The
        // field already rebuilds on `tr.selection`.
        widget: withSelectedState(c.widget, coveredBySelection(state, c.from, c.to), "block", landing),
        block: true,
        // Read back by blockRanges(): which block, and how it is edited.
        blockId: entry.id,
        blockMode: entry.mode,
        // A drawn A block's size-memory key (`recordDrawnSizes` reads it).
        sizeKey,
        // A scan entry's block is rebuilt with the scan, never by range.
        scanned: !entry.node,
      }).range(c.from, c.to),
    );
  };

  if (scan) {
    for (const entry of BLOCKS) {
      if (!entry.scan) continue;
      const c = entry.scan(state, config);
      if (c) push(entry, c);
    }
  }

  const enter = (node: SyntaxNodeRef): false | void => {
    const entry = BLOCKS_BY_NODE.get(node.name);
    // Blocks sit at the top level or in containers: nothing inside a
    // paragraph, a heading or a code block is one, so the walk does not go in.
    if (!entry || !entry.range || !entry.widget) return CONTAINERS.has(node.name) ? undefined : false;
    const range = entry.range(state, node);
    if (!range) return false;
    const key = entry.mode === "A" ? blockSizeKey(entry.id, scheme, state.sliceDoc(range.from, range.to)) : undefined;
    const prior = carriedAt(prevCarried, range.from);
    // A: check the reveal BEFORE building the widget — rendering (math) costs.
    if (entry.mode === "A" && isRevealed(state, range)) {
      // Carry the height it was drawn at while its source is being edited.
      const height = prior?.height ?? rememberedSize(key!)?.height;
      if (height) carried.push({ from: range.from, height });
      return false;
    }
    const widget = entry.widget;
    const out = attemptRender(() => widget(state, node, range));
    if (out.kind === "rendered") push(entry, { ...range, widget: out.value }, key);
    else if (out.kind === "pending") {
      if (prior) carried.push({ from: range.from, height: prior.height });
      const reserved = reservedSize({ key, carried: prior, minHeight: entry.pendingMinHeight });
      push(entry, { ...range, widget: new PendingWidget("block", reserved, out.content) });
    } else if (out.kind === "failed") failed.push(failedSourceMark(range.from, range.to, out.reason));
    return false;
  };
  const tree = progressiveTree(state);
  if (!ranges) tree.iterate({ enter });
  else {
    for (const r of ranges) {
      // Only blocks that START in the range: one that starts before it is
      // outside the rebuild (the range is widened to whole top-level blocks).
      tree.iterate({ from: r.from, to: r.to, enter: (node) => (node.from < r.from ? undefined : node.from >= r.to ? false : enter(node)) });
    }
  }
  return { deco, failed, carried };
}

function buildBlockDecorations(state: EditorState, prevCarried: readonly Carried[] = []): BlockDecorations {
  const b = buildBlocks(state, prevCarried, null, true);
  return { blocks: Decoration.set(b.deco, true), failed: Decoration.set(b.failed, true), carried: b.carried };
}

/** Sorted, merged copies of `ranges`. */
function merged(ranges: { from: number; to: number }[]): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const r of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else out.push({ ...r });
  }
  return out;
}

/**
 * The incremental rebuild (change: editor-scale, design D4): the sets are
 * mapped through the change, and only the blocks in `dirty` are rebuilt —
 * what the parse changed (`reparsedIn`, the document index) and what the old
 * and new selection touch (reveal, selected state and landing all read the
 * selection). Each dirty range is first widened to the whole top-level blocks
 * at its ends and to every block decoration it overlaps, so a block is either
 * wholly rebuilt or wholly kept.
 */
function rebuildIn(value: BlockDecorations, tr: Transaction, dirty: { from: number; to: number }[], scan: boolean): BlockDecorations {
  const state = tr.state;
  let blocks = tr.docChanged ? value.blocks.map(tr.changes) : value.blocks;
  let failed = tr.docChanged ? value.failed.map(tr.changes) : value.failed;
  const prevCarried = tr.docChanged ? mapCarried(value.carried, tr.changes) : value.carried;
  const top = progressiveTree(state).topNode;
  const len = state.doc.length;
  const wide = merged(
    dirty.map(({ from, to }) => {
      from = Math.max(0, Math.min(from, len));
      to = Math.max(from, Math.min(to, len));
      // Widen to the top-level blocks that TOUCH the range: a caret at a
      // block's very end or start reveals it too (`isRevealed`).
      const a = top.childAfter(Math.max(0, from - 1));
      if (a && a.from < from) from = a.from;
      const b = top.childAfter(to);
      if (b && b.from <= to) to = Math.max(to, b.to);
      else {
        const c = top.childAfter(Math.max(0, to - 1));
        if (c && c.from < to) to = Math.max(to, c.to);
      }
      for (const set of [blocks, failed]) {
        set.between(from, to, (f, t, d) => {
          if ((d.spec as { scanned?: boolean }).scanned) return;
          from = Math.min(from, f);
          to = Math.max(to, t);
        });
      }
      return { from, to };
    }),
  );
  const inWide = (f: number, t: number) => wide.some((r) => f < r.to && t > r.from);
  const keep = (f: number, t: number, d: Decoration) => {
    if ((d.spec as { scanned?: boolean }).scanned) return !scan;
    return !inWide(f, t);
  };
  const built = buildBlocks(state, prevCarried, wide, scan);
  const lo = wide.length ? wide[0].from : 0;
  const hi = wide.length ? wide[wide.length - 1].to : 0;
  const filterFrom = scan ? 0 : lo;
  const filterTo = Math.max(hi, scan ? Math.min(len, 1) : hi);
  blocks = blocks.update({ filter: keep, filterFrom, filterTo, add: built.deco, sort: true });
  failed = failed.update({ filter: (f, t) => !inWide(f, t), filterFrom: lo, filterTo: hi, add: built.failed, sort: true });
  const carried = [...prevCarried.filter((c) => !wide.some((r) => r.from <= c.from && c.from < r.to)), ...built.carried];
  return { blocks, failed, carried };
}

/**
 * Record each drawn A block's measured height under its size key (design D3,
 * "remembered"), from CodeMirror's own height map — read in a measure cycle, so
 * only real measurements, never estimates. Blocks in the viewport only: those
 * are the drawn, measured ones. One recorder for every entry, so a new async
 * block gets its remembered size for free.
 */
const recordDrawnSizes = ViewPlugin.fromClass(
  class {
    private readonly measure = {
      key: this,
      read: (view: EditorView) => {
        const { from, to } = view.viewport;
        view.state.field(blockDecorationField).blocks.between(from, to, (f, _t, deco) => {
          const key = (deco.spec as { sizeKey?: string }).sizeKey;
          if (key) rememberSize(key, { height: view.lineBlockAt(f).height });
        });
      },
    };
    constructor(view: EditorView) {
      view.requestMeasure(this.measure);
    }
    update(u: ViewUpdate) {
      if (u.heightChanged || u.viewportChanged || u.geometryChanged) u.view.requestMeasure(this.measure);
    }
  },
);

export const blockDecorationField = StateField.define<BlockDecorations>({
  create: (state) => buildBlockDecorations(state),
  update(value, tr) {
    const configChanged =
      tr.startState.facet(livePreviewConfig) !== tr.state.facet(livePreviewConfig);
    // Converter finished loading — rebuild so BlockMath swaps source→formula.
    const mathReady = tr.effects.some((e) => e.is(mathReadyEffect));
    // An async renderer (mermaid) finished one; or the editor switched light /
    // dark, which blocks drawn per scheme (mermaid) follow.
    const asyncDone = tr.effects.some((e) => e.is(asyncRenderDone));
    const schemeChanged = tr.startState.facet(EditorView.darkTheme) !== tr.state.facet(EditorView.darkTheme);
    // The host asked for images to be resolved again (`refreshImages`).
    const imagesRefreshed = imageEpoch(tr.startState) !== imageEpoch(tr.state);
    // An entry's own inputs (the table paints Find matches).
    const entryInputs = BLOCKS.some((b) => b.redrawOn?.(tr));
    // A table cell renders links by the document's reference definitions.
    const labelsChanged = definedLabels(tr.startState) !== definedLabels(tr.state);
    // Whole-document inputs: everything is rebuilt (none of these is a keystroke).
    if (configChanged || mathReady || asyncDone || schemeChanged || imagesRefreshed || entryInputs || labelsChanged) {
      return buildBlockDecorations(tr.state, tr.docChanged ? mapCarried(value.carried, tr.changes) : value.carried);
    }
    // Otherwise only what changed (change: editor-scale, design D4).
    const dirty: { from: number; to: number }[] = [];
    // What the parse changed: an edit's blocks, or what the background parse added.
    const reparsed = reparsedIn(tr.state);
    if (reparsed) dirty.push(reparsed);
    // What the selection touched, before and after (reveal, selected state, landing).
    if (tr.selection || tr.docChanged) {
      for (const r of tr.startState.selection.ranges) {
        dirty.push({ from: tr.changes.mapPos(r.from, -1), to: tr.changes.mapPos(r.to, 1) });
      }
      for (const r of tr.state.selection.ranges) dirty.push({ from: r.from, to: r.to });
    }
    // Entering / switching / leaving an in-place cell edit reshapes the table(s) involved.
    const editWas = tr.startState.field(activeEditField, false);
    const editIs = tr.state.field(activeEditField, false);
    if (editWas !== editIs) {
      if (editWas) {
        const at = tr.changes.mapPos(editWas.tableFrom);
        dirty.push({ from: at, to: at });
      }
      if (editIs) dirty.push({ from: editIs.tableFrom, to: editIs.tableFrom });
    }
    // The scan entries (frontmatter): rebuilt when their own inputs or the
    // frontmatter changed, or anything dirty reaches into it.
    const fm = frontmatterOfState(tr.state);
    const scan =
      tr.effects.some((e) => e.is(setActiveProp) || e.is(setPropsSource)) ||
      tr.startState.field(activePropField, false) !== tr.state.field(activePropField, false) ||
      (frontmatterOfState(tr.startState)?.to ?? -1) !== (fm?.to ?? -1) ||
      dirty.some((d) => d.from <= (fm ? fm.to + 1 : 0));
    if (!dirty.length && !scan) {
      if (!tr.docChanged) return value;
      return { blocks: value.blocks.map(tr.changes), failed: value.failed.map(tr.changes), carried: mapCarried(value.carried, tr.changes) };
    }
    return rebuildIn(value, tr, dirty, scan);
  },
  provide: (field) => [
    // Each entry's own companions (an async renderer's driver).
    BLOCKS.flatMap((b) => (b.extension ? [b.extension] : [])),
    recordDrawnSizes,
    EditorView.decorations.from(field, (v) => v.blocks),
    EditorView.decorations.from(field, (v) => v.failed),
    EditorView.atomicRanges.of((view) => view.state.field(field).blocks),
    // What the caret rules need to know about blocks (spec: caret-rules R2a /
    // R2b / R3), answered from this registry.
    blockCaret.of({
      revealRange: (state, node) => {
        const entry = BLOCKS_BY_NODE.get(node.name);
        return entry?.mode === "A" && entry.range ? entry.range(state, node) : null;
      },
      editable: (state) => blockRanges(state).filter((b) => b.mode === "B"),
      enterAt: (view, block, pos, head) => blockEntry(block.id)?.enterAt?.(view, block, pos, head),
      partAt: (state, block, pos) => blockEntry(block.id)?.partAt?.(state, block, pos) ?? null,
      leave: (state) => BLOCKS.flatMap((b) => b.leave?.(state) ?? []),
    }),
    landingHiders.of(blockLanding),
  ],
});

/**
 * The block field's answer to "how is the landing shown" (spec: caret-rules /
 * 落点看得见; `landingShownBy`), read off the blocks it built: for a rendered
 * block the landing is inside, `painted` when its entry paints it, else
 * `marked` when the built widget carries the landing mark, else `hidden`.
 */
function blockLanding(state: EditorState): LandingShown | null {
  const set = state.field(blockDecorationField, false);
  if (!set) return null;
  let out: LandingShown | null = null;
  set.blocks.between(0, state.doc.length, (from, to, deco) => {
    if (!landingInside(state, from, to)) return;
    const spec = deco.spec as { blockId?: string; blockMode?: BlockRange["mode"]; widget?: { landing?: boolean } };
    const entry = spec.blockId ? blockEntry(spec.blockId) : undefined;
    const block = { id: spec.blockId ?? "", mode: spec.blockMode ?? "B", from, to };
    const shown: LandingShown = entry?.paintsLanding?.(state, block)
      ? "painted"
      : spec.widget?.landing ? "marked" : "hidden";
    if (out !== "hidden") out = shown;
  });
  return out;
}

/** The A / B blocks currently rendered, in document order. */
export function blockRanges(state: EditorState): BlockRange[] {
  const out: BlockRange[] = [];
  const set = state.field(blockDecorationField, false);
  if (!set) return out;
  set.blocks.between(0, state.doc.length, (from, to, deco) => {
    const spec = deco.spec as { blockId?: string; blockMode?: BlockRange["mode"] };
    if (spec.blockId && spec.blockMode) out.push({ id: spec.blockId, mode: spec.blockMode, from, to });
  });
  return out;
}
