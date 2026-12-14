/**
 * Pure resolution of a markdown image `src` to a loadable URL (spec:
 * reference-rendering / 本地资源经 asset-protocol 白名单渲染).
 *
 * Kept free of CodeMirror / Tauri so it can be unit-tested (dev note: editor
 * logic lives in pure helpers — EditorView can't be constructed in node).
 * The caller injects `toAssetUrl` (= `convertFileSrc` in the app) and the open
 * document's directory; this module owns the security boundary: a local path is
 * resolved against `docDir` and MUST stay within it, otherwise it returns
 * `null` so the live-preview layer degrades to source display.
 */

/** A src with a URL scheme (`http:`, `https:`, `data:`, `file:`, …). */
export function isRemoteSrc(src: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src);
}

/**
 * A Markdown destination as written, without its CommonMark pointy brackets:
 * `![x](<my pic.png>)` arrives with them (the grammar's URL node includes
 * them); the destination is inside. Trimmed. Links and images both read it.
 */
export function markdownDestination(raw: string): string {
  const trimmed = raw.trim();
  return /^<[^<>]*>$/.test(trimmed) ? trimmed.slice(1, -1).trim() : trimmed;
}

/** decodeURIComponent that never throws on a malformed sequence (`%`, `%zz`): those stay as written. */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Collapse `.`/`..` segments in a POSIX path (no FS access). */
export function normalizePosix(path: string): string {
  const isAbs = path.startsWith("/");
  const stack: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
      else if (!isAbs) stack.push("..");
      // Absolute path with an empty stack: `..` above root is a no-op.
    } else {
      stack.push(part);
    }
  }
  return (isAbs ? "/" : "") + stack.join("/");
}

/** True when `abs` is `dir` itself or nested under it. */
export function withinDir(abs: string, dir: string): boolean {
  const nd = normalizePosix(dir);
  return abs === nd || abs.startsWith(nd + "/");
}

/**
 * Resolve a markdown image `src` (pointy brackets removed, `markdownDestination`):
 * - remote / data / any `scheme:` URL → returned unchanged;
 * - a local path is `%`-decoded first (Markdown often writes a space as `%20`;
 *   a malformed sequence stays as written), like a link's (`linkResolve.ts`);
 * - local path (relative to `docDir`, or absolute) that stays within `docDir` →
 *   `toAssetUrl(absolutePath)`;
 * - no `docDir` (browser dev / unsaved), or a local path that escapes `docDir`
 *   (the asset-protocol whitelist boundary) → `null` (caller shows source).
 */
export function resolveImageSrc(
  rawSrc: string,
  docDir: string | null,
  toAssetUrl: (absPath: string) => string,
): string | null {
  const dest = markdownDestination(rawSrc);
  if (!dest) return null;
  if (isRemoteSrc(dest)) return dest;
  if (!docDir) return null;
  const src = safeDecode(dest);
  const abs = src.startsWith("/")
    ? normalizePosix(src)
    : normalizePosix(docDir + "/" + src);
  if (!withinDir(abs, docDir)) return null;
  return toAssetUrl(abs);
}
