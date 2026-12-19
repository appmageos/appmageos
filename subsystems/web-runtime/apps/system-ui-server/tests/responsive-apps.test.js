// Every first-party app adapts to a phone-sized window (a full remote desktop session on
// a phone). The shared behaviour lives in the app shell (AdaptiveLayout.js) and the UI kit
// (framework-base.css, tested in adaptive-layout.test.js); these static checks keep every app on it:
//   1. each app's window is an OsAppShellBase (so it gets the adaptive layout), and none opts out;
//   2. each side column (…-sidebar, …-sidebar-pane, …-sidebar-container, …-rail) is a kit sidebar
//      or carries a data-os-adaptive role, so it becomes a drawer / bottom bar on a phone;
//   3. no app style fixes a width wider than a phone (390 px) without capping it to the window.
// A live check on a real window: tests/ui/responsive-check.js (see its header).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

const APPS = new URL("../../", import.meta.url).pathname;
const PHONE = 390;
// Not app windows: the desktop shell's own surfaces and the screenshot overlay (reworked separately).
const NOT_APP_WINDOWS = new Set(["desktop-shell", "screenshot", "system-ui-server", "user-session-server", "machine-agent", "whatsapp-bridge"]);

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (!["vendor", "node_modules", "smoke-tests"].includes(entry.name)) out.push(...await walk(path)); }
    else if (entry.name.endsWith(".js") && !entry.name.includes(".transpiled")) out.push(path);
  }
  return out;
}

async function appSources() {
  const apps = [];
  for (const entry of await readdir(APPS, { withFileTypes: true })) {
    if (!entry.isDirectory() || NOT_APP_WINDOWS.has(entry.name)) continue;
    const files = await walk(join(APPS, entry.name, "src/client"));
    if (files.length) apps.push({ name: entry.name, files: await Promise.all(files.map(async (path) => ({ path, text: await readFile(path, "utf8") }))) });
  }
  return apps;
}

const apps = await appSources();
// Known, tracked exceptions: the Assistant's window is being reworked (mini mode
// and chat performance); its thread sidebar gets its phone layout there.
const PENDING = new Set(["agent/src/client/components/AgentThreadSidebar.js"]);
const line = (text, index) => text.slice(0, index).split("\n").length;

/** Each `selector { body }` in a source file's CSS strings, found by walking the braces (fast). */
function* cssRules(text) {
  for (let open = text.indexOf("{"); open !== -1; open = text.indexOf("{", open + 1)) {
    const close = text.indexOf("}", open + 1);
    if (close === -1) return;
    const body = text.slice(open + 1, close);
    if (body.includes("{") || body.length > 2000 || !body.includes("px")) continue;
    const from = Math.max(text.lastIndexOf("}", open), text.lastIndexOf("{", open - 1), text.lastIndexOf("`", open), open - 300);
    yield { selector: text.slice(from + 1, open), body, index: from + 1 };
  }
}

test("every app window is an app shell window, so it adapts to a phone", () => {
  const missing = apps.filter((app) => !app.files.some((f) => /extends\s+(OsAppShellBase|OsDocumentAppBase)\b/u.test(f.text))).map((a) => a.name);
  assert.deepEqual(missing, []);
  const optedOut = apps.flatMap((app) => app.files.filter((f) => /\badaptive\s*:\s*false\b/u.test(f.text)).map((f) => relative(APPS, f.path)));
  assert.deepEqual(optedOut, [], "no app turns the adaptive layout off");
});

test("side columns become a drawer or a bottom bar on a phone", () => {
  const tag = /(?:class="([^"$]*)"|\bel\("\w+",\s*[`"]([^"`$]*)[`"]|className\s*=\s*[`"]([^"`$]*))/gu;
  const unmarked = [];
  for (const app of apps) for (const f of app.files) {
    for (const m of f.text.matchAll(tag)) {
      const classes = (m[1] || m[2] || m[3] || "").split(/\s+/u).filter((c) => c && !c.startsWith("bi"));
      if (!classes.some((c) => /-(sidebar|sidebar-pane|sidebar-container|rail)$/u.test(c))) continue;
      const near = f.text.slice(m.index, m.index + 1200);
      if (classes.includes("os-sidebar") || near.includes("data-os-adaptive") || PENDING.has(relative(APPS, f.path))) continue;
      unmarked.push(`${relative(APPS, f.path)}:${line(f.text, m.index)} ${classes.join(".")}`);
    }
  }
  assert.deepEqual(unmarked, [], "mark the column with .os-sidebar or data-os-adaptive=\"sidebar\" / \"rail\" / \"aside\"");
});

test("no app style fixes a width wider than a phone without capping it to the window", { timeout: 60_000 }, () => {
  const wide = [];
  for (const app of apps) for (const f of app.files) {
    for (const rule of cssRules(f.text)) {
      const { selector, body } = rule;
      if (/@media|@container|data-os-size/u.test(selector)) continue;
      for (const d of body.matchAll(/(?<![-\w])(min-width|min-inline-size|width|inline-size|flex)\s*:\s*([^;]+)/gu)) {
        const [, prop, value] = d;
        if (/\b(min|clamp)\(|calc\(100/u.test(value)) continue;
        if (prop === "flex" && !/^\s*0\s+0\s+\d/u.test(value)) continue;
        const px = [...value.matchAll(/(?<![\d.])(\d{3,4})px/gu)].map((n) => Number(n[1]));
        if (!px.length || Math.max(...px) <= PHONE) continue;
        if ((prop === "width" || prop === "inline-size") && /max-(width|inline-size)\s*:/u.test(body)) continue;
        wide.push(`${relative(APPS, f.path)}:${line(f.text, rule.index)} ${selector.trim().slice(-60)} { ${prop}: ${value.trim()} }`);
      }
    }
    // Inline styles set from script: { width: "660px" }.
    for (const m of f.text.matchAll(/\b(width|minWidth|inlineSize|minInlineSize)\s*:\s*["'`](\d{3,4})px["'`]/gu)) {
      if (Number(m[2]) > PHONE) wide.push(`${relative(APPS, f.path)}:${line(f.text, m.index)} style ${m[1]}: ${m[2]}px`);
    }
  }
  assert.deepEqual(wide, []);
});
