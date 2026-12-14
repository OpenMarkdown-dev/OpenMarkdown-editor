/**
 * Does the input method own this key? (change intercom-send; spec:
 * coedit-sidebar / 回车让位输入法.) The ONE answer for every place in the app
 * that acts on a key a CJK input method also uses — above all Enter, which an
 * IME uses to confirm a candidate. `ime.gate.test.ts` fails on a product file
 * that acts on Enter without asking this.
 *
 * Three facts, any one of which means "the IME's, not ours":
 *
 * 1. `isComposing` — a composition session is open (the standard flag).
 * 2. `keyCode === 229` — the key went to the IME. This is the case that bit
 *    the intercom (OpenMarkdown-releases#5): in macOS WKWebView (WebKit),
 *    confirming a candidate with Enter fires `compositionend` FIRST, and the
 *    Enter's `keydown` that follows carries `isComposing: false` but
 *    `keyCode: 229`. A check on `isComposing` alone sends the half-typed line.
 *    (WebKit's ordering: https://bugs.webkit.org/show_bug.cgi?id=165004; the
 *    same pair of checks is what cmdk and our own block-part editor used.)
 * 3. The first key event within `AFTER_END_MS` of a `compositionend` —
 *    WebKit sometimes delivers that Enter with its real keyCode (13), still
 *    after `compositionend`. CodeMirror guards its own editor the same way
 *    (`InputState.ignoreDuringComposition`: Safari, the first key within
 *    100 ms of `compositionend`, once). We take it once, and only that one.
 *    The window is measured with the events' own `timeStamp`s — no clock is
 *    read here.
 *
 * Plain data in (and `noteCompositionEnd` for the end), so tests need no DOM: React's synthetic event is unwrapped to
 * its `nativeEvent` (where `isComposing` lives).
 */

/** The first key within this long after `compositionend` is the IME's (CodeMirror's figure; inlined below). */
export const AFTER_END_MS = 100;

/** The subset of a keydown this decision reads. */
export interface ImeKeyFacts {
  isComposing?: boolean;
  keyCode?: number;
  /** `Event.timeStamp` — same clock as the `compositionend` it is compared with. */
  timeStamp?: number;
}

/**
 * `timeStamp` of the last `compositionend` not yet answered for (NaN =
 * none: any difference with it is NaN, never inside the window). Written tersely on purpose: this module ships inside the editor
 * package, whose entry has a size budget (`check-editor-package.mjs`).
 * The listener is on the document, capture phase: every text field in the
 * app reports here before its own handlers run.
 */
let end = NaN;
globalThis.document?.addEventListener("compositionend", (e) => (end = e.timeStamp), true);

/** Record a `compositionend` by hand (tests: node has no document). */
export const noteCompositionEnd = (t: number) => void (end = t);

/**
 * Is this key the input method's? Call it first in every handler that acts on
 * Enter (and on any other key an IME uses), and do nothing when it says yes.
 * Any key that asks answers the pending `compositionend` — so it counts once.
 */
export function imeOwnsKey(e: ImeKeyFacts | { nativeEvent: ImeKeyFacts }): boolean {
  const f = "nativeEvent" in e ? e.nativeEvent : e;
  const d = (f.timeStamp as number) - end;
  end = NaN;
  return f.keyCode === 229 || !!f.isComposing || (d >= 0 && d < 100);
}
