// Lays an app's real title bar declaration out in headless Chrome, with the shipped
// framework-base.css, theme-ux.css, the shell's styles, AdaptiveLayout and TitlebarSlots, at the
// given widths, and reports what a person would see: the collapse steps, the drag reserve, the
// title, and every pair of controls that overlap or leave the bar. The declaration's live fields
// (labels, hidden, values, menu rows) are read once in Node and frozen, so the layout is the one the
// app shows in that state. Optional PNG stills of the window top per width. Without Chrome the
// page is laid out by WebKitGTK; callers skip when neither exists.
import { readFile, writeFile, mkdtemp, rm, access, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { browserFonts } from "../../../../../../scripts/lib/test-browser-fonts.mjs";

const exec = promisify(execFile);
const ROOT = new URL("../../src/client/", import.meta.url).pathname;
const BROWSERS = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

const WEBKIT = new URL("./webkit-headless.py", import.meta.url).pathname;

/** Chrome, or else WebKitGTK behind the same options (webkit-headless.py), or null. */
export async function findChrome() {
  for (const path of BROWSERS) { try { await access(path); return path; } catch { /* next */ } }
  return findWebKit();
}

/** The engine our windows use. It needs wayfire and an ordinary user's runtime folder; wayfire refuses root. */
export async function findWebKit() {
  if (!process.env.XDG_RUNTIME_DIR || process.getuid?.() === 0) return null;
  try {
    await access("/usr/bin/wayfire");
    await exec("python3", ["-c", 'import gi; gi.require_version("Gtk", "4.0"); gi.require_version("WebKit", "6.0")'], { timeout: 20_000 });
    return WEBKIT;
  } catch { return null; }
}

const DYNAMIC = ["label", "icon", "hidden", "pressed", "value", "badge", "enabled", "avatar", "text", "crumbs", "checked", "items", "input"];

/** A JSON copy of a declaration with every live field read now; human-only actions become stubs. */
export function freezeSpec(spec) {
  const freeze = (value) => {
    if (Array.isArray(value)) return value.map(freeze);
    if (!value || typeof value !== "object") return value;
    const out = {};
    for (const [key, field] of Object.entries(value)) {
      if (key === "onActivate" || key === "popover") { out[key] = true; continue; }
      out[key] = freeze(typeof field === "function" && DYNAMIC.includes(key) ? field() : field);
    }
    return out;
  };
  return freeze(spec);
}

/** Every command id a declaration names (items, segments and menu rows). */
export function specCommands(spec) {
  const ids = new Set();
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    if (typeof value.command === "string") ids.add(value.command);
    Object.values(value).forEach(walk);
  };
  walk(spec);
  return [...ids];
}

async function page({ spec, appName, width, height, dir }) {
  const css = await readFile(join(ROOT, "assets/framework-base.css"), "utf8");
  const theme = await readFile(join(ROOT, "assets/theme-ux.css"), "utf8");
  const shell = await readFile(join(ROOT, "components/app-shell/OsAppShellBase.js"), "utf8");
  const shellCss = shell.slice(shell.indexOf("static styles = `") + 17, shell.indexOf("`;", shell.indexOf("static styles = `")));
  const security = (await readFile(join(ROOT, "core/Security.js"), "utf8")).replace(/^export default .*$/gmu, "").replace(/^export /gmu, "");
  const adaptive = (await readFile(join(ROOT, "components/app-shell/AdaptiveLayout.js"), "utf8")).replace(/^import .*$/gmu, "").replace(/^export /gmu, "");
  const slots = (await readFile(join(ROOT, "components/app-shell/TitlebarSlots.js"), "utf8")).replace(/^import .*$/gmu, "").replace(/^export /gmu, "");
  const frozen = freezeSpec(spec);
  const link = (file) => `<link rel="stylesheet" href="file://${join(ROOT, "assets", file)}">`;
  return `<!doctype html><html data-bs-theme="dark" data-theme="dark"><head><meta charset="utf-8">${link("framework-tokens.css")}${link("themes.css")}${link("bootstrap-icons.css")}<style>${css}</style><style>${theme}</style><style>${shellCss}</style><style id="tb"></style><style>
    html, body { margin: 0; background: var(--os-surface-0, #111); color: var(--os-text-primary); font-family: var(--os-font-family, system-ui, sans-serif); }
    .oas-chrome { background: var(--os-surface-1, #1b1b22); }
    *, *::before, *::after { transition: none !important; animation: none !important; }
    .oas-root { inline-size: ${width}px !important; block-size: ${height}px !important; }
    .bi { display: inline-block; min-inline-size: 16px; }
  </style></head><body>
  <section class="oas-root" dir="${dir}" data-tabs-enabled="false"><header class="oas-chrome">
    <div class="oas-menu-wrap"><button class="oas-menu-button" aria-label="Application menu"><i class="bi bi-list"></i></button></div>
    <div class="oas-tabs-host"></div>
    <div class="oas-drag-surface" aria-hidden="true"><div class="oas-title" dir="auto"></div></div>
    <div class="oas-actions-host"></div>
    <div class="oas-window-controls"><div class="otc-root">
      <button class="otc-button" data-action="minimize" aria-label="Minimize" tabindex="-1"><i class="bi bi-dash-lg"></i></button>
      <button class="otc-button" data-action="toggle-maximize" aria-label="Maximize" tabindex="-1"><i class="bi bi-square"></i></button>
      <button class="otc-button otc-close" data-action="close" aria-label="Close" tabindex="-1"><i class="bi bi-x-lg"></i></button></div></div>
  </header><div class="oas-body"><main class="oas-workspace"></main></div></section>
  <pre id="out"></pre>
  <script>
    window.addEventListener("error", (e) => { document.getElementById("out").textContent = JSON.stringify({ error: String(e.message) }); });
    window.Logger = class { info() {} warn() {} debug() {} error() {} };
    window.AppMageWindow = { control() {}, isMaximized: () => false };
    ${security}
    ${adaptive}
    ${slots}
    const spec = ${JSON.stringify(frozen)};
    const stub = (v) => { if (Array.isArray(v)) return v.forEach(stub); if (v && typeof v === "object") { if (v.onActivate === true) v.onActivate = () => {}; if (v.popover === true) v.popover = () => {}; Object.values(v).forEach(stub); } };
    stub(spec);
    const ids = ${JSON.stringify(specCommands(frozen))};
    const host = { t: (s) => s, config: {}, applicationContract: { commands: new Map(ids.map((id) => [id, { id, enabled: () => true }])), subscribe: () => () => {} }, titlebarCommand: async () => ({}) };
    const root = document.querySelector(".oas-root"), chrome = root.querySelector(".oas-chrome"), workspace = root.querySelector(".oas-workspace");
    const adaptiveLayout = new AdaptiveLayout({ root, chrome, workspace, anchor: root.querySelector(".oas-menu-wrap") });
    document.getElementById("tb").textContent = TITLEBAR_STYLES;
    const tb = new AppTitlebar({ host, root, chrome, spacer: root.querySelector(".oas-drag-surface"), trailingHost: root.querySelector(".oas-actions-host"),
      windowControls: root.querySelector(".oas-window-controls"), workspace, config: spec, appName: ${JSON.stringify(appName)} });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    (async () => {
      await wait(150);
      adaptiveLayout.applySize(${width});
      await wait(50);
      const steps = tb.layout();
      const bar = chrome.getBoundingClientRect();
      const nodes = [...chrome.querySelectorAll(".oas-menu-button, .oas-tb-item, .oas-tb-search, .oas-tb-segmented, .oas-tb-title, .otc-button, .oas-tb-identity")]
        .filter((el) => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el); return b.width > 0 && s.display !== "none" && s.visibility !== "hidden" && !el.closest("[hidden], .oas-menu"); });
      const name = (el) => el.getAttribute("aria-label") || el.className;
      const overlaps = [];
      for (const el of nodes) { const b = el.getBoundingClientRect(); if (b.left < bar.left - 0.5 || b.right > bar.right + 0.5) overlaps.push("outside:" + name(el)); }
      for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j]; if (a.contains(b) || b.contains(a)) continue;
        const p = a.getBoundingClientRect(), q = b.getBoundingClientRect();
        const x = Math.min(p.right, q.right) - Math.max(p.left, q.left);
        if (x > 0.5 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 0.5) overlaps.push(name(a) + " x " + name(b));
      }
      const w = (sel) => { const el = root.querySelector(sel); if (!el || el.closest("[hidden]") || getComputedStyle(el).display === "none") return 0; return Math.round(el.getBoundingClientRect().width); };
      document.getElementById("out").textContent = JSON.stringify({ width: Math.round(bar.width), height: Math.round(bar.height), size: root.dataset.osSize, steps, overlaps,
        needed: Math.round(tb.needed()), spacer: w(".oas-drag-surface"), title: w(".oas-tb-title-host"), search: w(".oas-tb-search"), searchIcon: w(".oas-tb-search-toggle"),
        shown: nodes.map(name), commands: [...chrome.querySelectorAll("[data-command]")].map((e) => e.dataset.command) });
    })().catch((e) => { document.getElementById("out").textContent = JSON.stringify({ error: String(e && e.stack || e) }); });
  </script></body></html>`;
}

/**
 * Lays the declaration out at each width and returns { [width]: result }. With `stills` (a
 * directory), also writes `<name>-<width>.png` of the window's top 120 px.
 */
export async function measureTitlebar(browser, spec, { appName = "App", widths = [1200, 400], dir = "ltr", stills = null, name = "app" } = {}) {
  const results = {};
  const work = await mkdtemp(join(tmpdir(), "titlebar-app-"));
  try {
    for (const width of widths) {
      const file = join(work, `w${width}.html`);
      await writeFile(file, await page({ spec, appName, width, height: 360, dir }));
      const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", `--user-data-dir=${join(work, "profile")}`,
        `--window-size=${Math.max(width, 800) + 40},900`, "--virtual-time-budget=5000"];
      const { stdout } = await exec(browser, [...args, "--dump-dom", `file://${file}`], { env: await browserFonts(work), timeout: 60_000, maxBuffer: 8 << 20 });
      const json = stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/u)?.[1] ?? "";
      if (!json) throw new Error(`headless Chrome gave no result at ${width} px`);
      const result = JSON.parse(json.replace(/&quot;/gu, '"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
      if (result.error) throw new Error(result.error);
      results[width] = result;
      if (stills) {
        await mkdir(stills, { recursive: true });
        const png = join(stills, `${name}-${width}${dir === "rtl" ? "-rtl" : ""}.png`);
        await mkdir(dirname(png), { recursive: true });
        await exec(browser, [...args.filter((a) => !a.startsWith("--window-size")), `--window-size=${width},120`, `--screenshot=${png}`, `file://${file}`], { env: await browserFonts(work), timeout: 60_000 });
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return results;
}

/** The title bar layout rules for one width: nothing overlaps or leaves the bar, the drag reserve holds. */
export function layoutProblems(result, width) {
  const out = [];
  if (result.overlaps.length) out.push(`overlaps: ${result.overlaps.join("; ")}`);
  if (result.needed > result.width) out.push(`needs ${result.needed} of ${result.width} px`);
  if (result.size === "phone") { if (result.title && result.title < 64) out.push(`title ${result.title} < 64 px`); else if (!result.title && result.spacer < 64) out.push(`drag ${result.spacer} < 64 px`); }
  else if (result.spacer < Math.max(96, Math.round(width * 0.1)) - 1) out.push(`drag reserve ${result.spacer} px`);
  return out;
}
