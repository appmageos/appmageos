// Media's playback bar at phone and tablet widths. A test found the visualizer
// (oscilloscope) drawn over the play controls in the phone layout. A real browser lays out the
// bar's real markup (MediaPlaybackBar._render) with the shipped framework-base.css and the app's
// styles, inside an app window of each size class, and reports where every part lands.
// Needs a headless Chrome/Chromium on the host; skipped (with a note) when none exists.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm, access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaPlaybackBar } from "../src/client/components/shell/MediaPlaybackBar.js";
import { browserFonts } from "../../../../../scripts/lib/test-browser-fonts.mjs";

const exec = promisify(execFile);
const APP = new URL("../src/client/components/OsMediaApp.js", import.meta.url);
const BASE_CSS = new URL("../../system-ui-server/src/client/assets/framework-base.css", import.meta.url);
const BROWSERS = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

async function findBrowser() {
  for (const path of BROWSERS) { try { await access(path); return path; } catch { /* next */ } }
  return null;
}

/** The bar's real markup, rendered without a DOM: _render only writes element.innerHTML. */
function barMarkup(kind = "audio") {
  const bar = Object.create(MediaPlaybackBar.prototype);
  Object.assign(bar, {
    element: { innerHTML: "" }, visualizerMode: "oscilloscope", playback: { queue: { items: [1, 2] } },
    workspaceState: { activeTab: "music" },
    playbackState: { status: "playing", repeatMode: "off", shuffle: false, muted: false, volume: 0.8, duration: 245, playbackRate: 1,
      currentTrack: { title: "A song with a rather long title that must truncate", artist: "Some Artist", kind, isLive: false } }
  });
  bar._render();
  return bar.element.innerHTML;
}

async function appCss() {
  const source = await readFile(APP, "utf8");
  const start = source.indexOf("static styles = `") + "static styles = `".length;
  return source.slice(start, source.indexOf("`;", start)).replace(/\$\{[^}]*\}/gu, "");
}

async function render(browser, { width, size }) {
  const [base, css] = await Promise.all([readFile(BASE_CSS, "utf8"), appCss()]);
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${base}</style><style>${css}
    html, body { margin: 0; } *, *::before, *::after { transition: none !important; }
    .oas-root { inline-size: ${width}px; display: block; }
  </style></head><body>
  <section class="oas-root" data-os-size="${size}"><div class="media-footer-container"><div class="media-playback-bar">${barMarkup()}</div></div></section>
  <pre id="out"></pre>
  <script>
    const box = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); const s = getComputedStyle(el);
      return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom), width: Math.round(b.width), height: Math.round(b.height),
        shown: s.display !== "none" && s.visibility !== "hidden" && b.width > 0 && b.height > 0 }; };
    setTimeout(() => {
      const visible = [...document.querySelectorAll(".media-playback-bar button, .media-playback-bar input, .media-oscilloscope-container")]
        .map((el) => ({ cls: el.className, ...(() => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, shown: s.display !== "none" && b.width > 0 && el.offsetParent !== null }; })() }))
        .filter((e) => e.shown);
      const overlaps = [];
      for (let i = 0; i < visible.length; i++) for (let j = i + 1; j < visible.length; j++) {
        const a = visible[i], b = visible[j];
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push(a.cls + " / " + b.cls);
      }
      document.getElementById("out").textContent = JSON.stringify({ overlaps,
        pastEdge: visible.filter((e) => e.right > ${width} + 1 || e.left < -1).map((e) => e.cls),
        osc: box(".media-oscilloscope-container"), info: box(".media-bar-info"), title: box(".media-bar-title"), play: box(".media-btn-play-pause"),
        seek: box(".media-seek-container"), queue: box(".media-btn-queue") });
    }, 200);
  </script></body></html>`;
  const dir = await mkdtemp(join(tmpdir(), "media-bar-"));
  try {
    const file = join(dir, "bar.html");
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

test("phone: no visualizer over the controls, nothing past the edge, two rows with a full-width seek bar", { skip }, async () => {
  const r = await render(browser, { width: 390, size: "phone" });
  assert.ok(!r.osc.shown, "the visualizer steps out on a phone");
  assert.deepEqual(r.overlaps, [], "no control covers another");
  assert.deepEqual(r.pastEdge, [], "no control past the window's edge");
  assert.ok(r.title.shown && r.title.width >= 120, `what is playing stays readable (${r.title.width} px)`);
  assert.ok(r.play.shown && r.play.height >= 40, "play/pause is a touch-size target");
  assert.ok(r.queue.shown, "the queue stays reachable");
  assert.ok(r.seek.top >= r.play.bottom - 1 && r.seek.width >= 260, "the seek bar has its own full-width row");
});

test("tablet: the visualizer steps out, controls never overlap", { skip }, async () => {
  for (const width of [600, 768]) {
    const r = await render(browser, { width, size: "tablet" });
    assert.ok(!r.osc.shown, `no visualizer at ${width} px`);
    assert.deepEqual(r.overlaps, [], `no overlaps at ${width} px`);
    assert.deepEqual(r.pastEdge, [], `nothing past the edge at ${width} px`);
  }
});

test("desktop: the visualizer stays, beside what is playing", { skip }, async () => {
  const r = await render(browser, { width: 1100, size: "desktop" });
  assert.ok(r.osc.shown, "the visualizer is shown on a desktop-size window");
  assert.deepEqual(r.overlaps, []);
});
