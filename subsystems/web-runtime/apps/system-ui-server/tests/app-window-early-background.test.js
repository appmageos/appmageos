// App windows paint the theme surface from the first frame; light mode showed a black loading
// screen. The early script runs before any stylesheet or module.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const html = await readFile(new URL("../src/client/index.html", import.meta.url), "utf8");
const early = html.match(/<script>\s*\(function \(\) \{[\s\S]*?\}\)\(\);\s*<\/script>/u)?.[0];

function run(path, store, prefersLight = false) {
  const root = { style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const [pathname, search = ""] = path.split("?");
  const window = { location: { pathname, search: search ? `?${search}` : "" }, matchMedia: () => ({ matches: prefersLight }) };
  const ctx = { window, document: { documentElement: root }, localStorage: { getItem: (k) => store[k] ?? null } };
  vm.runInNewContext(early.replace(/<\/?script>/gu, ""), ctx);
  return { bg: root.style.backgroundColor, mode: root.attrs["data-bs-theme"], early: window.__appmageEarlyBackground };
}

test("an app window starts on the cached theme's surface, in light and dark", () => {
  assert.ok(early, "the early background script is in the page head");
  assert.ok(html.indexOf(early) < html.indexOf("framework-base.css") || html.indexOf(early) < html.indexOf('type="module"'));
  const tokens = JSON.stringify({ light: { "--os-surface-0": "#fafafa" }, dark: { "--os-surface-0": "#111318" } });
  assert.deepEqual(run("/apps/org.appmage.Media/", { theme: "light", "appmage.active_theme_tokens": tokens }), { bg: "#fafafa", mode: "light", early: "#fafafa" });
  assert.equal(run("/apps/org.appmage.Media/", { theme: "dark", "appmage.active_theme_tokens": tokens }).bg, "#111318");
  assert.equal(run("/apps/x/", {}, true).mode, "light", "first run follows the system preference");
  // Apps load at their own path: the VM showed /agent, which the first version skipped.
  for (const app of ["/agent", "/settings", "/media/", "/install"]) assert.equal(run(app, { theme: "light", "appmage.active_theme_tokens": tokens }).bg, "#fafafa", app);
  assert.equal(run("/desktop", { theme: "light" }).bg, undefined, "the desktop keeps its black under the native loader");
  assert.equal(run("/", { theme: "light" }).bg, undefined);
  assert.equal(run("/desktop?panelId=main", { theme: "light" }).bg, undefined, "panels keep their own reveal mask");
  assert.equal(run("/desktop?overlay=OsSystemOverlay", { theme: "light" }).bg, undefined, "overlays stay transparent");
  assert.equal(run("/desktop?overlay=OsBrowserNewTab", {}, true).bg, "#f4f6fb", "the browser's new tab, with no saved settings, follows the system mode");
  for (const screen of ["/lock", "/login"]) assert.equal(run(screen, { theme: "light", "appmage.active_theme_tokens": tokens }).bg, undefined, `${screen}: no white flash in the light look`);
  assert.match(html, /document\.body\.style\.backgroundColor = window\.__appmageEarlyBackground/u);
});

test("the native side follows the mode for new windows and their loader", async () => {
  const rs = await readFile(new URL("../../../shell/src/bridge.rs", import.meta.url), "utf8");
  const fn = rs.slice(rs.indexOf("pub fn set_app_window_theme"), rs.indexOf("pub fn set_initial_background"));
  assert.match(fn, /set_gtk_application_prefer_dark_theme\(is_dark\)/u);
});

test("with nothing saved, the mode is the system's (the browser's new tab was always dark)", async () => {
  const saved = globalThis.window;
  try {
    globalThis.window = { matchMedia: (q) => ({ matches: q.includes("light") }) };
    const { systemMode } = await import("../src/client/core/AppearanceManager.js");
    assert.equal(systemMode(), "light");
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    assert.equal(systemMode(), "dark");
  } finally { globalThis.window = saved; }
  const src = await readFile(new URL("../src/client/core/AppearanceManager.js", import.meta.url), "utf8");
  assert.match(src, /this\.current\.theme \|\| systemMode\(\)/u);
});
