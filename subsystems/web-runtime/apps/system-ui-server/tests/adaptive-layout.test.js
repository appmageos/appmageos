// Every app adapts to its window, down to a phone-sized remote desktop session.
// A real browser lays out a typical app (kit sidebar, list/detail panes, a preview aside and a
// toolbar) with the shipped framework-base.css, the app shell's styles and AdaptiveLayout.js, at
// phone (390x844), tablet (768x1024) and desktop (1280x800) sizes, and drives the drawer and the
// panes. Needs a headless Chrome/Chromium on the host; skipped (with a note) when none exists.
// Headless Chrome has a 500 px minimum window and frozen animations under virtual time, so the app
// window (.oas-root) is sized directly and transitions are off: this checks layout, not motion.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm, access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFonts } from "../../../../../scripts/lib/test-browser-fonts.mjs";

const exec = promisify(execFile);
const ROOT = new URL("../src/client/", import.meta.url).pathname;
const BROWSERS = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

async function findBrowser() {
  for (const path of BROWSERS) { try { await access(path); return path; } catch { /* next */ } }
  return null;
}

async function fixture(width, height) {
  const css = await readFile(join(ROOT, "assets/framework-base.css"), "utf8");
  const shell = await readFile(join(ROOT, "components/app-shell/OsAppShellBase.js"), "utf8");
  const shellCss = shell.slice(shell.indexOf("static styles = `") + 17, shell.indexOf("`;", shell.indexOf("static styles = `")));
  const adaptive = (await readFile(join(ROOT, "components/app-shell/AdaptiveLayout.js"), "utf8")).replace(/^export /gmu, "");
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style><style>${shellCss}
    html, body { margin: 0; }
    *, *::before, *::after { transition: none !important; }
    .oas-root { inline-size: ${width}px !important; block-size: ${height}px !important; }
    .bi { display: inline-block; min-inline-size: 16px; }
    .app { display: grid; grid-template-columns: var(--os-sidebar-width, 240px) 300px minmax(0, 1fr) 320px; block-size: 100%; }
    .list { overflow: auto; } .detail { padding: 16px; } .preview { min-inline-size: 320px; }
  </style></head><body>
  <section class="oas-root"><header class="oas-chrome"><div class="oas-menu-wrap"><button class="oas-menu-button">≡</button></div><div class="oas-drag-surface"></div></header>
  <div class="oas-body"><main class="oas-workspace">
    <div class="app">
      <nav class="os-sidebar"><button class="os-sidebar-item" id="nav1"><i class="bi bi-inbox"></i><span>Inbox with a long name</span></button><button class="os-sidebar-item"><span>Sent</span></button></nav>
      <section class="list" data-os-adaptive="list">
        <div class="os-toolbar"><button class="os-button" id="compose"><i class="bi bi-pencil"></i><span>Compose a new message</span></button>
          <button class="os-button" data-os-adaptive="secondary" aria-label="Archive all"><i class="bi bi-archive"></i></button>
          <button class="os-button" data-os-adaptive="secondary" aria-label="Mark all read"><i class="bi bi-check2-all"></i></button></div>
        <div class="os-list-row" id="row1" role="option">Hello from a very long subject line that must not overflow the phone</div>
        <div class="os-list-row" role="option">Second</div>
      </section>
      <article class="detail" data-os-adaptive="detail"><h1 class="os-page-title">Message</h1><p>Body text</p></article>
      <aside class="preview" data-os-adaptive="aside">Preview</aside>
    </div>
  </main></div></section>
  <pre id="out"></pre>
  <script>
    window.Logger = class { constructor() {} info() {} warn() {} debug() {} error() {} };
    ${adaptive}
    const root = document.querySelector(".oas-root");
    const layout = new AdaptiveLayout({ root, chrome: root.querySelector(".oas-chrome"), workspace: root.querySelector(".oas-workspace"), anchor: root.querySelector(".oas-menu-wrap") });
    const frame = () => new Promise((r) => setTimeout(r, 60)); // no rAF under headless virtual time
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const box = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return { left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width), height: Math.round(b.height), shown: s.display !== "none" && s.visibility !== "hidden" && b.width > 0 }; };
    const rootRight = root.getBoundingClientRect().right;
    const overflowing = () => [...document.querySelectorAll(".oas-root *")].filter((el) => {
      const s = getComputedStyle(el); if (s.display === "none" || s.visibility === "hidden" || el.closest(".os-sidebar")) return false;
      const b = el.getBoundingClientRect(); return b.width > 0 && b.right > rootRight + 1; }).map((el) => el.id || el.className || el.tagName);
    (async () => {
      await frame(); await wait(300);
      const ws = root.querySelector(".oas-workspace");
      const out = { size: root.dataset.osSize, width: Math.round(root.getBoundingClientRect().width), docScroll: Math.max(root.scrollWidth, ws.scrollWidth),
        overflow: overflowing(), sidebar: box(".os-sidebar"), drawerButton: box(".oas-drawer-button"), list: box('[data-os-adaptive="list"]'),
        detail: box('[data-os-adaptive="detail"]'), preview: box('[data-os-adaptive="aside"]'), compose: box("#compose"), row: box("#row1"),
        more: box(".os-toolbar-overflow"), archive: box('[aria-label="Archive all"]') };
      if (out.size === "phone") {
        document.querySelector(".oas-drawer-button").click(); await wait(400);
        out.drawerOpen = box(".os-sidebar");
        document.querySelector("#nav1").click(); await wait(400);
        out.drawerAfterChoice = box(".os-sidebar");
        document.querySelector("#row1").click(); await frame(); await wait(100);
        out.afterOpen = { list: box('[data-os-adaptive="list"]'), detail: box('[data-os-adaptive="detail"]'), back: box(".oas-back-button") };
        document.querySelector(".oas-back-button").click(); await frame();
        out.afterBack = { list: box('[data-os-adaptive="list"]'), detail: box('[data-os-adaptive="detail"]') };
        document.querySelector(".os-toolbar-overflow")?.click(); await frame();
        out.overflowMenu = [...document.querySelectorAll(".os-toolbar-overflow-menu [role=menuitem]")].map((e) => e.textContent.trim());
      }
      document.getElementById("out").textContent = JSON.stringify(out);
    })().catch((e) => { document.getElementById("out").textContent = JSON.stringify({ error: String(e && e.stack || e) }); });
  </script></body></html>`;
}

async function render(browser, width, height) {
  const html = await fixture(width, height);
  const dir = await mkdtemp(join(tmpdir(), "adaptive-"));
  try {
    const file = join(dir, "app.html");
    await writeFile(file, html);
    const { stdout } = await exec(browser, ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", `--user-data-dir=${join(dir, "profile")}`,
      `--window-size=${Math.max(width, 800)},${Math.max(height, 900)}`, "--virtual-time-budget=10000", "--dump-dom", `file://${file}`], { env: await browserFonts(dir), timeout: 60_000, maxBuffer: 8 << 20 });
    const json = stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/u)?.[1] ?? "";
    const result = JSON.parse(json.replace(/&quot;/gu, '"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
    if (result.error) throw new Error(result.error);
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const browser = await findBrowser();

test("phone: sidebar becomes a drawer, one pane at a time, nothing wider than the window, touch-size targets", { skip: !browser && "no headless Chrome/Chromium on this host" }, async () => {
  const r = await render(browser, 390, 844);
  assert.equal(r.size, "phone");
  assert.ok(r.docScroll <= r.width, `the page scrolls sideways: ${r.docScroll} > ${r.width}`);
  assert.deepEqual(r.overflow, [], "elements reach past the window's right edge");
  assert.ok(r.sidebar.right <= 0 || !r.sidebar.shown, "the sidebar starts hidden off-screen");
  assert.ok(r.drawerButton.shown, "a navigation button appears in the title bar");
  assert.ok(r.list.shown && !r.detail.shown, "the list shows first, not the detail");
  assert.ok(!r.preview.shown, "the preview aside steps out");
  assert.ok(r.compose.height >= 44 && r.row.height >= 44, `touch targets are at least 44 px (button ${r.compose.height}, row ${r.row.height})`);
  assert.ok(r.more?.shown && !r.archive.shown, "secondary toolbar actions move behind a More button");
  assert.ok(r.drawerOpen.shown && r.drawerOpen.left >= 0 && r.drawerOpen.right <= r.width, "the drawer slides in within the window");
  assert.ok(!r.drawerAfterChoice.shown || r.drawerAfterChoice.right <= 0, "choosing a place closes the drawer");
  assert.ok(r.afterOpen.detail.shown && !r.afterOpen.list.shown && r.afterOpen.back.shown, "opening an item shows its detail with a back button");
  assert.ok(r.afterBack.list.shown && !r.afterBack.detail.shown, "back returns to the list");
  assert.deepEqual(r.overflowMenu, ["Archive all", "Mark all read"]);
});

test("tablet: sidebar and panes stay side by side, no sideways scroll", { skip: !browser && "no headless Chrome/Chromium on this host" }, async () => {
  const r = await render(browser, 768, 1024);
  assert.equal(r.size, "tablet");
  assert.ok(r.sidebar.shown && r.sidebar.left >= 0, "sidebar in place");
  assert.ok(!r.drawerButton.shown, "no drawer button on a tablet");
  assert.ok(r.list.shown && r.detail.shown, "list and detail side by side");
  assert.ok(r.sidebar.width <= 231, `a narrower sidebar on a tablet (${r.sidebar.width} px)`);
});

test("desktop: nothing changes", { skip: !browser && "no headless Chrome/Chromium on this host" }, async () => {
  const r = await render(browser, 1280, 800);
  assert.equal(r.size, "desktop");
  assert.ok(r.sidebar.shown && r.list.shown && r.detail.shown && r.preview.shown);
  assert.ok(!r.drawerButton.shown && r.archive.shown && !r.more?.shown);
});
