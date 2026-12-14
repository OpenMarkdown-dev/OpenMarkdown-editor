import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transformWithEsbuild } from "vite";
// @ts-expect-error — plain .mjs build script, no declarations
import { SIZE_BUDGET, buildEditorPackage, commentsIn, internalComments, measureSizes, stripComments } from "./build.mjs";

// Gate (spec: editor-package / 体积预算, 发布的代码与类型声明不含内部注释).
// The package is built into a temp dir on every `npm test`, so a change that
// pushes an entry or the browser build over its budget, or ships a working
// note, fails at merge time, not at the next publish. `npm run check:editor`
// holds the same numbers (SIZE_BUDGET in build.mjs) with the rest of the
// package checks.

type Entry = { file: string; kb: number; budget: number };

describe("the built editor package", () => {
  it("stays within its size budgets and ships no internal comments", async () => {
    const out = mkdtempSync(join(tmpdir(), "openmd-editor-size-"));
    try {
      const dist = join(out, "dist");
      await buildEditorPackage({ quiet: true, dist, meta: join(out, ".build") });
      const { entries, browser } = measureSizes(dist) as { entries: Entry[]; browser: Entry[] };
      const over = [...entries, ...browser]
        .filter((e) => e.kb > e.budget)
        .map((e) => `${e.file}: ${e.kb.toFixed(1)} KB gz > ${e.budget} KB`);
      expect(over, "over budget: move code behind a lazy import, or raising the budget is a decision").toEqual([]);
      expect(entries.map((e) => e.budget)).toEqual(entries.map(() => SIZE_BUDGET.entryKb));
      expect(internalComments(dist), "comments in the shipped JS beyond license notices and bundler annotations").toEqual([]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("stripComments", () => {
  const minify = async (code: string) =>
    (await transformWithEsbuild(code, "sample.js", { minify: true, format: "esm", target: "es2022", legalComments: "none" })).code;

  const SAMPLE = [
    "/** A doc comment (spec: x / 需求). */",
    "export function f(a /* inline */, b) {",
    "  // a line note",
    "  const url = \"http://a.b/c\"; // trailing note",
    "  const re = /\\/\\/ not a comment/g;",
    "  const t = `/* not a comment ${a} */`;",
    "  const p = /* @__PURE__ */ g();",
    "  return/* tight */a/*",
    "  spans lines */",
    "  + b;",
    "}",
    "/*! keep: license */",
    "const h = () => import(/* @vite-ignore */ \"x\");",
    "",
  ].join("\n");

  it("drops notes, keeps license notices and bundler annotations, leaves strings and regexes alone", () => {
    const out = stripComments(SAMPLE) as string;
    expect((commentsIn(out) as { text: string }[]).map((c) => c.text)).toEqual([
      "/* @__PURE__ */",
      "/*! keep: license */",
      "/* @vite-ignore */",
    ]);
    expect(out).toContain('"http://a.b/c";\n');
    expect(out).toContain("/\\/\\/ not a comment/g");
    expect(out).toContain("`/* not a comment ${a} */`");
    expect(out).toContain("return a");
    expect(out, "a note alone on its line takes the line with it").not.toContain("\n\n");
  });

  it("changes no code: the minified output is the same", async () => {
    expect(await minify(stripComments(SAMPLE) as string)).toBe(await minify(SAMPLE));
  });
});
