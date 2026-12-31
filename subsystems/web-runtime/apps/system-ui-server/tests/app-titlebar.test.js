// The title bar standard. A real browser lays out a title bar the way OsAppShellBase
// builds it (≡, the slots, the drag spacer, actionsHost as the trailing slot, the window buttons)
// with the shipped framework-base.css, theme-ux.css, the shell's styles and TitlebarSlots.js, at
// 1200 px (desktop), 800 px (tablet) and 390 px (phone), and checks the title bar rules: 32/44 px
// bar, the drag reserve, the collapse order, the phone ⋯ with the Window group, keyboard focus,
// accessibility, and that an app without a title bar keeps today's bar. Needs a headless
// Chrome/Chromium on the host; skipped (with a note) when none exists. Headless Chrome has a 500 px
// minimum window, so the app window (.oas-root) is sized directly, as in adaptive-layout.test.js.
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

// App Center's declaration (its commands are faked here; the real ones are tested in app-center).
const APP_CENTER = `{
  title: false,
  leading: [{ kind: "segmented", command: "appcenter.view.set", param: "view", label: "View", priority: 95, value: () => state.view,
    options: [{ value: "discover", label: "Discover", icon: "compass" }, { value: "manage", label: "Library", icon: "collection" }, { value: "creations", label: "My creations", icon: "stars" }] }],
  center: { id: "appcenter.search.set", kind: "search", command: "appcenter.search.set", param: "query", placeholder: "Search apps", shortcut: "Ctrl+F", priority: 85, minWidth: 140, maxWidth: 320, value: () => state.query },
  trailing: [
    { id: "appcenter.queue", kind: "status", command: "appcenter.tasks.list", icon: "download", label: "Installation queue", priority: 60, badge: () => state.queue || null, hidden: () => !state.queue,
      popover: (body, result) => { body.textContent = "queue:" + JSON.stringify(result); } },
    { id: "appcenter.account", kind: "account", label: "AppMage Account", priority: 70, avatar: () => ({ initials: "KB", name: "Alex" }),
      items: [{ command: "appcenter.account.open", label: "Manage account", icon: "person-gear" }] }
  ]
}`;
// An Assistant-like declaration: a leading toggle, a button with a label, a title with a menu.
const ASSISTANT = `{
  leading: [
    { id: "chats", kind: "toggle", command: "agent.chats.toggle", icon: "layout-sidebar", label: "Chats", priority: 90, pressed: () => state.chats, showLabel: true },
    { id: "new", command: "agent.thread.new", icon: "plus-lg", label: "New chat", priority: 80, showLabel: true }
  ],
  title: { text: () => state.title, menu: [{ command: "agent.thread.rename", label: "Rename conversation", icon: "pencil" }] },
  trailing: [{ id: "subagents", command: "agent.subagents.open", icon: "diagram-3", label: "Sub-agents", priority: 40, badge: () => 2, showLabel: true }]
}`;

// Settings' declaration as shipped (OsSettingsApp.titlebarSpec): Back and Apply shown, the
// administrator lock is a human-only toggle. Reported 2026-12-13: at phone width the search box ran
// under the lock; the search must collapse to an icon instead.
const SETTINGS = `{
  title: { crumbs: () => ["Personalization", "Display"] },
  leading: [{ id: "settings.panel.back", kind: "button", command: "settings.panel.back", icon: "arrow-left", label: "Back", priority: 95, hidden: () => !state.back }],
  center: { id: "settings.search.set", kind: "search", command: "settings.search.set", param: "query", placeholder: "Search settings", shortcut: "Ctrl+F", priority: 90, minWidth: 140, maxWidth: 300, value: () => state.query },
  trailing: [
    { id: "settings.apply", kind: "button", command: "settings.apply", icon: "check-lg", label: "Apply", showLabel: true, priority: 92, hidden: () => !state.apply },
    { id: "settings.admin", kind: "toggle", humanOnly: true, priority: 80, pressed: () => state.admin, icon: () => (state.admin ? "unlock-fill" : "lock-fill"),
      label: () => (state.admin ? "Lock administrator mode" : "Unlock administrator mode"), onActivate: () => { state.admin = !state.admin; calls.push(["admin"]); } }
  ]
}`;

/** The shell's own wiring of drag and double-click on the bar, taken from OsAppShellBase.js as it
 * is (so the test runs the real handlers): \`new WindowHandle(chrome)\`, or the older
 * pointerdown/dblclick listeners on the chrome. */
function barWiring(shell) {
  if (/new WindowHandle\(chrome\)/u.test(shell)) return "new WindowHandle(chrome);";
  const blocks = [];
  for (const start of ['chrome.addEventListener("pointerdown"', 'chrome.addEventListener("dblclick"']) {
    const from = shell.indexOf(start);
    if (from < 0) continue;
    let depth = 0, end = from;
    for (let i = shell.indexOf("(", from); i < shell.length; i++) {
      if (shell[i] === "(") depth++;
      else if (shell[i] === ")" && --depth === 0) { end = i + 1; break; }
    }
    blocks.push(shell.slice(from, end) + ";");
  }
  return blocks.join("\n");
}

async function fixture({ width, height = 760, spec, optIn = true, script = "", appIcon = "" }) {
  const css = await readFile(join(ROOT, "assets/framework-base.css"), "utf8");
  const theme = await readFile(join(ROOT, "assets/theme-ux.css"), "utf8");
  const shell = await readFile(join(ROOT, "components/app-shell/OsAppShellBase.js"), "utf8");
  const shellCss = shell.slice(shell.indexOf("static styles = `") + 17, shell.indexOf("`;", shell.indexOf("static styles = `")));
  const adaptive = (await readFile(join(ROOT, "components/app-shell/AdaptiveLayout.js"), "utf8")).replace(/^export /gmu, "");
  let slots = "";
  try { slots = (await readFile(join(ROOT, "components/app-shell/TitlebarSlots.js"), "utf8")).replace(/^import .*$/gmu, "").replace(/^export /gmu, "");
    slots = `${(await readFile(join(ROOT, "core/Security.js"), "utf8")).replace(/^export default .*$/gmu, "").replace(/^export /gmu, "")}\n${slots}`; } catch { /* old code: no title bar standard */ }
  let handle = "";
  try { handle = (await readFile(join(ROOT, "components/app-shell/WindowHandle.js"), "utf8")).replace(/^export /gmu, ""); } catch { /* older code: no WindowHandle */ }
  const bar = barWiring(shell);
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style><style>${theme}</style><style>${shellCss}</style><style id="tb"></style><style>
    html, body { margin: 0; }
    *, *::before, *::after { transition: none !important; animation: none !important; }
    .oas-root { inline-size: ${width}px !important; block-size: ${height}px !important; }
    .bi { display: inline-block; min-inline-size: 16px; }
  </style></head><body>
  <section class="oas-root" data-tabs-enabled="false"><header class="oas-chrome">
    <div class="oas-menu-wrap"><button class="oas-menu-button" aria-label="Application menu"><i class="bi bi-list"></i></button></div>
    <div class="oas-tabs-host"></div>
    <div class="oas-drag-surface" aria-hidden="true"><div class="oas-title">App Center</div></div>
    <div class="oas-actions-host"></div>
    <div class="oas-window-controls"><div class="otc-root">
      <button class="otc-button" data-action="minimize" aria-label="Minimize" tabindex="-1"><i class="bi bi-dash-lg"></i></button>
      <button class="otc-button" data-action="toggle-maximize" aria-label="Maximize" tabindex="-1"><i class="bi bi-square"></i></button>
      <button class="otc-button otc-close" data-action="close" aria-label="Close" tabindex="-1"><i class="bi bi-x-lg"></i></button></div></div>
  </header>
  <div class="oas-body"><main class="oas-workspace"><button id="first-in-workspace">Card</button><div style="block-size: 400px"></div></main></div></section>
  <pre id="out"></pre>
  <script>window.addEventListener("error", (e) => { document.getElementById("out").textContent = JSON.stringify({ error: String(e.message) + " @" + e.lineno }); });</script>
  <script>
    window.Logger = class { constructor() {} info() {} warn() {} debug() {} error() {} };
    // The compositor, as far as the page can tell: AppMageWindow.control records what the shell
    // asked for; once a move begins (xdg_toplevel.move) the compositor holds the button, so the
    // page gets no release for that press (no pointerup, click or dblclick).
    const windowCalls = [];
    let compositorGrab = false;
    window.AppMageWindow = { control: (action) => { windowCalls.push(action); if (action === "begin-move") compositorGrab = true; }, isMaximized: () => false };
    let lastClick = null;
    /** A real press-release at (x, y) as the browser would deliver it, a click, and a dblclick for a second quick click. */
    const press = async (x, y, { move = 0 } = {}) => {
      const target = document.elementFromPoint(x, y);
      const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, isPrimary: true, pointerType: "mouse" };
      compositorGrab = false;
      target.dispatchEvent(new PointerEvent("pointerdown", init));
      target.dispatchEvent(new MouseEvent("mousedown", init));
      if (move) target.dispatchEvent(new PointerEvent("pointermove", { ...init, clientX: x + move }));
      if (compositorGrab) { lastClick = null; return target; }
      const up = { ...init, buttons: 0, clientX: x + move };
      target.dispatchEvent(new PointerEvent("pointerup", up));
      target.dispatchEvent(new MouseEvent("mouseup", up));
      const now = performance.now();
      const second = lastClick && now - lastClick.time < 400 && lastClick.target === target;
      target.dispatchEvent(new MouseEvent("click", { ...up, detail: second ? 2 : 1 }));
      if (second) { target.dispatchEvent(new MouseEvent("dblclick", { ...up, detail: 2 })); lastClick = null; } else lastClick = { time: now, target };
      return target;
    };
    const doubleClick = async (x, y) => { windowCalls.length = 0; await press(x, y); await wait(60); await press(x, y); await wait(20); return windowCalls.slice(); };
    ${adaptive}
    ${slots}
    ${handle}
    const state = { view: "discover", query: "", queue: 1, chats: true, back: true, apply: true, admin: false, title: "Fix the Wi-Fi drop on the Aspen laptop after it wakes from sleep" };
    const calls = [];
    const ids = ["appcenter.view.set", "appcenter.search.set", "appcenter.tasks.list", "appcenter.account.open", "agent.chats.toggle", "agent.thread.new", "agent.thread.rename", "agent.subagents.open",
      "settings.panel.back", "settings.search.set", "settings.apply", "demo.scientific.set", "demo.filter.set", "demo.view.set"];
    const listeners = new Set();
    const host = {
      t: (text) => text, config: {},
      applicationContract: { commands: new Map(ids.map((id) => [id, { id, enabled: () => true }])), subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } },
      titlebarCommand: async (id, input) => { calls.push([id, input]); if (id === "appcenter.view.set") state.view = input.view; if (id === "appcenter.search.set" || id === "settings.search.set") state.query = input.query; if (id === "appcenter.tasks.list") return { tasks: 1 }; listeners.forEach((fn) => fn()); return { ok: true }; }
    };
    const root = document.querySelector(".oas-root");
    const chrome = root.querySelector(".oas-chrome");
    const workspace = root.querySelector(".oas-workspace");
    const adaptiveLayout = new AdaptiveLayout({ root, chrome, workspace, anchor: root.querySelector(".oas-menu-wrap") });
    let tb = null;
    if (${optIn}) {
      if (typeof AppTitlebar !== "function") throw new Error("no title bar standard (AppTitlebar) in the app shell");
      document.getElementById("tb").textContent = TITLEBAR_STYLES;
      tb = new AppTitlebar({ host, root, chrome, spacer: root.querySelector(".oas-drag-surface"), trailingHost: root.querySelector(".oas-actions-host"),
        windowControls: root.querySelector(".oas-window-controls"), workspace, config: ${spec || "{}"}, appName: "App Center", appIcon: ${JSON.stringify(appIcon)} });
    }
    ${bar}
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const box = (sel) => { const el = typeof sel === "string" ? document.querySelector(sel) : sel; if (!el) return null; const b = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return { left: Math.round(b.left), right: Math.round(b.right), width: Math.round(b.width), height: Math.round(b.height), shown: s.display !== "none" && s.visibility !== "hidden" && b.width > 0 && !el.closest("[hidden]") }; };
    const key = (k, extra = {}) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra }));
    /** Where the open menu is, relative to its button and the app window (.oas-root). */
    const placed = (anchorSel) => { const m = document.querySelector(".oas-tb-popover").getBoundingClientRect(); const a = document.querySelector(anchorSel).getBoundingClientRect(); const w = root.getBoundingClientRect();
      return { top: Math.round(m.top), bottom: Math.round(m.bottom), left: Math.round(m.left), right: Math.round(m.right), anchorBottom: Math.round(a.bottom), win: [Math.round(w.left), Math.round(w.right), Math.round(w.bottom)],
        under: m.top >= a.bottom && m.top <= a.bottom + 8, inside: m.left >= w.left + 7 && m.right <= w.right - 7 && m.bottom <= w.bottom - 7 }; };
    const rows = () => [...document.querySelectorAll(".oas-tb-popover [role^=menuitem], .oas-tb-popover .oas-tb-menu-heading")].map((e) => e.textContent.trim());
    (async () => {
      await wait(200);
      const steps = tb ? tb.layout() : [];
      const out = { size: root.dataset.osSize, width: Math.round(chrome.getBoundingClientRect().width), steps, chrome: box(chrome), spacer: box(".oas-drag-surface"),
        title: box(".oas-tb-title-host"), needed: tb ? Math.round(tb.needed()) : null,
        overflowRight: [...chrome.querySelectorAll("*")].filter((el) => { const b = box(el); return b.shown && b.right > chrome.getBoundingClientRect().right + 1 && !el.closest(".oas-menu"); }).map((el) => el.className),
        minimize: box('[data-action="minimize"]'), maximize: box('[data-action="toggle-maximize"]'), close: box(".otc-close"), more: box(".oas-tb-more"),
        segmented: box(".oas-tb-segmented"), segmentMenu: box(".oas-tb-segment-menu"), search: box(".oas-tb-search"), searchToggle: box(".oas-tb-search-toggle"),
        segmentLabels: [...document.querySelectorAll(".oas-tb-segment")].map((s) => box(s.querySelector(".oas-tb-label")).shown),
        queue: box('[data-tb-item="appcenter.queue"]'), account: box('[data-tb-item="appcenter.account"]'), menuButton: box(".oas-menu-button"),
        identity: box(".oas-tb-identity"), identityName: document.querySelector(".oas-tb-identity-name")?.textContent || null,
        chromeLabel: chrome.getAttribute("aria-label"), workspaceLabelledBy: workspace.getAttribute("aria-labelledby"),
        titleButtons: [...document.querySelectorAll(".oas-tb-title-host button")].map((b) => b.className),
        titleText: document.querySelector(".oas-tb-title")?.textContent || null,
        commandBound: [...chrome.querySelectorAll("[data-command]")].map((e) => e.dataset.command + (e.dataset.value ? "=" + e.dataset.value : "")),
        radios: [...document.querySelectorAll('.oas-tb-segmented [role="radio"]')].map((e) => e.getAttribute("aria-checked")),
        searchRole: document.querySelector(".oas-tb-search")?.getAttribute("role") || null,
        tabOrder: tb ? tb.focusables().map((e) => e.getAttribute("aria-label") || e.className) : [] };
      ${script}
      document.getElementById("out").textContent = JSON.stringify(out);
    })().catch((e) => { document.getElementById("out").textContent = JSON.stringify({ error: String(e && e.stack || e) }); });
  </script></body></html>`;
}

async function render(browser, options) {
  const html = await fixture(options);
  const dir = await mkdtemp(join(tmpdir(), "titlebar-"));
  try {
    const file = join(dir, "app.html");
    await writeFile(file, html);
    const { stdout } = await exec(browser, ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", `--user-data-dir=${join(dir, "profile")}`,
      `--window-size=${Math.max(options.width, 800) + 40},900`, "--virtual-time-budget=10000", "--dump-dom", `file://${file}`], { env: await browserFonts(dir), timeout: 60_000, maxBuffer: 8 << 20 });
    const json = stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/u)?.[1] ?? "";
    if (!json) throw new Error(`headless Chrome gave no result (the page did not finish): ${stdout.length} bytes of DOM`);
    const result = JSON.parse(json.replace(/&quot;/gu, '"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
    if (result.error) throw new Error(result.error);
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const browser = await findBrowser();
const skip = !browser && "no headless Chrome/Chromium on this host";
// Each test launches one headless Chrome: about 0.5 s on an idle host, 1 to 2 s at load 10+. The
// runner's 5 s default is too close to that, so each browser test gets 30 s (it still fails fast
// on a real error: render() throws as soon as the page reports one).
const BROWSER_TEST_TIMEOUT = 30_000;

test("an app without a title bar keeps today's bar exactly", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 1200, optIn: false });
  assert.equal(r.chrome.height, 26, "the single-window bar stays 26 px");
  assert.equal(r.menuButton.width, 20);
  assert.ok(r.minimize.shown && r.maximize.shown && r.close.shown);
  assert.equal(r.more, null, "no ⋯ is added");
});

test("1200 px: a 32 px bar, every item at full size, at least max(96 px, 10%) of drag space", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 1200, spec: `${APP_CENTER}`, script: `
    document.querySelector('.oas-tb-segment[data-value="manage"]').click(); await wait(50);
    out.afterClick = { calls: calls.slice(), radios: [...document.querySelectorAll('.oas-tb-segmented [role="radio"]')].map((e) => e.getAttribute("aria-checked")), shown: tb.shownValue("appcenter.view.set") };
    document.querySelector('[data-tb-item="appcenter.queue"] button').click(); await wait(50);
    out.queuePopover = document.querySelector(".oas-tb-popover")?.textContent || null;
    key("Escape"); await wait(20);
    out.afterEscape = { open: Boolean(document.querySelector(".oas-tb-popover")), focus: document.activeElement.className };
    document.querySelector(".oas-tb-account").click(); await wait(20);
    out.accountRows = rows();
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); await wait(20);
    document.querySelector("#first-in-workspace").focus(); key("F6"); await wait(20);
    out.f6ToBar = document.activeElement.getAttribute("aria-label") || document.activeElement.className;
    key("F6"); await wait(20);
    out.f6ToWorkspace = document.activeElement.id;
    key("f", { ctrlKey: true }); await wait(20);
    out.ctrlF = document.activeElement.className;
    document.activeElement.value = "calc"; document.activeElement.dispatchEvent(new Event("input", { bubbles: true })); await wait(400);
    out.searchCall = calls.at(-1);
  ` });
  assert.equal(r.size, "desktop");
  assert.equal(r.chrome.height, 32, `the bar is 32 px (${r.chrome.height})`);
  assert.deepEqual(r.steps, [], "nothing collapses at 1200 px");
  assert.ok(r.spacer.width >= 120, `drag reserve ${r.spacer.width} >= max(96, 10% of 1200)`);
  assert.ok(r.needed <= r.width && r.overflowRight.length === 0, `nothing spills out of the bar: ${r.overflowRight}`);
  assert.deepEqual(r.segmentLabels, [true, true, true]);
  assert.ok(r.segmented.shown && !r.segmentMenu.shown && r.search.shown && !r.searchToggle.shown && r.queue.shown && r.account.shown);
  assert.ok(r.minimize.shown && r.maximize.shown && r.close.shown && !r.more.shown, "desktop keeps its window buttons and needs no ⋯");
  assert.ok(r.menuButton.width >= 24 && r.chrome.height >= 24, "targets are at least 24 px (WCAG 2.5.8)");
  assert.equal(r.chromeLabel, "App Center", "the bar is a <header> landmark named after the app");
  assert.equal(r.searchRole, "search");
  assert.deepEqual(r.radios, ["true", "false", "false"]);
  assert.ok(r.commandBound.includes("appcenter.view.set=manage") && r.commandBound.includes("appcenter.search.set") && r.commandBound.includes("appcenter.tasks.list"), "items carry the command they run");
  assert.deepEqual(r.afterClick.calls, [["appcenter.view.set", { view: "manage" }]], "a segment runs the app's own command");
  assert.deepEqual(r.afterClick.radios, ["false", "true", "false"]);
  assert.equal(r.afterClick.shown, "manage");
  assert.match(r.queuePopover, /queue:\{"tasks":1\}/u, "the queue badge runs its command and shows the result");
  assert.deepEqual(r.afterEscape, { open: false, focus: "oas-tb-item oas-tb-status" }, "Escape closes a popover and focus returns to its button");
  assert.deepEqual(r.accountRows, ["Manage account"]);
  assert.equal(r.f6ToBar, "Library", "F6 moves from the workspace to the title bar's first item (the checked segment)");
  assert.equal(r.f6ToWorkspace, "first-in-workspace", "F6 moves back to the workspace");
  assert.equal(r.ctrlF, "oas-tb-search-input", "Ctrl+F focuses the search slot");
  assert.deepEqual(r.searchCall, ["appcenter.search.set", { query: "calc" }]);
  assert.ok(r.tabOrder.indexOf("Discover") < r.tabOrder.indexOf("Search apps") && r.tabOrder.indexOf("Search apps") < r.tabOrder.indexOf("AppMage Account"), `tab order follows the bar: ${r.tabOrder}`);
  assert.ok(!r.tabOrder.includes("Minimize") && !r.tabOrder.includes("Close"), "window buttons stay out of the tab order (TASK-670)");
});

test("800 px: labels go first, the drag reserve holds, nothing spills", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 800, spec: APP_CENTER });
  assert.equal(r.size, "tablet");
  assert.equal(r.chrome.height, 32);
  assert.ok(r.spacer.width >= 96, `drag reserve ${r.spacer.width} >= 96 px`);
  assert.ok(r.needed <= r.width && r.overflowRight.length === 0, `nothing spills out of the bar: ${r.overflowRight}`);
  assert.ok(r.segmented.shown, "the view switch is still a switch at 800 px");
  assert.ok(r.steps.every((step) => step === "identity" || step.startsWith("label:") || step === "search" || step === "title"), `only the early collapse steps at 800 px: ${r.steps}`);
});

test("390 px phone: a 44 px bar, search an icon, the switch a menu, minimize/maximize in ⋯, Close visible", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 390, height: 844, spec: APP_CENTER, script: `
    document.querySelector(".oas-tb-more").click(); await wait(20);
    out.moreRows = rows();
    out.morePlace = placed(".oas-tb-more");
    key("Escape"); await wait(20);
    document.querySelector(".oas-tb-segment-menu").click(); await wait(20);
    out.viewRows = rows();
    out.viewPlace = placed(".oas-tb-segment-menu");
    out.checked = [...document.querySelectorAll(".oas-tb-popover [aria-checked=true]")].map((e) => e.textContent.trim());
    [...document.querySelectorAll(".oas-tb-popover [role=menuitemradio]")][2].click(); await wait(50);
    out.viewCall = calls.at(-1);
    document.querySelector("#first-in-workspace").focus();
    key("f", { ctrlKey: true }); await wait(30);
    out.searchOpen = { attr: root.hasAttribute("data-tb-search-open"), box: box(".oas-tb-search"), focus: document.activeElement.className };
    key("Escape"); await wait(30);
    out.searchInMore = tb.searchItem.wrap.dataset.tbOverflow === "true";
    out.searchClosed = { attr: root.hasAttribute("data-tb-search-open"), focus: document.activeElement.className };
  ` });
  assert.equal(r.size, "phone");
  assert.equal(r.chrome.height, 44, `the phone bar is 44 px (${r.chrome.height})`);
  assert.ok(r.needed <= r.width && r.overflowRight.length === 0, `nothing spills out of the bar: ${r.overflowRight} (${r.needed} > ${r.width}?)`);
  assert.ok(!r.minimize.shown && !r.maximize.shown && r.close.shown && r.close.width >= 44, "minimize and maximize move into ⋯; Close stays, 44 px wide");
  assert.ok(r.more.shown && r.more.width >= 40, "⋯ is a 40 px target");
  assert.ok(r.spacer.width >= 64, `with no title the drag area is the spacer, at least 64 px (${r.spacer.width})`);
  assert.ok(!r.segmented.shown && r.segmentMenu.shown, "the switch becomes a menu on its current value");
  assert.ok(!r.search.shown && r.searchToggle.shown, "search becomes an icon");
  assert.ok(r.steps.includes("search") && r.steps.some((s) => s.startsWith("segmented:")), `collapse steps: ${r.steps}`);
  assert.ok(r.steps.indexOf("search") < r.steps.findIndex((s) => s.startsWith("segmented:")), "search collapses before the switch");
  assert.ok(r.moreRows.includes("Window") && r.moreRows.includes("Minimize") && r.moreRows.includes("Maximize"), `⋯ holds the shell's Window group: ${r.moreRows}`);
  for (const [name, place] of [["⋯", r.morePlace], ["the view menu", r.viewPlace]]) {
    assert.ok(place.under, `${name} opens as a dropdown just under its button, not a bottom sheet: ${JSON.stringify(place)}`);
    assert.ok(place.inside, `${name} stays inside the window: ${JSON.stringify(place)}`);
  }
  assert.deepEqual(r.viewRows, ["Discover", "Library", "My creations"]);
  assert.deepEqual(r.checked, ["Discover"]);
  assert.deepEqual(r.viewCall, ["appcenter.view.set", { view: "creations" }]);
  assert.equal(r.searchOpen.attr, true, "Ctrl+F opens the search over the bar");
  assert.ok(r.searchOpen.box.shown && r.searchOpen.box.width >= 250, `the open search takes the bar (${r.searchOpen.box.width} px)`);
  assert.equal(r.searchOpen.focus, "oas-tb-search-input");
  // "My creations" is the widest view label: with it chosen the search icon itself may move into ⋯.
  assert.deepEqual(r.searchClosed, { attr: false, focus: r.searchInMore ? "oas-tb-item oas-tb-more" : "oas-tb-item oas-tb-search-toggle" }, "Escape closes the search and puts focus back on what opened it");
});

test("title: plain text in the drag area, shrinks to its floor last, still names the workspace", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const wide = await render(browser, { width: 1200, spec: ASSISTANT, appIcon: "appmage-agent" });
  assert.equal(wide.identity, null, "an app that shows its own title keeps it; no second name");
  assert.deepEqual(wide.steps, []);
  assert.ok(wide.title.width > 300, "a long title shows in full when there is room");
  assert.deepEqual(wide.titleButtons, ["oas-tb-item oas-tb-title-menu"], "the title itself is never a button; its actions sit behind ⏷");
  assert.ok(wide.workspaceLabelledBy?.startsWith("oas-tb-title-"), "the workspace is labelled by the title");
  assert.equal(wide.titleText, "Fix the Wi-Fi drop on the Aspen laptop after it wakes from sleep");
  const narrow = await render(browser, { width: 640, spec: ASSISTANT });
  assert.equal(narrow.steps.at(-1), "title", "the title shrinks last");
  assert.ok(narrow.title.width >= 120, `the title never goes below 120 px on desktop (${narrow.title.width})`);
  assert.ok(narrow.spacer.width >= 96, `the drag reserve holds (${narrow.spacer.width})`);
  const phone = await render(browser, { width: 390, height: 844, spec: ASSISTANT, script: `
    document.querySelector(".oas-tb-more").click(); await wait(20); out.moreRows = rows();` });
  assert.ok(phone.title.width >= 64, `on a phone the title is the drag area, at least 64 px (${phone.title.width})`);
  assert.equal(phone.steps[0], "label:subagents", `the lowest-priority label goes first: ${phone.steps}`);
  assert.ok(!phone.steps.includes("overflow:chats"), "priority >= 90 stays in the bar down to phone width");
  if (phone.steps.includes("overflow:new")) assert.ok(phone.steps.indexOf("overflow:subagents") < phone.steps.indexOf("overflow:new"), "lowest priority moves into ⋯ first");
  assert.ok(phone.moreRows.includes("Window") && phone.moreRows.at(-1) === "Maximize", `⋯ ends with the shell's Window group: ${phone.moreRows}`);
  const tiny = await render(browser, { width: 260, height: 640, spec: ASSISTANT, script: `
    document.querySelector(".oas-tb-more").click(); await wait(20); out.moreRows = rows();` });
  assert.ok(tiny.steps.includes("overflow:subagents"), `at 260 px low-priority items move into ⋯: ${tiny.steps}`);
  const at = (step) => tiny.steps.indexOf(step);
  assert.ok(at("label:subagents") < at("label:new") && at("label:new") < at("label:chats") && at("label:chats") < at("overflow:subagents"), `labels (lowest priority first) go before any item moves: ${tiny.steps}`);
  const window = tiny.moreRows.indexOf("Window");
  assert.ok(tiny.moreRows.findIndex((row) => row.startsWith("Sub-agents")) < window && (!tiny.steps.includes("overflow:new") || tiny.moreRows.indexOf("New chat") < tiny.moreRows.findIndex((row) => row.startsWith("Sub-agents"))),
    `⋯ lists the moved items in bar order, then Window: ${tiny.moreRows}`);
  assert.ok(tiny.title.width >= 64, "even at 260 px the title keeps 64 px of drag area");
  assert.ok(phone.needed <= phone.width, `the phone bar fits (${phone.needed} <= ${phone.width}, ${JSON.stringify(phone.overflowRight)}, steps ${phone.steps})`);
});

// TITLEBAR-fix: double-click on the empty bar or the title maximizes and
// restores the window at every width; a press only moves the window once the pointer travels.
const BAR_GESTURES = `
  const spot = (el) => { const b = el.getBoundingClientRect(); return [Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2)]; };
  const spacer = document.querySelector(".oas-drag-surface");
  out.gestures = {};
  out.gestures.spacer = await doubleClick(...spot(spacer));
  const title = document.querySelector(".oas-tb-title");
  if (title && title.getBoundingClientRect().width) out.gestures.title = await doubleClick(...spot(title));
  const identity = document.querySelector(".oas-tb-identity");
  if (identity && !identity.hidden) out.gestures.identity = await doubleClick(...spot(identity));
  const control = [...document.querySelectorAll(".oas-tb-segment, .oas-tb-segment-menu, .oas-tb-item")].find((el) => el.getBoundingClientRect().width > 0 && !el.closest("[hidden]"));
  out.gestures.controlIs = control.className;
  windowCalls.length = 0; await press(...spot(control)); await wait(60); await press(...spot(control)); await wait(20);
  out.gestures.control = windowCalls.slice();
  // A hand (or the remote viewer) moves the pointer a few pixels during a click: below GTK's drag
  // threshold that is still a click, so the second press where the pointer ended up is a double-click.
  { const area = [spacer, document.querySelector(".oas-tb-title")].filter((el) => el && el.getBoundingClientRect().width).sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
    const b = area.getBoundingClientRect(); const x = Math.round(b.left + (b.width - 5) / 2), y = Math.round(b.top + b.height / 2);
    windowCalls.length = 0; await press(x, y, { move: 5 }); await wait(60); await press(x + 5, y); await wait(20); out.gestures.jitter = windowCalls.slice(); }
  windowCalls.length = 0; await press(...spot(spacer), { move: 12 }); await wait(20);
  out.gestures.drag = windowCalls.slice();
  windowCalls.length = 0; await press(...spot(spacer)); await wait(600); await press(...spot(spacer)); await wait(20);
  out.gestures.slow = windowCalls.slice();
`;

for (const width of [1200, 800, 390]) for (const [name, spec] of [["App Center", APP_CENTER], ["a titled app", ASSISTANT]]) {
  test(`${width} px, ${name}: double-click on the empty bar and on the title maximizes or restores; a drag moves the window`, { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
    {
      const r = await render(browser, { width, height: 760, spec, script: BAR_GESTURES });
      const g = r.gestures;
      assert.deepEqual(g.spacer, ["toggle-maximize"], `${name} at ${width} px: double-click on the empty bar toggles maximize once (${JSON.stringify(g)})`);
      if (g.title) assert.deepEqual(g.title, ["toggle-maximize"], `${name} at ${width} px: double-click on the title toggles maximize (${JSON.stringify(g)})`);
      if (g.identity) assert.deepEqual(g.identity, ["toggle-maximize"], `${name} at ${width} px: double-click on the app's name toggles maximize (${JSON.stringify(g)})`);
      assert.deepEqual(g.control, [], `${name} at ${width} px: presses on a control never move or maximize the window`);
      assert.deepEqual(g.jitter, ["toggle-maximize"], `${name} at ${width} px: a double-click whose first press wobbles 5 px is still a double-click, not a move (${JSON.stringify(g)})`);
      assert.deepEqual(g.drag, ["begin-move"], `${name} at ${width} px: pressing and moving the pointer moves the window`);
      assert.deepEqual(g.slow, [], `${name} at ${width} px: two slow clicks are not a double-click, and a click alone does not move the window`);
    }
  });
}

test("the app's icon and name show at the start of the bar only when they fit, and go before anything else collapses", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  // One browser: the window is resized in the page through each width (a launch per width made
  // this test slow enough to time out on a loaded host).
  const r = await render(browser, { width: 1200, spec: APP_CENTER, appIcon: "appmage-appcenter", script: `
    out.byWidth = {};
    for (const w of [1200, 900, 800, 700, 600, 390]) {
      root.style.setProperty("inline-size", w + "px", "important");
      // Hand the new width to the shell the way its ResizeObserver does: headless Chrome under a
      // virtual-time budget renders frames only now and then, and ResizeObserver callbacks (like
      // requestAnimationFrame) come with frames, so waiting for one is a race on a loaded host.
      adaptiveLayout.applySize(w);
      await wait(50);
      const steps = tb.layout();
      const right = chrome.getBoundingClientRect().right;
      out.byWidth[w] = { steps, size: root.dataset.osSize, rootWidth: Math.round(root.getBoundingClientRect().width), identity: box(".oas-tb-identity"), identityName: document.querySelector(".oas-tb-identity-name")?.textContent || null,
        search: box(".oas-tb-search"), needed: Math.round(tb.needed()), width: Math.round(chrome.getBoundingClientRect().width),
        overflowRight: [...chrome.querySelectorAll("*")].filter((el) => { const b = box(el); return b.shown && b.right > right + 1 && !el.closest(".oas-menu"); }).map((el) => el.className) };
    }
  ` });
  const wide = r.byWidth[1200];
  assert.ok(wide.identity?.shown, "at 1200 px App Center's name is in the bar");
  assert.equal(wide.identityName, "App Center");
  assert.deepEqual(wide.steps, [], "it fits with every item at full size");
  for (const width of [900, 800, 700, 600, 390]) {
    const w = r.byWidth[width];
    if (w.steps.length) {
      assert.equal(w.steps[0], "identity", `at ${width} px the name goes first, before any item collapses: ${w.steps}`);
      assert.ok(!w.identity.shown, `at ${width} px the name is not shown once space is tight`);
    } else assert.ok(w.identity.shown, `at ${width} px nothing collapses, so the name shows`);
    if (w.identity.shown && w.search.shown) assert.ok(w.search.width >= 240, `at ${width} px the name never squeezes the search (${w.search.width} px)`);
    assert.ok(w.needed <= w.width && w.overflowRight.length === 0, `at ${width} px nothing spills: ${w.overflowRight} (${w.needed} > ${w.width}? size ${w.size}, root ${w.rootWidth}, all ${JSON.stringify(Object.entries(r.byWidth).map(([k, v]) => [k, v.size, v.rootWidth]))})`);
  }
  assert.equal(r.byWidth[390].size, "phone");
});

test("menus open as a dropdown under their button and stay inside the window: they shift at the edge, flip up and scroll", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 390, height: 600, spec: APP_CENTER, script: `
    document.querySelector(".oas-tb-account").click(); await wait(20);
    out.account = placed(".oas-tb-account");
    key("Escape"); await wait(20);
    const tall = document.createElement("div"); tall.className = "oas-menu oas-tb-popover";
    for (let i = 0; i < 40; i++) { const row = document.createElement("button"); row.className = "oas-menu-item"; row.textContent = "Row " + i; tall.append(row); }
    const low = document.createElement("button"); low.textContent = "low"; low.style.cssText = "position:absolute;inset-block-end:40px;inset-inline-start:300px";
    root.append(low); chrome.append(tall);
    out.flip = placeMenu(tall, low);
    const menuBox = tall.getBoundingClientRect(), win = root.getBoundingClientRect();
    out.flipBox = { top: Math.round(menuBox.top), bottom: Math.round(menuBox.bottom), right: Math.round(menuBox.right), winTop: Math.round(win.top), winRight: Math.round(win.right), lowTop: Math.round(low.getBoundingClientRect().top), scrolls: tall.scrollHeight > tall.clientHeight };
  ` });
  assert.ok(r.account.under && r.account.inside, `the account menu drops under the avatar and shifts to stay inside the window: ${JSON.stringify(r.account)}`);
  assert.equal(r.flip.placement, "above", "with more room above, a menu flips up");
  assert.ok(r.flipBox.bottom <= r.flipBox.lowTop && r.flipBox.top >= r.flipBox.winTop + 7, `it ends above its button and starts inside the window: ${JSON.stringify(r.flipBox)}`);
  assert.ok(r.flipBox.right <= r.flipBox.winRight - 7, "it shifts left to stay inside");
  assert.ok(r.flipBox.scrolls, "a menu taller than the room it has scrolls");
});

// Every control a person sees in the bar, as boxes; no two may intersect and none may leave the bar
// (Settings' search ran under the administrator lock at phone width).
const OVERLAPS = `
  const overlaps = () => {
    const bar = chrome.getBoundingClientRect();
    const nodes = [...chrome.querySelectorAll(".oas-menu-button, .oas-tb-item, .oas-tb-search, .oas-tb-segmented, .oas-tb-title, .otc-button, .oas-tb-identity")]
      .filter((el) => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el); return b.width > 0 && s.display !== "none" && s.visibility !== "hidden" && !el.closest("[hidden], .oas-menu"); });
    const name = (el) => el.getAttribute("aria-label") || el.className;
    const out = [];
    for (const el of nodes) { const b = el.getBoundingClientRect(); if (b.left < bar.left - 0.5 || b.right > bar.right + 0.5) out.push("outside:" + name(el)); }
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j];
      if (a.contains(b) || b.contains(a)) continue;
      const p = a.getBoundingClientRect(), q = b.getBoundingClientRect();
      const x = Math.min(p.right, q.right) - Math.max(p.left, q.left);
      if (x > 0.5 && Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 0.5) out.push(name(a) + " x " + name(b) + " (" + Math.round(x) + " px)");
    }
    return out;
  };
`;

test("Settings at 1200 px and 400 px: search, Apply and the administrator lock never overlap; at 400 px the search is an icon", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 1200, spec: SETTINGS, script: `${OVERLAPS}
    out.byWidth = {};
    for (const w of [1200, 900, 700, 600, 520, 400, 360, 320]) {
      root.style.setProperty("inline-size", w + "px", "important");
      adaptiveLayout.applySize(w);
      await wait(50);
      const steps = tb.layout();
      out.byWidth[w] = { steps, size: root.dataset.osSize, overlaps: overlaps(), needed: Math.round(tb.needed()), width: Math.round(chrome.getBoundingClientRect().width),
        search: box(".oas-tb-search"), searchToggle: box(".oas-tb-search-toggle"), admin: box('[data-tb-item="settings.admin"]'), apply: box('[data-tb-item="settings.apply"]'),
        title: box(".oas-tb-title-host"), spacer: box(".oas-drag-surface") };
    }
  ` });
  for (const [width, w] of Object.entries(r.byWidth)) {
    assert.deepEqual(w.overlaps, [], `at ${width} px nothing overlaps (steps ${w.steps}, needed ${w.needed} of ${w.width})`);
    assert.ok(w.needed <= w.width, `at ${width} px the bar fits (${w.needed} > ${w.width}?)`);
    if (w.search.shown) assert.ok(w.search.width >= 140, `at ${width} px a visible search keeps its 140 px minimum (${w.search.width})`);
    assert.ok(w.admin.shown || w.steps.includes("overflow:settings.admin"), `at ${width} px the lock is in the bar or in ⋯`);
    if (w.size === "phone") assert.ok(w.title.width >= 64, `at ${width} px the title keeps 64 px of drag area (${w.title.width})`);
    else assert.ok(w.spacer.width >= Math.max(96, Math.round(Number(width) * 0.1)) - 1, `at ${width} px the drag reserve holds (${w.spacer.width})`);
  }
  const wide = r.byWidth[1200];
  assert.deepEqual(wide.steps, [], "nothing collapses at 1200 px");
  assert.ok(wide.search.shown && !wide.searchToggle.shown && wide.admin.shown && wide.apply.shown);
  const phone = r.byWidth[400];
  assert.equal(phone.size, "phone");
  assert.ok(!phone.search.shown && phone.searchToggle.shown, `at 400 px the search is an icon (${phone.steps})`);
  assert.ok(phone.admin.shown, "at 400 px the lock still fits beside the search icon");
});

test("fractional display scale: a wide Settings bar keeps search and the lock (1 px rounding is not a spill)", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  // On a fresh install at 1.058 scale a 1018 px Settings window put its search and
  // the administrator lock into ⋯. WebKit rounds scrollWidth up and clientWidth down there, so three
  // slots each "spilled" 1 px and a bar that fitted read as 3 px too wide. Headless Chrome does not
  // round that way, so the page reproduces WebKit's +1 px for every bar slot.
  const r = await render(browser, { width: 1018, spec: SETTINGS, script: `
    const real = Object.getOwnPropertyDescriptor(Element.prototype, "scrollWidth");
    Object.defineProperty(Element.prototype, "scrollWidth", { configurable: true, get() {
      const width = real.get.call(this);
      return this.parentElement === chrome && width > 0 ? Math.max(width, this.clientWidth + 1) : width;
    } });
    root.style.setProperty("inline-size", "1018px", "important");
    adaptiveLayout.applySize(1018);
    await wait(50);
    out.steps = tb.layout();
    Object.defineProperty(Element.prototype, "scrollWidth", real);
  ` });
  assert.deepEqual(r.steps, [], `nothing collapses in a 1018 px Settings bar when slots round up 1 px (${r.steps})`);
});

test("a bar whose width is a fraction of a pixel under the next whole number keeps every control (LIVE-27)", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  // WebKit at a fractional scale: the 1100 px window's bar is 1099.7 px, clientWidth says 1099 and scrollWidth rounds up.
  const r = await render(browser, { width: 1100, spec: SETTINGS, script: `
    const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollWidth"), client = Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth");
    Object.defineProperty(Element.prototype, "clientWidth", { configurable: true, get() { return Math.floor(this.getBoundingClientRect().width); } });
    Object.defineProperty(Element.prototype, "scrollWidth", { configurable: true, get() { const width = scroll.get.call(this); return width > 0 ? Math.max(width, this.clientWidth + 2) : width; } });
    root.style.setProperty("inline-size", "1099.7px", "important");
    adaptiveLayout.applySize(1099.7);
    await wait(50);
    out.steps = tb.layout();
    Object.defineProperty(Element.prototype, "scrollWidth", scroll); Object.defineProperty(Element.prototype, "clientWidth", client);
  ` });
  assert.deepEqual(r.steps, [], `nothing collapses (${r.steps})`);
});

test("the search box shows a search that comes from elsewhere, also with the focus in it; the words being typed stay as typed", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 1200, height: 760, spec: APP_CENTER, script: `
    const input = document.querySelector(".oas-tb-search-input"), changed = () => listeners.forEach((fn) => fn()), type = (text) => { input.value = text; input.dispatchEvent(new Event("input", { bubbles: true })); };
    input.focus(); type("text ed"); await wait(400);
    state.query = "text editor"; changed(); await wait(30);
    out.assistant = { shown: tb.shownValue("appcenter.search.set"), focused: document.activeElement === input };
    // The app cuts the space off; the next word is still to come.
    const plain = host.titlebarCommand; host.titlebarCommand = async (id, value) => { state.query = value.query.trim(); changed(); await wait(100); return { ok: true }; };
    type("tea "); await wait(600); changed(); await wait(30);
    out.typing = input.value;
    // An answer to the words before comes while the person types on.
    type("tea p"); await wait(300); type("tea po"); await wait(120); changed();
    out.typedOn = input.value;
    await wait(500); host.titlebarCommand = plain;
    state.query = ""; changed(); await wait(30);
    out.cleared = input.value;
    // The Assistant searches while the person's own search still runs.
    host.titlebarCommand = async (id, value) => { state.query = value.query; changed(); await wait(200); return { ok: true }; };
    type("tea"); await wait(320); state.query = "text editor"; changed();
    out.meanwhile = input.value; await wait(300);
    out.after = input.value;
    // A search that the app refuses: the person's words stay, whatever is read again.
    host.titlebarCommand = async () => { throw new Error("refused"); };
    type("text editors"); await wait(400); changed(); await wait(30);
    out.refused = input.value;
    // Apps that keep the words in another form: at once, or only when their search is over.
    out.forms = [];
    for (const late of [false, true]) for (const words of ["Chro", " Chrome", "CHROME"]) {
      host.titlebarCommand = async (id, value) => { if (late) await wait(80); state.query = value.query.trim().toLowerCase(); changed(); if (!late) await wait(80); return { ok: true }; };
      type(words); await wait(500); changed(); await wait(30);
      out.forms.push(input.value);
    }
    // The same words again leave the app's value as it was; the Assistant's text after that is still news.
    host.titlebarCommand = async (id, value) => { state.query = value.query.trim().toLowerCase(); changed(); await wait(200); return { ok: true }; };
    type("Chrome"); await wait(320); state.query = "firefox"; changed(); await wait(300);
    out.afterForms = input.value;
    host.titlebarCommand = plain;
  ` });
  assert.deepEqual(r.assistant, { shown: "text editor", focused: true });
  assert.equal(r.typing, "tea ");
  assert.equal(r.typedOn, "tea po");
  assert.equal(r.cleared, "");
  assert.deepEqual([r.meanwhile, r.after], ["tea", "text editor"]);
  assert.equal(r.refused, "text editors");
  assert.deepEqual(r.forms, ["Chro", " Chrome", "CHROME", "Chro", " Chrome", "CHROME"]);
  assert.equal(r.afterForms, "firefox");
});

test("the bar's room is its exact width", async () => {
  const { AppTitlebar } = await import("../src/client/components/app-shell/TitlebarSlots.js");
  const prior = globalThis.getComputedStyle;
  const child = (width) => ({ getBoundingClientRect: () => ({ width }), scrollWidth: Math.ceil(width) + 1, clientWidth: Math.floor(width) });
  const chrome = { clientWidth: 1099, getBoundingClientRect: () => ({ width: 1099.7 }), children: [child(26), child(120.4), child(953.3)] };
  globalThis.getComputedStyle = () => ({ position: "static", display: "flex" });
  try {
    const bar = Object.assign(Object.create(AppTitlebar.prototype), { chrome });
    assert.equal(bar.fits(), true);
    chrome.children.push(child(40));
    assert.equal(bar.fits(), false, "what does not fit is still seen");
  } finally { globalThis.getComputedStyle = prior; }
});

test("collapsed search: the icon opens it over the bar, focused; Escape, the close button and an empty blur close it; a query leaves a mark on the icon", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 400, height: 760, spec: SETTINGS, script: `${OVERLAPS}
    const open = () => root.hasAttribute("data-tb-search-open");
    const toggle = document.querySelector(".oas-tb-search-toggle");
    const input = document.querySelector(".oas-tb-search-input");
    const bar = chrome.getBoundingClientRect(), controls = document.querySelector(".oas-window-controls").getBoundingClientRect();
    toggle.click(); await wait(30);
    const s = document.querySelector(".oas-tb-search").getBoundingClientRect();
    out.opened = { open: open(), focus: document.activeElement.className, left: Math.round(s.left - bar.left), gapToClose: Math.round(controls.left - s.right),
      close: box(".oas-tb-search-close"), covered: [...chrome.querySelectorAll(".oas-tb-title, [data-tb-item='settings.admin'] button, .oas-tb-more")].map((el) => getComputedStyle(el).visibility), closeVisible: box(".otc-close").shown };
    input.blur(); await wait(30);
    out.emptyBlur = { open: open() };
    toggle.click(); await wait(30);
    key("Escape"); await wait(30);
    out.escape = { open: open(), focus: document.activeElement.className };
    toggle.click(); await wait(30);
    input.value = "wi"; input.dispatchEvent(new Event("input", { bubbles: true })); await wait(400);
    out.typed = calls.filter((c) => c[0] === "settings.search.set").at(-1);
    input.blur(); await wait(30);
    out.fullBlur = { open: open() };
    document.querySelector(".oas-tb-search-close").click(); await wait(30);
    out.closed = { open: open(), focus: document.activeElement.className, mark: toggle.hasAttribute("data-tb-query"), label: toggle.getAttribute("aria-label"), overlaps: overlaps() };
    key("f", { ctrlKey: true }); await wait(30);
    out.ctrlF = { open: open(), focus: document.activeElement.className, value: input.value };
    input.value = ""; input.dispatchEvent(new Event("input", { bubbles: true })); await wait(400);
    key("Escape"); await wait(30);
    out.cleared = { open: open(), mark: toggle.hasAttribute("data-tb-query") };
    document.querySelector('[data-tb-item="settings.admin"] button').click(); await wait(30);
    out.admin = calls.at(-1);
  ` });
  assert.equal(r.opened.open, true, "the icon opens the search over the bar");
  assert.equal(r.opened.focus, "oas-tb-search-input", "focus moves into the field");
  assert.ok(r.opened.left <= 8 && r.opened.gapToClose >= 0 && r.opened.gapToClose <= 8, `the open search spans the bar up to the window buttons: ${JSON.stringify(r.opened)}`);
  assert.ok(r.opened.close.shown && r.opened.close.width >= 40, "a 40 px close button sits at its start on a phone");
  assert.ok(r.opened.covered.every((v) => v === "hidden"), `the items under the open search are hidden, not drawn through it: ${r.opened.covered}`);
  assert.ok(r.opened.closeVisible, "the window's Close button stays reachable");
  assert.equal(r.emptyBlur.open, false, "leaving an empty search closes it");
  assert.deepEqual(r.escape, { open: false, focus: "oas-tb-item oas-tb-search-toggle" }, "Escape closes it and focus returns to the icon");
  assert.deepEqual(r.typed, ["settings.search.set", { query: "wi" }], "typing runs the app's own search command");
  assert.equal(r.fullBlur.open, true, "a search with a query stays open on blur");
  assert.equal(r.closed.open, false, "the close button closes it");
  assert.equal(r.closed.focus, "oas-tb-item oas-tb-search-toggle");
  assert.equal(r.closed.mark, true, "a closed search with a query keeps a mark on its icon");
  assert.match(r.closed.label, /wi/u, "the icon names the query it still filters by");
  assert.deepEqual(r.closed.overlaps, []);
  assert.deepEqual(r.ctrlF, { open: true, focus: "oas-tb-search-input", value: "wi" }, "Ctrl+F reopens it with the query kept");
  assert.deepEqual(r.cleared, { open: false, mark: false }, "an emptied search loses the mark");
  assert.deepEqual(r.admin, ["admin"], "the lock still runs its human-only action, never a command");
});

// Phase 3 needs (item lists): a toggle that sends the state it turns to, a bare-value
// command, an input read at click time, and a menu whose rows come from live data with a check.
const DYNAMIC = `{
  title: { text: () => "Demo" },
  center: { id: "demo.filter.set", kind: "search", command: "demo.filter.set", param: "query", placeholder: "Search", input: () => ({ view: state.demoView }) },
  trailing: [
    { id: "demo.scientific", kind: "toggle", command: "demo.scientific.set", param: "enabled", bare: true, icon: "calculator", label: "Scientific Mode", pressed: () => state.sci },
    { id: "demo.view", kind: "menu", icon: "calendar3", label: () => "View: " + state.demoView,
      items: () => ["month", "week"].map((v) => ({ id: v, command: "demo.view.set", input: { view: v }, label: v, checked: () => state.demoView === v })) }
  ]
}`;

test("toggle with param sends its next state, bare commands get the value, inputs are read at click time, menus list live rows", { skip, timeout: BROWSER_TEST_TIMEOUT }, async () => {
  const r = await render(browser, { width: 1200, spec: DYNAMIC, script: `
    state.sci = false; state.demoView = "week"; tb.sync();
    const toggle = document.querySelector('[data-tb-item="demo.scientific"] button');
    toggle.click(); await wait(30);
    state.sci = true; tb.sync();
    toggle.click(); await wait(30);
    out.toggleCalls = calls.filter((c) => c[0] === "demo.scientific.set");
    state.demoView = "month";
    const input = document.querySelector(".oas-tb-search-input");
    input.value = "x"; input.dispatchEvent(new Event("input", { bubbles: true })); await wait(400);
    out.filterCall = calls.filter((c) => c[0] === "demo.filter.set").at(-1);
    document.querySelector('[data-tb-item="demo.view"] button').click(); await wait(20);
    out.viewRows = [...document.querySelectorAll(".oas-tb-popover [role=menuitemradio]")].map((e) => e.textContent.trim() + ":" + e.getAttribute("aria-checked"));
    document.querySelectorAll(".oas-tb-popover [role=menuitemradio]")[1].click(); await wait(30);
    out.viewCall = calls.at(-1);
    out.clicks = titlebarClicks(${DYNAMIC});
  ` });
  assert.deepEqual(r.toggleCalls, [["demo.scientific.set", true], ["demo.scientific.set", false]], "the toggle sends the state it turns to, as a bare value");
  assert.deepEqual(r.filterCall, ["demo.filter.set", { view: "month", query: "x" }], "a function input is read at click time");
  assert.deepEqual(r.viewRows, ["month:true", "week:false"], "a menu lists rows from live data, the current one checked");
  assert.deepEqual(r.viewCall, ["demo.view.set", { view: "week" }]);
  assert.deepEqual(r.clicks.map((c) => [c.item, c.command, c.payload]), [
    ["demo.filter.set", "demo.filter.set", { view: "month", query: "probe" }],
    ["demo.scientific", "demo.scientific.set", false],
    ["demo.view/month", "demo.view.set", { view: "month" }],
    ["demo.view/week", "demo.view.set", { view: "week" }]
  ], "titlebarClicks lists what each click sends (the toggle's next state from pressed())");
});
