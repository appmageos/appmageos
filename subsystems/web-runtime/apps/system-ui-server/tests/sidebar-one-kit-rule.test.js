// The Settings sidebar had rounded corners and Files' had square ones. Every app sidebar is
// the UI kit's .os-sidebar (framework-base.css); its corners come from the kit, and no app or shared
// stylesheet gives one app's sidebar its own radius. (A legacy unlayered `.settings-sidebar` rule in
// styles.css did, and beat the kit's layered rule.)
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const apps = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function files(dir, out = []) {
  let entries = [];
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (["node_modules", "vendor", "tests", "dist"].includes(e.name) || e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await files(full, out);
    else if (/\.(js|css)$/u.test(e.name) && !e.name.includes(".transpiled.")) out.push(full);
  }
  return out;
}

test("no app's sidebar gets corners of its own: the kit's .os-sidebar decides", async () => {
  const sources = [];
  for (const app of await readdir(apps)) sources.push(...await files(path.join(apps, app, "src", "client")));
  const texts = await Promise.all(sources.map(async (f) => [f, await readFile(f, "utf8")]));
  // Every class an app puts next to os-sidebar on the same element.
  const sidebarClasses = new Set();
  for (const [, text] of texts) {
    for (const m of text.matchAll(/["'`]([\w -]{0,80})["'`]/gu)) {
      const list = m[1].split(/\s+/u);
      if (!list.includes("os-sidebar")) continue;
      for (const cls of list) if (cls !== "os-sidebar" && /sidebar$/u.test(cls)) sidebarClasses.add(cls);
    }
  }
  assert.ok(sidebarClasses.has("settings-sidebar") && sidebarClasses.has("ofm-sidebar"), [...sidebarClasses].join(" "));
  const offenders = [];
  for (const [file, text] of texts) {
    // Linear scan: each "}" closes a block whose selector follows the previous brace.
    for (const chunk of text.replace(/\/\*[\s\S]*?\*\//gu, "").split("}")) {
      const open = chunk.lastIndexOf("{");
      if (open < 0) continue;
      const body = chunk.slice(open + 1);
      if (!/border(?:-[a-z-]+)?-radius\s*:/u.test(body)) continue;
      const head = chunk.slice(0, open).split(/[;{]/u).pop();
      const selectors = head.split(",").map((s) => s.trim().replace(/^\[data-theme\]\s+/u, ""));
      for (const sel of selectors) if (sidebarClasses.has(sel.replace(/^\./u, "")) && sel.startsWith(".")) offenders.push(`${path.relative(apps, file)}: ${sel}`);
    }
  }
  assert.deepEqual(offenders, []);
});
