// The Studio window's stylesheet must not style the classes PreviewEngine gives its own elements: its stage is a
// format-sized box (1920x1080) it scales to fit, so the editor's sizing rule for the pane once capped that box at
// 62vh and clipped the picture to its top 40% inside the Studio window (the link page, without the app's CSS,
// was fine).
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";

const src = f => readFile(new URL(`../src/client/${f}`, import.meta.url), "utf8");

test("no app style rule targets a class the preview engine owns", async () => {
  const engine = await src("preview/PreviewEngine.js");
  const owned = new Set([...engine.matchAll(/className\s*=\s*"([^"]+)"/g)].flatMap(m => m[1].split(/\s+/)));
  expect(owned.has("studio-preview-stage")).toBe(true);
  const app = await src("components/OsStudioApp.js");
  const css = app.match(/static styles = `([\s\S]*?)`;/)?.[1].replace(/\/\*[\s\S]*?\*\//g, "") ?? "";
  expect(css).toContain(".studio-preview {");
  // class names in selectors only (before each block's "{")
  const selectors = [...css.matchAll(/([^{}]+)\{/g)].map(m => m[1]).join(" ");
  const styled = new Set([...selectors.matchAll(/\.([a-z][\w-]*)/g)].map(m => m[1]));
  expect([...owned].filter(c => styled.has(c))).toEqual([]);
});
