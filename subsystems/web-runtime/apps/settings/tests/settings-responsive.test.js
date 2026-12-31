// Every Settings panel works at phone (390 px) and tablet (768 px) widths. A live sweep
// of all 43 panels found the same few shapes running past the window: a setting row whose control
// does not fit beside its label (Appearance, Display, Audio, Default Apps), a card row whose
// actions do not wrap (Online Accounts, My Account) and the Default Apps add row. A real browser
// lays those shapes out with the shipped framework-base.css and the Settings stylesheet, at each
// size class, and checks nothing reaches past the window. The markup is the panels' own: the
// Appearance typography rows and the Default Apps add row are rendered by the real panels.
// Needs a headless Chrome/Chromium on the host; skipped (with a note) when none exists.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm, access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserFonts } from "../../../../../scripts/lib/test-browser-fonts.mjs";

const exec = promisify(execFile);
const SHELL = new URL("../src/client/components/OsSettingsShell.js", import.meta.url);
const APPEARANCE = new URL("../src/client/components/panels/AppearancePanel.js", import.meta.url);
const DEFAULT_APPS = new URL("../src/client/components/panels/DefaultAppsPanel.js", import.meta.url);
const BASE_CSS = new URL("../../system-ui-server/src/client/assets/framework-base.css", import.meta.url);
const BROWSERS = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

async function findBrowser() {
  for (const path of BROWSERS) { try { await access(path); return path; } catch { /* next */ } }
  return null;
}

async function shellCss() {
  const source = await readFile(SHELL, "utf8");
  const start = source.indexOf("OsSettingsShell.styles = `") + "OsSettingsShell.styles = `".length;
  return source.slice(start, source.indexOf("`;", start)).replace(/\$\{[^}]*\}/gu, "");
}

/** A block of a panel's own template: from the first line containing `from` to the end of the
 * enclosing element that line opens, with its `${...}` placeholders filled with sample text. */
async function panelBlock(url, from) {
  const source = await readFile(url, "utf8");
  const start = source.lastIndexOf("<div", source.indexOf(from));
  let depth = 0;
  let i = start;
  for (; i < source.length; i++) {
    if (source.startsWith("<div", i)) depth++;
    else if (source.startsWith("</div>", i) && --depth === 0) break;
  }
  return source.slice(start, i + 6).replace(/\$\{[^{}]*(\{[^{}]*\}[^{}]*)*\}/gu, "Sample text");
}

async function render(browser, { width, size }) {
  const [base, css, typography, addRow, appControls] = await Promise.all([
    readFile(BASE_CSS, "utf8"), shellCss(),
    panelBlock(APPEARANCE, 'id="typography-uiFont"'), panelBlock(DEFAULT_APPS, 'id="new-cat-label"'),
    panelBlock(DEFAULT_APPS, 'class="default-app-controls"')
  ]);
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${base}</style><style>${css}
    html, body { margin: 0; font-family: Inter, sans-serif; } /* the system's font; without a name Chrome takes a narrower one */
    *, *::before, *::after { box-sizing: border-box; transition: none !important; } /* Bootstrap's reboot */
    .oas-root { inline-size: ${width}px; display: block; }
    .settings-content { display: flex; flex-direction: column; padding: 16px; box-sizing: border-box; }
  </style></head><body>
  <section class="oas-root" data-os-size="${size}"><main class="oas-workspace"><section class="settings-content">
    <div class="settings-group glass">
      <div class="settings-row"><span>Interface &amp; Labels</span>${typography}</div>
      <div class="settings-row"><span>Accent colour picker</span><a class="theme-btn theme-btn-secondary" style="display:inline-flex; gap:6px; padding:6px 12px;">Choose a custom accent colour</a></div>
      <div class="settings-row"><span>Refresh rate</span><select class="settings-select form-select" style="max-width: 260px;"><option>59.95 Hz (recommended for this display)</option></select></div>
      <div class="settings-row default-app-row" style="display:flex; align-items:center; justify-content:space-between; padding:12px;">
        <div><div class="default-app-title">Web Browser</div><div class="default-app-mime">text/html</div></div>
        ${appControls}
      </div>
    </div>
    <div class="settings-group glass">${addRow}</div>
    <div class="oa-card" style="display:flex; align-items:center; justify-content:space-between;">
      <div><strong>someone@example.org</strong><div>Mail, calendar and contacts</div></div>
      <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;"><button class="settings-btn">Sync now</button><button class="settings-btn">Manage services</button><button class="settings-btn btn-card-delete-account">Remove account</button></div>
    </div>
  </section></main></section>
  <pre id="out"></pre>
  <script>
    setTimeout(() => {
      const edge = document.querySelector(".oas-root").getBoundingClientRect().right + 1;
      const shown = (el) => { const s = getComputedStyle(el); const b = el.getBoundingClientRect(); return s.display !== "none" && b.width > 0 && b.height > 0; };
      const over = [...document.querySelectorAll(".settings-content *")].filter((el) => shown(el) && el.getBoundingClientRect().right > edge);
      const outermost = over.filter((el) => !over.includes(el.parentElement)).map((el) => el.id || el.className || el.tagName);
      const field = document.querySelector("#typography-uiFont").getBoundingClientRect();
      document.getElementById("out").textContent = JSON.stringify({ outermost, fontFieldWidth: Math.round(field.width) });
    }, 200);
  </script></body></html>`;
  const dir = await mkdtemp(join(tmpdir(), "settings-"));
  try {
    const file = join(dir, "settings.html");
    await writeFile(file, html);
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

test("phone: setting rows, card rows and the add row stay inside the window", { skip }, async () => {
  const r = await render(browser, { width: 390, size: "phone" });
  assert.deepEqual(r.outermost, [], "nothing reaches past the window's edge");
  assert.ok(r.fontFieldWidth >= 120, `a font field stays usable (${r.fontFieldWidth} px)`);
});

test("tablet: the same rows fit beside a narrower sidebar", { skip }, async () => {
  const r = await render(browser, { width: 568, size: "tablet" }); // 768 px window minus the tablet sidebar
  assert.deepEqual(r.outermost, [], "nothing reaches past the content's edge");
});
