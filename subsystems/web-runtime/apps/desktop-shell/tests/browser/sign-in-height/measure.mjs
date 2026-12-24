// Renders the sign-in page (page.mjs) in a real WebKit at the logical sizes in TASK-925 and reports, as one JSON
// line, whether the password field, Sign In, the error line, the recovery-key link, network and power are visible
// or reachable (scrolled into view inside the page; the screen itself never scrolls), plus the smallest height at
// 800 px wide where everything is visible without scrolling: the number MIN_LOGICAL_HEIGHT in
// appmage_sign_in_scale.py must be at least the largest of them (checked here).
// Usage: PLAYWRIGHT_CORE=<playwright-core/index.mjs> node measure.mjs [--source <OsLoginShell.js>] [--lang en,es,ta,hi,ar]
// Exit code 1 when a required size fails or MIN_LOGICAL_HEIGHT is smaller than the measured height.
import { readFile } from "node:fs/promises";
import { buildPage } from "./page.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const source = opt("--source") ? await readFile(opt("--source"), "utf8") : undefined;
const langs = opt("--lang", "en,es,ta,hi,ar").split(",");
const pw = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");

// TASK-925 acceptance: 1920 x 1080 at 200 % and 175 %, 1366 x 768 at 125 %, the 800 px minimum width, and 100 %.
export const REQUIRED = [
  { name: "1920x1080@200%", width: 960, height: 540 },
  { name: "1920x1080@175%", width: 1097, height: 617 },
  { name: "1366x768@125%", width: 1093, height: 614 },
  { name: "minimum 800x540", width: 800, height: 540 },
  { name: "1920x1080@100%", width: 1920, height: 1080 },
];
const TARGETS = {
  password: "#login-password-input", signIn: "#login-form button[type=submit]", error: ".os-login-message",
  recoveryKey: "#login-forgot-btn", network: "#network-btn", power: "#power-btn",
};

const CHECK = (targets) => {
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight + 0.5 || r.right > innerWidth + 0.5) return false;
    // not cut off by an ancestor that clips (overflow other than visible)
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowY === "visible" && cs.overflowX === "visible") continue;
      const pr = p.getBoundingClientRect();
      if (r.top < pr.top - 0.5 || r.bottom > pr.bottom + 0.5) return false;
    }
    return true;
  };
  const out = {};
  for (const [name, sel] of Object.entries(targets)) {
    const el = document.querySelector(sel);
    if (!el) { out[name] = "missing"; continue; }
    if (inView(el)) { out[name] = "visible"; continue; }
    // reachable: the nearest scrollable ancestor inside the page (overflow auto/scroll, never the screen) shows it
    let scroller = null;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) { scroller = p; break; }
    }
    if (scroller) {
      const before = scroller.scrollTop;
      const r = el.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
      scroller.scrollTop += r.top - sr.top - (sr.height - r.height) / 2;
      const ok = inView(el);
      scroller.scrollTop = before;
      out[name] = ok ? "reachable" : "hidden";
    } else out[name] = "hidden";
  }
  return out;
};

const browser = await pw.webkit.launch();
const report = { sizes: [], minHeightAt800: {}, layout100: {} };
// where the main pieces sit at 1920 x 1080 and 100 %: compare two runs to show the normal layout is unchanged
const LAYOUT = (targets) => Object.fromEntries([[".os-login-card", ".os-login-card"], ...Object.entries(targets)].map(([n, sel]) => {
  const r = document.querySelector(sel)?.getBoundingClientRect();
  return [n, r ? [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10) : null];
}));
let failed = false;
try {
  for (const lang of langs) {
    const html = (await buildPage({ lang, source })).replace("html,body{margin:0;", "html,body{overflow:hidden;margin:0;");
    const page = await browser.newPage({ viewport: { width: 800, height: 1080 } });
    await page.setContent(html, { waitUntil: "load" });
    for (const size of REQUIRED) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const result = await page.evaluate(CHECK, TARGETS);
      const ok = Object.values(result).every((v) => v === "visible" || v === "reachable");
      if (!ok) failed = true;
      report.sizes.push({ lang, size: size.name, ok, ...result });
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    report.layout100[lang] = await page.evaluate(LAYOUT, TARGETS);
    // smallest height at 800 wide with every target visible without scrolling
    let lo = 300, hi = 1080;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      await page.setViewportSize({ width: 800, height: mid });
      const r = await page.evaluate(CHECK, TARGETS);
      if (Object.values(r).every((v) => v === "visible")) hi = mid; else lo = mid + 1;
    }
    report.minHeightAt800[lang] = lo;
    await page.close();
  }
} finally {
  await browser.close();
}
// MIN_LOGICAL_HEIGHT (appmage_sign_in_scale.py) must hold the page in every language, or the sign-in
// screen would pick a scale at which network and power leave the screen.
const scaleHelper = await readFile(new URL("../../../../../../../mkosi.extra/usr/lib/appmage/appmage_sign_in_scale.py", import.meta.url), "utf8");
report.minLogicalHeight = Number(/^MIN_LOGICAL_HEIGHT = (\d+)/m.exec(scaleHelper)?.[1]);
report.worstMinHeight = Math.max(...Object.values(report.minHeightAt800));
if (!(report.worstMinHeight <= report.minLogicalHeight)) failed = true;
process.stdout.write(JSON.stringify({ ok: !failed, ...report }) + "\n");
process.exitCode = failed ? 1 : 0;
