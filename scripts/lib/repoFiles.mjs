// Repo files and repo paths for the source-scanning gates — the ONE place they
// are made.
//
// RULE: every repo path a gate compares (an allowlist entry, an owner, a
// `file:line` message, an expected fixture name) is POSIX-form (`lib/disk.ts`,
// never `lib\disk.ts`), and it is produced only here: list the files with
// `listFiles` / `listDirs`, name them with `repoPath`. A gate that walks the
// tree with its own `readdirSync` and names files with `path.relative` /
// `join` / `slice(ROOT.length + 1)` gets the host separator, which is `\` on
// Windows — so its allowlists stop matching there and nowhere else (the
// v0.15.0 Windows release lane: 12 red tests, macOS/Linux green).
// `repoFiles.gate.test.ts` next to this file holds the tests and the gate
// scripts to that.
//
// Order is deterministic and the same on every OS: sorted by the POSIX form of
// the path below `dir`.
//
// Two listers, by what a gate checks:
// - `listFiles` walks the file system: for gates over BUILD OUTPUT (`dist/`,
//   a built `site/docs/`, a tarball), which is gitignored by design.
// - `listSourceFiles` asks git (tracked + new untracked, minus .gitignore): for
//   gates over the repo's SOURCES. A file-system walk there also reads whatever
//   stale local build output sits in an ignored folder, so the gate fails on
//   one checkout and passes on another (check-mcp-names: 14 hits, all in an
//   old local `site/docs/` build).

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** `pattern` as a predicate over an entry's base name; no pattern → `fallback`. */
function matcher(pattern, fallback) {
  if (!pattern) return () => fallback;
  if (pattern instanceof RegExp) return (name) => pattern.test(name);
  return pattern;
}

/** Is `abs` a directory? Follows symlinks, like `statSync`. */
function isDir(dir, entry) {
  if (entry.isSymbolicLink()) return statSync(path.join(dir, entry.name)).isDirectory();
  return entry.isDirectory();
}

/** `abs` relative to `from`, always with `/` separators. `p` is the path flavour (tests pass `path.win32`). */
export function repoPath(from, abs, p = path) {
  return p.relative(from, abs).split(p.sep).join("/");
}

const byRepoPath = (from) => (a, b) => {
  const x = repoPath(from, a);
  const y = repoPath(from, b);
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * Every file under `dir` (absolute paths, sorted). `include` / `exclude` test
 * an entry's base name: `include` picks files; `exclude` drops files and prunes
 * whole directories. `recursive: false` lists `dir` itself only.
 */
export function listFiles(dir, { include, exclude, recursive = true } = {}) {
  const want = matcher(include, true);
  const skip = matcher(exclude, false);
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (skip(e.name)) continue;
      const abs = path.join(d, e.name);
      if (isDir(d, e)) {
        if (recursive) walk(abs);
      } else if (want(e.name)) out.push(abs);
    }
  };
  walk(dir);
  return out.sort(byRepoPath(dir));
}

/** The directories directly inside `dir` (absolute paths, sorted). */
export function listDirs(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => isDir(dir, e))
    .map((e) => path.join(dir, e.name))
    .sort(byRepoPath(dir));
}

/**
 * The repo's source files under `dir` (or `dir` itself when it is a file):
 * tracked files plus new untracked ones, never what `.gitignore` leaves out,
 * nor a tracked file deleted from the working tree. Same contract as
 * `listFiles`: absolute paths, sorted by repo path; `include` tests a file's
 * base name, `exclude` drops files and prunes directories by base name,
 * `recursive: false` keeps `dir`'s own files only. Needs `dir` inside a git
 * work tree.
 */
export function listSourceFiles(dir, { include, exclude, recursive = true } = {}) {
  if (!existsSync(dir)) return [];
  const isFile = statSync(dir).isFile();
  const cwd = isFile ? path.dirname(dir) : dir;
  const want = matcher(include, true);
  const skip = matcher(exclude, false);
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", isFile ? path.basename(dir) : "."], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = [];
  for (const rel of new Set(listed.split("\0").filter(Boolean))) {
    const parts = rel.split("/");
    if (!recursive && parts.length > 1) continue;
    if (parts.some(skip) || !want(parts[parts.length - 1])) continue;
    const abs = path.join(cwd, ...parts);
    if (existsSync(abs)) out.push(abs);
  }
  return out.sort(byRepoPath(cwd));
}
