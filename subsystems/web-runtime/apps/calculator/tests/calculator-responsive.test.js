// The Calculator lays out properly in every mode and at every window size, and its
// history tape is usable. A real browser lays out the calculator (the shipped framework-base.css
// and the component's own styles) inside a host of each size and reports where every part lands.
// The window size follows the mode until the person resizes it (CalculatorWindowSizer).
// Needs a headless Chrome/Chromium on the host; the browser tests skip (with a note) without one.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm, access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalculatorWindowSizer, calculatorWindowSize, CALCULATOR_MODE_SIZES } from "../src/client/CalculatorWindowSize.js";
import { browserFonts } from "../../../../../scripts/lib/test-browser-fonts.mjs";

const exec = promisify(execFile);
const COMPONENT = new URL("../src/client/components/OsCalculatorApp.js", import.meta.url);
const BASE_CSS = new URL("../../system-ui-server/src/client/assets/framework-base.css", import.meta.url);
const BROWSERS = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

async function findBrowser() {
  for (const path of BROWSERS) { try { await access(path); return path; } catch { /* next */ } }
  return null;
}

async function componentCss() {
  const source = await readFile(COMPONENT, "utf8");
  const start = source.indexOf("static styles = `") + "static styles = `".length;
  return source.slice(start, source.indexOf("`;", start)).replace("${OsAppShellBase.styles}", "");
}

// As rendered: every key takes one cell.
const keys = (n, cls) => Array.from({ length: n }, (_, i) => `<button class="osa-calc-btn ${cls}">${i}</button>`).join("");

async function fixture({ width, height, scientific, history }) {
  const [base, css] = await Promise.all([readFile(BASE_CSS, "utf8"), componentCss()]);
  return `<!doctype html><html><head><meta charset="utf-8"><style>${base}</style><style>${css}
    html, body { margin: 0; }
    *, *::before, *::after { transition: none !important; }
    #win { inline-size: ${width}px; block-size: ${height}px; display: flex; }
  </style></head><body><div id="win">
  <div class="osa-calc-host">
    <div class="osa-calc-main">
      <div class="osa-calc-display-panel"><div class="osa-calc-formula">12+30 =</div><div class="osa-calc-input">42</div></div>
      <div class="osa-calc-keypad-wrapper">
        <div class="osa-calc-sci-grid${scientific ? " active" : ""}">${keys(12, "sci")}</div>
        <div class="osa-calc-grid">${keys(20, "")}</div>
      </div>
    </div>
    <div class="osa-calc-history${history ? " active" : ""}">
      <div class="osa-calc-history-header">History<div class="osa-calc-history-actions"><button class="osa-calc-history-clear-btn">Clear</button><button class="osa-calc-history-close">×</button></div></div>
      <div class="osa-calc-history-list">
        <div class="osa-calc-history-item"><span class="osa-calc-history-item-formula">2+3 =</span><span class="osa-calc-history-item-result">5</span></div>
        <div class="osa-calc-history-item"><span class="osa-calc-history-item-formula">6×7 =</span><span class="osa-calc-history-item-result">42</span></div>
        <div class="osa-calc-history-item"><span class="osa-calc-history-item-formula">√(144) =</span><span class="osa-calc-history-item-result">12</span></div>
      </div>
    </div>
  </div></div>
  <pre id="out"></pre>
  <script>
    const box = (el) => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), width: Math.round(b.width), height: Math.round(b.height),
        shown: s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0 && b.width > 0 && b.height > 0 }; };
    setTimeout(() => {
      const host = box(document.querySelector(".osa-calc-host"));
      const buttons = [...document.querySelectorAll(".osa-calc-grid .osa-calc-btn, .osa-calc-sci-grid.active .osa-calc-btn")].map(box);
      const items = [...document.querySelectorAll(".osa-calc-history-item")].map(box);
      const sciEl = document.querySelector(".osa-calc-sci-grid");
      document.getElementById("out").textContent = JSON.stringify({
        host, main: box(document.querySelector(".osa-calc-main")), sci: box(sciEl), grid: box(document.querySelector(".osa-calc-grid")),
        sciColumns: getComputedStyle(sciEl).gridTemplateColumns.split(" ").length,
        tape: box(document.querySelector(".osa-calc-history")), tapeAbsolute: getComputedStyle(document.querySelector(".osa-calc-history")).position === "absolute",
        close: box(document.querySelector(".osa-calc-history-close")), items,
        overflowsWindow: host.right > ${width} + 1 || host.bottom > ${height} + 1,
        outside: buttons.filter((b) => b.left < host.left - 1 || b.right > host.right + 1 || b.top < host.top - 1 || b.bottom > host.bottom + 1).length,
        smallest: Math.min(...buttons.map((b) => Math.min(b.width, b.height))), buttons: buttons.length });
    }, 200);
  </script></body></html>`;
}

async function render(browser, options) {
  const dir = await mkdtemp(join(tmpdir(), "calc-"));
  try {
    const file = join(dir, "calc.html");
    await writeFile(file, await fixture(options));
    const { stdout } = await exec(browser, ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", `--user-data-dir=${join(dir, "profile")}`,
      "--window-size=1200,900", "--virtual-time-budget=5000", "--dump-dom", `file://${file}`], { env: await browserFonts(dir), timeout: 60_000, maxBuffer: 8 << 20 });
    const json = stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/u)?.[1] ?? "";
    return JSON.parse(json.replace(/&quot;/gu, '"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const browser = await findBrowser();
const skip = !browser && "no headless Chrome/Chromium on this host";

test("history tape in a compact window: a full-height drawer with every entry readable, and a close button", { skip }, async () => {
  const r = await render(browser, { width: 360, height: 560, scientific: false, history: true });
  assert.ok(r.tape.shown && r.tapeAbsolute, "the tape opens over the calculator");
  assert.ok(r.tape.height >= r.host.height - 24, `the tape fills the window's height, not its content's (${r.tape.height} of ${r.host.height})`);
  assert.ok(r.tape.left >= r.host.left && r.tape.right <= r.host.right, "the tape stays inside the window");
  assert.ok(r.items.every((item) => item.shown && item.bottom <= r.tape.bottom && item.height >= 20), "every entry is on screen and readable");
  assert.ok(r.close.shown, "the drawer has its own close button");
  assert.ok(!r.overflowsWindow, "the calculator fits its window");
});

test("standard mode beside an open tape when there is room", { skip }, async () => {
  const r = await render(browser, { ...calculatorWindowSize({ scientific: false, history: true }), scientific: false, history: true });
  assert.ok(r.tape.shown && !r.tapeAbsolute, "the tape sits beside the calculator");
  assert.ok(r.tape.left >= r.main.right, "the tape does not cover the keypad");
  assert.ok(!r.close.shown, "no drawer close button beside");
  assert.equal(r.outside, 0, "every key inside the window");
});

test("scientific in a narrow window folds the function keys above the keypad", { skip }, async () => {
  const r = await render(browser, { width: 360, height: 580, scientific: true, history: false });
  assert.equal(r.sciColumns, 6, "two rows of six function keys");
  assert.ok(r.sci.bottom <= r.grid.top + 1, "function keys above the keypad");
  assert.equal(r.outside, 0, "every key inside the window");
  assert.ok(!r.overflowsWindow, "the calculator fits its window");
  assert.ok(r.smallest >= 28, `keys stay tappable (${r.smallest} px)`);
});

test("scientific at its own size: function keys in a column beside the keypad", { skip }, async () => {
  const r = await render(browser, { ...calculatorWindowSize({ scientific: true }), scientific: true, history: false });
  assert.ok(r.sci.right <= r.grid.left + 1 && r.sciColumns === 3, "function keys in a column beside the keypad");
  assert.equal(r.outside, 0);
});

test("scientific with the tape at their size: the tape beside both", { skip }, async () => {
  const r = await render(browser, { ...calculatorWindowSize({ scientific: true, history: true }), scientific: true, history: true });
  assert.ok(!r.tapeAbsolute && r.tape.left >= r.main.right, "tape beside the scientific calculator");
  assert.equal(r.outside, 0);
});

test("scientific with the tape in a window too narrow for both: the tape becomes a full-height drawer", { skip }, async () => {
  const r = await render(browser, { width: 700, height: 580, scientific: true, history: true });
  assert.ok(r.tapeAbsolute && r.tape.height >= r.host.height - 24);
});

for (const scientific of [false, true]) {
  test(`a short window keeps every key on screen (${scientific ? "scientific" : "standard"})`, { skip }, async () => {
    const r = await render(browser, { width: scientific ? 600 : 360, height: 360, scientific, history: false });
    assert.equal(r.outside, 0, "no key below the window");
    assert.ok(!r.overflowsWindow, "the calculator fits its window");
    assert.equal(r.buttons, scientific ? 32 : 20);   // 20 standard keys, 12 scientific (Sci and Hist are in the title bar)
  });
}

test("window size follows the mode until the person resizes it", () => {
  const asked = [];
  let size = { ...CALCULATOR_MODE_SIZES.standard };
  const sizer = new CalculatorWindowSizer({ request: (width, height) => { asked.push([width, height]); size = { width, height }; return true; }, current: () => size });
  assert.deepEqual(sizer.fit({ scientific: true, history: false }), { width: 600, height: 580 });
  assert.deepEqual(sizer.fit({ scientific: true, history: true }), { width: 880, height: 580 });
  assert.deepEqual(sizer.fit({ scientific: false, history: false }), { width: 360, height: 580 });
  size = { width: 700, height: 800 }; // the person drags the window bigger
  assert.equal(sizer.fit({ scientific: true, history: false }), null, "a window the person sized stays put");
  size = { width: 360, height: 580 };
  assert.equal(sizer.fit({ scientific: true, history: false }), null, "and stays theirs");
  assert.equal(asked.length, 3);
});

test("a window that opened at a remembered size, maximized, or before layout is not resized", () => {
  const remembered = new CalculatorWindowSizer({ request: () => true, current: () => ({ width: 900, height: 700 }) });
  assert.equal(remembered.fit({ scientific: true }), null);
  const maximized = new CalculatorWindowSizer({ request: () => false, current: () => ({ ...CALCULATOR_MODE_SIZES.standard }) });
  assert.equal(maximized.fit({ scientific: true }), null, "the shell refused (maximized): nothing changes");
  const early = new CalculatorWindowSizer({ request: () => true, current: () => ({ width: 0, height: 0 }) });
  assert.equal(early.fit({ scientific: true }), null);
  assert.ok(early.lastAuto, "an unlaid-out window is decided later, not marked as resized");
});
