// A narrow (phone-width) Assistant window clipped the "Say hello" welcome.
// Lays the real welcome (AgentMessageTimeline._buildEmptyState), a chat row and the composer row
// out in headless Chrome with the app's shipped styles at 320, 360, 480 and 600 px, and checks that
// nothing leaves the window, text wraps, the starters stack, and every control is at least 40 px.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome } from "../../system-ui-server/tests/helpers/titlebar-layout.js";
import { browserFonts } from "../../../../../scripts/lib/test-browser-fonts.mjs";

const exec = promisify(execFile);
const ASSETS = new URL("../../system-ui-server/src/client/assets/", import.meta.url).pathname;
const WIDTHS = [320, 360, 480, 600];
const SECURITY = new URL("../../system-ui-server/src/client/core/Security.js", import.meta.url).pathname; // the escape helper it imports
const KEYS = new URL("../../system-ui-server/src/client/core/TextFieldKeys.js", import.meta.url).pathname;
const CONTROL_BOX = new URL("../src/client/components/AgentControlBox.js", import.meta.url).pathname;

async function loadStyles() {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  globalThis.window ??= new EventTarget();
  try {
    const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
    const { AgentControlBox } = await import("../src/client/components/AgentControlBox.js");
    return `${OsAgentApp.styles}\n${AgentControlBox.styles}`;
  } finally { globalThis.window = oldWindow; globalThis.document = oldDocument; }
}

/** The welcome exactly as the timeline builds it, as HTML. */
async function welcomeHtml() {
  const { AgentMessageTimeline } = await import("../src/client/components/AgentMessageTimeline.js");
  const oldDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ className: "", innerHTML: "", querySelectorAll: () => [] }) };
  try {
    const timeline = Object.create(AgentMessageTimeline.prototype);
    timeline.host = { t: (s, vars) => String(s).replace(/\{\{(\w+)\}\}/gu, (_, k) => vars?.[k] ?? "") };
    timeline.callbacks = {};
    const el = timeline._buildEmptyState({ agentName: "Assistant" });
    return `<div class="${el.className}">${el.innerHTML}</div>`;
  } finally { globalThis.document = oldDocument; }
}

// The composer's DOM as AgentComposer.mount + OsAgentApp (toolSlot) build it; the page mounts the
// real AgentControlBox into the slot, so its own ResizeObserver compacts it as in the app.
const COMPOSER = `<div class="aga-composer"><div class="aga-composer-container">
  <textarea class="aga-input" rows="1" placeholder="Message Assistant"></textarea>
  <div class="aga-composer-actions">
    <button type="button" class="aga-attach-btn"><i class="bi bi-paperclip"></i></button>
    <div class="aga-composer-controls"></div>
    <div class="aga-composer-actions-end">
      <button type="button" class="aga-voicemode-btn"><i class="bi bi-soundwave"></i></button>
      <button type="button" class="aga-mic-btn"><i class="bi bi-mic-fill"></i></button>
      <button type="button" class="aga-send-btn"><i class="bi bi-send-fill"></i></button>
    </div></div></div></div>`;

const CHAT = `<div class="aga-row user"><div class="aga-col"><div class="aga-bubble user">Summarize https://example.com/a/very/long/path/that/never/breaks/naturally/at/all/in/a/narrow/window please</div></div></div>
  <div class="aga-row assistant"><div class="aga-col"><div class="aga-bubble assistant"><p>Here it is.</p><pre><code>const aVeryLongLineOfCode = someFunction(withMany, argumentsThatDoNot, fitOnAPhoneScreen);</code></pre></div></div></div>`;

const SDK = `data:text/javascript,${encodeURIComponent(`export * from "file://${SECURITY}"; export * from "file://${KEYS}";`)}`; // the two parts of the kit the control box uses

function page({ styles, body, width }) {
  const link = (file) => `<link rel="stylesheet" href="file://${join(ASSETS, file)}">`;
  return `<!doctype html><html data-bs-theme="dark" data-theme="dark"><head><meta charset="utf-8">${link("framework-tokens.css")}${link("themes.css")}${link("bootstrap-icons.css")}${link("framework-base.css")}${link("theme-ux.css")}<style>${styles}</style><style>
    html, body { margin: 0; } *, *::before, *::after { box-sizing: border-box; transition: none !important; animation: none !important; } /* Bootstrap reboot, as in the app */
    .bi { display: inline-block; min-inline-size: 16px; }
    #frame { inline-size: ${width}px; block-size: 760px; display: flex; }
  </style></head><body><div id="frame"><div class="aga-host"><div class="aga-main">${body}</div></div></div><pre id="out"></pre>
  <script type="importmap">{"imports":{"@appmage/app-sdk":"${SDK}"}}</script>
  <script type="module">
    import { AgentControlBox } from "file://${CONTROL_BOX}";
    const box = new AgentControlBox({ t: (s) => s, rpc: async () => ({}), threadId: "t" });
    box.mount(document.querySelector(".aga-composer-controls"));
    box.element.hidden = false;
    box.trigger.innerHTML = '<span class="agc-icon"><i class="bi bi-stars"></i></span><span class="agc-model">Claude Haiku 5.5</span><span class="agc-sep"></span><span class="agc-perm"><i class="bi bi-shield-check"></i><span class="agc-perm-text">Ask first</span></span><i class="bi bi-chevron-expand agc-chev"></i>';
    setTimeout(() => {
      const host = document.querySelector(".aga-host"), hb = host.getBoundingClientRect();
      const name = (el) => el.tagName.toLowerCase() + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/).join(".") : "");
      // A code block or a wide table scrolls sideways on its own; nothing else may.
      const inScroller = (el) => Boolean(el.parentElement?.closest("pre, table"));
      const outside = [], clipped = [], small = [];
      for (const el of host.querySelectorAll("*")) {
        const cs = getComputedStyle(el), b = el.getBoundingClientRect();
        if (cs.display === "none" || (b.width === 0 && b.height === 0)) continue;
        if ((b.left < hb.left - 0.5 || b.right > hb.right + 0.5) && !inScroller(el)) outside.push(name(el));
        if (cs.overflowX === "hidden" && cs.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1) clipped.push(name(el));
        if (el.tagName === "BUTTON" && (b.width < 39.5 || b.height < 39.5)) small.push(name(el) + " " + Math.round(b.width) + "x" + Math.round(b.height));
      }
      const box = (s) => { const e = host.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width, height: b.height }; };
      const starters = [...host.querySelectorAll(".aga-starter")].map((e) => Math.round(e.getBoundingClientRect().left));
      const pane = host.querySelector(".aga-messages");
      if (pane && pane.scrollWidth > pane.clientWidth + 1) outside.push("aga-messages scrolls sideways " + pane.scrollWidth + ">" + pane.clientWidth);
      document.getElementById("out").textContent = JSON.stringify({ outside, clipped, small, empty: box(".aga-empty"), title: box(".aga-empty-title"), starterColumns: new Set(starters).size });
    }, 200);
  </script></body></html>`;
}

async function measure(browser, html, width, work) {
  const file = join(work, `w${width}.html`);
  await writeFile(file, html);
  const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", "--allow-file-access-from-files",
    `--user-data-dir=${join(work, "profile")}`, "--window-size=1000,900", "--virtual-time-budget=5000", "--dump-dom", `file://${file}`];
  const { stdout } = await exec(browser, args, { env: await browserFonts(work), timeout: 60_000, maxBuffer: 8 << 20 });
  const json = stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/u)?.[1] ?? "";
  if (!json) throw new Error(`headless Chrome gave no result at ${width} px`);
  return JSON.parse(json.replace(/&quot;/gu, '"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
}

const chrome = await findChrome();
test("the welcome, a chat and the composer fit a narrow Assistant window", { skip: !chrome && "no headless Chrome", timeout: 120_000 }, async () => {
  const styles = await loadStyles();
  const welcome = await welcomeHtml();
  const work = await mkdtemp(join(tmpdir(), "agent-narrow-"));
  try {
    for (const width of WIDTHS) {
      const empty = await measure(chrome, page({ styles, width, body: `<div class="aga-messages">${welcome}</div>${COMPOSER}` }), width, work);
      assert.deepEqual(empty.outside, [], `${width} px: nothing leaves the window: ${JSON.stringify(empty)}`);
      assert.deepEqual(empty.clipped, [], `${width} px: no text is cut off: ${JSON.stringify(empty)}`);
      assert.deepEqual(empty.small, [], `${width} px: every control is at least 40 px: ${JSON.stringify(empty)}`);
      assert.ok(empty.empty.width <= width, `${width} px: the welcome is ${empty.empty.width} px wide`);
      if (width < 440) assert.equal(empty.starterColumns, 1, `${width} px: the starters stack in one column`);
      const chat = await measure(chrome, page({ styles, width, body: `<div class="aga-messages">${CHAT}</div>${COMPOSER}` }), width, work);
      assert.deepEqual(chat.outside, [], `${width} px: a long link and a code line stay inside: ${JSON.stringify(chat)}`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
