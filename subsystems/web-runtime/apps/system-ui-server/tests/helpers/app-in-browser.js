// The real window of an app in a real browser engine, with its own code, styles and translations and a server the
// test answers for in the page. For what only a layout engine can tell: does it fit, in this language, at this width.
import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { browserFonts } from "../../../../../../scripts/lib/test-browser-fonts.mjs";

const exec = promisify(execFile);
const APPS = new URL("../../../", import.meta.url).pathname;
const CLIENT = join(APPS, "system-ui-server/src/client");
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml" };

/** The import map of the page the windows really load, so that a module resolves here as it does there. */
const importMap = async () => (await readFile(join(CLIENT, "index.html"), "utf8")).match(/<script type="importmap">([\s\S]*?)<\/script>/u)[1];

const page = ({ app, className, language, script, imports }) => `<!doctype html><html lang="${language}" dir="${language === "ar" ? "rtl" : "ltr"}" data-bs-theme="dark" data-theme="dark"><head><meta charset="utf-8">
${["framework-base", "framework-layout", "styles", "themes", "matugen-themes", "theme-ux", "bootstrap-icons"].map((n) => `<link rel="stylesheet" href="/assets/${n}.css">`).join("")}
<style>html, body, #window { margin: 0; inline-size: 100vw; block-size: 100vh; overflow: hidden; } #out { display: none; } *, *::before, *::after { transition: none !important; animation: none !important; }</style>
<script type="importmap">${imports}</script></head>
<body><div id="window"></div><pre id="out"></pre><script type="module">
const out = (value) => { document.getElementById("out").textContent = JSON.stringify(value); };
const failed = (error) => out({ error: String(error?.stack || error) });
addEventListener("error", (e) => failed(e.error || e.message)); addEventListener("unhandledrejection", (e) => failed(e.reason));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) { for (let i = 0; i < 400; i += 1) { if (await check()) return; await wait(25); } throw new Error("never: " + what); }

/** What a person would see wrong inside \`root\`: outside the window, cut off without "…", on top of each other. */
function problems(root) {
  const found = [], name = (el) => el.tagName.toLowerCase() + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/u).join(".") : "") + " “" + (el.innerText || el.placeholder || el.title || "").trim().slice(0, 40) + "”";
  const seen = (el) => { const b = el.getBoundingClientRect(), s = getComputedStyle(el); return b.width > 1 && b.height > 1 && s.visibility !== "hidden" && s.display !== "none" && !el.closest("[hidden]"); };
  const scrolls = (el) => { for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) if (["auto", "scroll"].includes(getComputedStyle(up).overflowX) && up.scrollWidth > up.clientWidth + 1) return true; return false; };
  for (const el of root.querySelectorAll("*")) {
    if (!seen(el) || el.closest("svg, i.bi")) continue;
    const b = el.getBoundingClientRect(), s = getComputedStyle(el);
    if ((b.left < -0.5 || b.right > innerWidth + 0.5) && !scrolls(el)) found.push("outside the window: " + name(el));
    const text = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (text && s.overflowX !== "visible" && s.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1) found.push("cut off sideways: " + name(el));
    if (text && ["hidden", "clip"].includes(s.overflowY) && s.webkitLineClamp === "none" && el.scrollHeight > el.clientHeight + 3) found.push("cut off below: " + name(el));
    if (text && s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1 && el.closest("button, [role=button]") && !el.title && !el.closest("[title], [aria-label]")) found.push("shortened with no way to read it: " + name(el));
    if (text && s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1 && s.direction === "rtl" && /^[^\\p{L}]*\\p{Script=Latin}/u.test(el.textContent)) found.push("its beginning is cut off: " + name(el));
  }
  const controls = [...root.querySelectorAll("button, input, textarea, select, a[href]")].filter(seen);
  for (let i = 0; i < controls.length; i += 1) for (let j = i + 1; j < controls.length; j += 1) {
    const [p, q] = [controls[i], controls[j]]; if (p.contains(q) || q.contains(p)) continue;
    const a = p.getBoundingClientRect(), b = q.getBoundingClientRect();
    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
      const over = document.elementFromPoint((Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2, (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2);
      if (over && (p.contains(over) || q.contains(over))) found.push("on top of each other: " + name(p) + " and " + name(q));
    }
  }
  return [...new Set(found)];
}

(async () => {
  const dict = await (await fetch("/i18n/${language}.json")).json(), missing = new Set();
  const t = (key, vars) => { if (!(key in dict)) missing.add(String(key)); return String(dict[key] ?? key).replace(/\\{\\{?(\\w+)\\}?\\}/gu, (whole, name) => vars?.[name] ?? whole); };
  const { Logger } = await import("/core/Logger.js"); window.Logger = Logger;
  const heard = new Map(), socket = { on: (n, fn) => heard.set(n, [...(heard.get(n) || []), fn]), off() {}, emit() {} };
  const answers = { rpc: async () => null };
  const local = { on() {}, off() {}, emit() {} };
  const appClient = window.appClient = { tx: { t, language: "${language}" }, events: { local }, rpcClient: { socket, call: (method, params) => answers.rpc(method, params || {}) }, hotkeys: { register() {}, unregister() {} }, notifier: { toast() {} }, isLoggedIn: () => false };
  const { ${className} } = await import("/apps/${app}/components/${className}.js");
  const host = document.getElementById("window");
  const open = async () => { const app = new ${className}({ appClient }); host.append(app.createShell()); await app.initialize(); return app; };
  const run = async () => { ${script} };
  const result = await run();
  await document.fonts.ready; await wait(100);
  out({ ...result, missing: [...missing] });
})().catch(failed);
</script></body></html>`;

/**
 * Opens `app` (its folder name) and runs `script` in the page: the body of an async function that has `answers`
 * (set answers.rpc to answer the app's calls), `open()`, `until()`, `wait()`, `problems(root)`, `t` and `heard`.
 * Returns what the script returned, with `missing`: words that have no translation.
 */
export async function inBrowser(browser, { app, className, language = "en", width, height = 760, script, still = null }) {
  const work = await mkdtemp(join(tmpdir(), "app-in-browser-"));
  const roots = [[`/apps/${app}/`, join(APPS, app, "src/client")], ["/app-sdk/", join(APPS, "../packages/app-sdk/src/client")], ["/node_modules/", join(APPS, "system-ui-server/node_modules")], ["/", CLIENT]];
  const imports = await importMap(), absent = [];
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, "http://x").pathname));
    if (path === `/${app}`) { response.setHeader("content-type", "text/html"); response.end(page({ app, className, language, script, imports })); return; }
    const [prefix, folder] = roots.find(([start]) => path.startsWith(start));
    try {
      const file = join(folder, path.slice(prefix.length)) + (prefix === "/app-sdk/" && !extname(path) ? ".js" : "");
      const body = await readFile(file);
      response.setHeader("content-type", TYPES[extname(file)] || "application/octet-stream");
      response.end(body);
    } catch { absent.push(path); response.statusCode = 404; response.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const args = ["--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars", `--user-data-dir=${join(work, "profile")}`,
      `--window-size=${width},${height}`, "--virtual-time-budget=20000", ...(still ? [`--screenshot=${still}`] : []), "--dump-dom", `http://127.0.0.1:${server.address().port}/${app}`];
    const { stdout } = await exec(browser, args, { env: await browserFonts(work), timeout: 90_000, maxBuffer: 32 << 20 });
    const json = stdout.match(/<pre id="out">([\s\S]*?)<\/pre>/u)?.[1] ?? "";
    if (!json) throw new Error(`${app} gave no result at ${width} px`);
    const result = JSON.parse(json.replace(/&quot;/gu, '"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&nbsp;/gu, "\u00a0").replace(/&amp;/gu, "&"));
    if (result.error) throw new Error(`${result.error}${absent.length ? `; not found: ${absent.join(", ")}` : ""}`);
    return result;
  } finally {
    server.closeAllConnections?.();
    server.close();
    await rm(work, { recursive: true, force: true });
  }
}

/** Whether this computer can draw a language at all: without its letters a width says nothing. */
export async function hasLetters(language) {
  try { return Boolean((await exec("fc-list", [`:lang=${language}`, "family"], { timeout: 20_000 })).stdout.trim()); } catch { return false; }
}
