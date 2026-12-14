/**
 * Icon sizing (spec: app-chrome / 图标与字号只有语义档) — the NUMBERS, as a pure
 * leaf (change: editor-style-tokens, design D5). `Icon.tsx` re-exports them
 * beside the component; the editor core reads them here, so it reaches the one
 * copy without dragging React and the icon set into its import closure.
 *
 * Four tiers, and the pixel values exist ONLY here — same discipline as the
 * colour tokens, for the same reason: a second copy drifts. Call sites choose a
 * tier by name and never pass a number.
 *
 *   chrome  — window-level controls: the header, settings rows
 *   control — controls inside a panel or sidebar, and row actions
 *   inline  — marks that ride along with text: chips, badges, row glyphs
 *   empty   — the panel empty state's main icon, and NOTHING else (change
 *             chrome-followups, design D3): 24 is lucide's own grid, where
 *             ICON_STROKE is the drawn stroke. A tier with no admission rule
 *             becomes "one size up"; `check-app-surface`
 *             (empty-tier-outside-empty-state) holds it to PanelEmpty.
 *
 * ONE STROKE WIDTH for every glyph, in the icon set's 24-unit viewBox, also
 * only here. lucide's default 2 reads heavy at 12–16px; 1.5 matches the
 * hairline chrome around it. The editor's raw-DOM glyphs (no React there)
 * interpolate the same constant into their SVG strings rather than writing
 * their own.
 */
export const ICON_SIZE = { chrome: 16, control: 14, inline: 12, empty: 24 } as const;
export type IconTier = keyof typeof ICON_SIZE;
export const ICON_STROKE = 1.5;

/**
 * STROKE COMPENSATION UNDER THE WINDOW ZOOM (change whole-window-zoom; founder
 * hand test 2026-12-07). The page zoom scales a glyph's stroke linearly, while
 * SF Pro's optical sizing thins text at larger sizes — at 150–200% the icons
 * read clearly heavier than the text beside them. So the DRAWN stroke is
 * `ICON_STROKE / √zoom`: one rule, here. src/lib/zoom.ts (the one zoom source)
 * writes it to `ICON_STROKE_VAR` on <html> whenever the level changes; every
 * glyph reads it through `ICON_STROKE_CSS` (the app's <Icon> as a style, the
 * editor's glyphs through their class), falling back to ICON_STROKE where no
 * host sets it. No call site computes a stroke; gate `icon-stroke-var`.
 */
export const ICON_STROKE_VAR = "--om-icon-stroke";

/** The stroke to draw at window zoom `zoom`. Pure. */
export function iconStroke(zoom: number): number {
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return Math.round((ICON_STROKE / Math.sqrt(z)) * 1000) / 1000;
}

/** The CSS value every glyph's stroke reads: the compensated width, or the plain one. */
export const ICON_STROKE_CSS = `var(${ICON_STROKE_VAR}, ${ICON_STROKE})`;
