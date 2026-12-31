// See run.sh. The fields are the real components, or the real handler lines of a page that needs a login to render.
// Every field must do what the same field does on an empty page (/plain), and nothing may refuse a key's default action.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

const at = process.argv.indexOf("--root");
const ROOT = at > 0 ? path.resolve(process.argv[at + 1]) : path.resolve(import.meta.dirname, "../../../../../../..");
const APPS = path.join(ROOT, "subsystems/web-runtime/apps");
const CLIENT = path.join(APPS, "system-ui-server/src/client");
const MODULES = path.resolve(import.meta.dirname, "../../../node_modules");

const lock = await readFile(path.join(APPS, "desktop-shell/src/client/components/lock/OsLockScreen.js"), "utf8");
const lockLine = /root\.addEventListener\("selectstart".*\n/u.exec(lock)?.[0] ?? "";

const PAGE = `<!DOCTYPE html><html data-bs-theme="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/styles.css">
<script type="importmap">{"imports":{"@appmage/app-sdk":"/app-sdk/index.js","@appmage/app-sdk/":"/app-sdk/","zod":"/node_modules/zod/index.js","mustache":"/node_modules/mustache/mustache.mjs"}}</script>
</head><body style="font:16px monospace"><div id="address"></div><p><input id="hotkeys" class="t"></p><p><textarea id="area" class="t"></textarea></p>
<p><input id="readonly" class="t" readonly></p><div id="lock"><input id="password" class="t" type="password"></div><div id="menu"></div><button id="other">x</button>
<style>.t{inline-size:400px;font:16px monospace} .os-context-menu-wrapper{position:static!important}</style>
<script type="module">
  const quiet = () => {}; window.Logger ||= class { info = quiet; debug = quiet; warn = quiet; error = quiet; trace = quiet; };
  const part = async (name, fn) => { try { await fn(); } catch (e) { (window.problems ||= []).push(name + ": " + (e.stack || e)); } };
  const appClient = { Logger: window.Logger };
  await part("address", async () => {
    const { OsBrowserOmnibox } = await import("/source/browser/src/client/components/OsBrowserOmnibox.js");
    const omnibox = window.omnibox = new OsBrowserOmnibox({ appClient, activeTabId: "a", bus: { on: quiet, navigate: quiet } });
    omnibox.t = (s) => s; omnibox.emit = quiet;
    document.getElementById("address").append(await omnibox.render());
    omnibox.urlInput.id = "omnibox";
  });
  await part("hotkeys", async () => {
    const { HotkeyManager } = await import("/core/HotkeyManager.js");
    const keys = new HotkeyManager({ appClient });
    document.getElementById("hotkeys").addEventListener("focus", () => { for (const key of "zyacxv") keys.register("k" + key, { key, ctrlKey: true }, "", quiet); });
    document.getElementById("hotkeys").addEventListener("blur", () => { for (const key of "zyacxv") keys.unregister("k" + key); });
  });
  await part("lock", async () => {
    const { textFieldOf } = await import("/core/TextFieldKeys.js").catch(() => ({}));
    const root = document.getElementById("lock");
    ${lockLine}
  });
  await part("menu", async () => {
    const { OsContextMenu } = await import("/source/desktop-shell/src/client/components/overlays/OsContextMenu.js");
    const menu = new OsContextMenu({ appClient }, {}); menu.t = (s) => s; menu.closeNativeMenu = quiet;
    const root = await menu.render();
    root.innerHTML = '<div class="os-context-menu"><input id="search" class="t" type="search"></div>';
    document.getElementById("menu").append(root);
  });
  window.ready = true;
</script></body></html>`;

const PLAIN = `<!DOCTYPE html><meta charset="utf-8"><body style="font:16px monospace"><input id="text"><p><input id="password" type="password"><p><textarea id="area"></textarea>
<p><input id="readonly" readonly><p><input id="search" type="search"><button id="other">x</button><style>input,textarea{inline-size:400px;font:16px monospace}</style>`;
const WATCH = () => { window.refused = []; window.addEventListener("keydown", (e) => { if (e.defaultPrevented) window.refused.push(e.key); }); };

const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json" };
const fileOf = (url) => url.startsWith("/source/") ? path.join(APPS, url.slice(8)) : url.startsWith("/node_modules/") ? path.join(MODULES, url.slice(14))
  : url.startsWith("/app-sdk/") ? path.join(ROOT, "subsystems/web-runtime/packages/app-sdk/src/client", url.slice(9)) : path.join(CLIENT, url);
const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  if (pathname === "/" || pathname === "/plain") return response.setHeader("content-type", "text/html").end(pathname === "/" ? PAGE : PLAIN);
  const file = fileOf(path.extname(pathname) ? pathname : `${pathname}.js`);
  try { const body = await readFile(file); response.setHeader("content-type", TYPES[path.extname(file)] || "application/octet-stream").end(body); }
  catch { process.stderr.write(`not served: ${pathname}\n`); response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

const { webkit } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const browser = await webkit.launch();
const open = async (address) => {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  page.on("pageerror", (error) => process.stderr.write(`page: ${error.message}\n`));
  await page.goto(`http://127.0.0.1:${server.address().port}${address}`);
  await page.evaluate(WATCH);
  return page;
};
const TEXT = "one two three";
const failures = new Map();
const expect = (id, name, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) (failures.get(id) || failures.set(id, []).get(id)).push(`${name}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); };
const stateOf = (page, id) => page.evaluate((i) => { const e = document.getElementById(i); return [e.selectionStart, e.selectionEnd, e.value]; }, id);
const startAt = (page, id, from, to = from) => page.evaluate(([i, f, t, v]) => {
  const e = document.getElementById(i);
  window.refused = []; document.getElementById("other").focus(); e.value = v; e.focus(); e.setSelectionRange(f, t);
}, [id, from, to, TEXT]);

// Every step on one field: { name: [selection start, selection end, text, keys refused] }.
const CHORDS = [["Control+a", 3], ["Shift+ArrowLeft", 13], ["Shift+ArrowRight", 0], ["Shift+Home", 13], ["Shift+End", 0], ["Home", 13], ["End", 0],
  ["Control+Shift+ArrowLeft", 13], ["Control+Shift+ArrowRight", 0], ["Control+ArrowLeft", 13], ["Control+ArrowRight", 0], ["Control+Backspace", 13], ["Control+Delete", 0], ["Backspace", 13], ["Delete", 0]];
async function run(page, id) {
  const out = {};
  const note = async (name) => { out[name] = [...await stateOf(page, id), await page.evaluate(() => window.refused.filter((k) => k !== "Control" && k !== "Shift"))]; };
  for (const [chord, from] of CHORDS) { await startAt(page, id, from); await page.keyboard.press(chord); await note(chord); }
  await startAt(page, id, 13); await page.keyboard.type("!"); await page.keyboard.press("Control+z"); await note("Control+z");
  await page.keyboard.press("Control+Shift+Z"); await note("Control+Shift+Z");
  await startAt(page, id, 0, 3); await page.keyboard.press("Control+c"); await page.keyboard.press("End"); await page.keyboard.press("Control+v"); await note("Control+c, Control+v");
  await startAt(page, id, 0, 4); await page.keyboard.press("Control+x"); await note("Control+x");
  const at = await page.evaluate((i) => {
    const e = document.getElementById(i), s = getComputedStyle(e), r = e.getBoundingClientRect(), c = document.createElement("canvas").getContext("2d");
    c.font = `${s.fontSize} ${s.fontFamily}`;
    return { x: r.left + parseFloat(s.paddingLeft) + parseFloat(s.borderLeftWidth), y: r.top + Math.min(r.height / 2, 14), step: c.measureText("one two three").width / 13 };
  }, id);
  await startAt(page, id, 13); await page.mouse.dblclick(at.x + at.step * 5.5, at.y); await note("double click");
  await startAt(page, id, 13); await page.mouse.click(at.x + at.step * 5.5, at.y, { clickCount: 3 }); await note("triple click");
  for (const held of [null, "Control"]) {
    await startAt(page, id, 13); if (held) await page.keyboard.down(held);
    await page.mouse.move(at.x + 1, at.y); await page.mouse.down(); await page.mouse.move(at.x + at.step * 20, at.y, { steps: 5 }); await page.mouse.up();
    if (held) await page.keyboard.up(held);
    await note(`drag${held ? " with Ctrl held" : ""}`);
  }
  return out;
}

const plain = await open("/plain");
const page = await open("/");
await page.waitForFunction(() => window.ready, null, { timeout: 60_000 });
const broken = await page.evaluate(() => window.problems || []);
if (broken.length) process.stderr.write(`${broken.join("\n")}\n`);
const has = (id) => page.evaluate((i) => Boolean(document.getElementById(i)), id);
const state = (id) => stateOf(page, id), start = (id, from, to) => startAt(page, id, from, to);

// What this WebKit does with a plain text box: the steps that a person sees must be there, or the run proves nothing.
const FIELDS = [["omnibox", "text"], ["hotkeys", "text"], ["area", "area"], ["search", "search"], ["password", "password"], ["readonly", "readonly"]];
const wanted = {};
expect("a plain text box", "its height", await plain.evaluate(() => document.getElementById("text").getBoundingClientRect().height > 12), true);
for (const kind of new Set(FIELDS.map(([, kind]) => kind))) wanted[kind] = await run(plain, kind);
for (const [name, want] of [["Control+a", [0, 13]], ["Shift+ArrowLeft", [12, 13]], ["Shift+Home", [0, 13]], ["Shift+End", [0, 13]], ["Control+Shift+ArrowLeft", [8, 13]], ["double click", [4, 7]], ["triple click", [0, 13]], ["drag with Ctrl held", [0, 13]]]) expect("a plain text box", name, wanted.text[name].slice(0, 2), want);
expect("a plain text box", "Control+z", wanted.text["Control+z"][2], TEXT);
expect("a plain text box", "Control+c, Control+v", wanted.text["Control+c, Control+v"][2], `${TEXT}one`);
for (const [id, kind] of FIELDS) {
  if (!await has(id)) { expect(id, "the field", "missing", "there"); continue; }
  const got = await run(page, id);
  for (const name of Object.keys(got)) expect(id, name, got[name], wanted[kind][name]);
}

if (await has("omnibox")) {
  // B-ADDR-6 in the Browser's usage guide: what a person typed is theirs until they open it or press Escape; an address they only looked at is not.
  const ADDRESS = "https://example.org/page", MOVED = "https://example.org/moved", TYPED = "one two three";
  const show = (tab, url) => page.evaluate(([t, u]) => { document.getElementById("other").focus(); window.omnibox.setActiveTab(t); window.omnibox.setValue(u); }, [tab, url]);
  const move = (url) => page.evaluate((u) => window.omnibox.setValue(u), url);
  const leave = () => page.evaluate(() => document.getElementById("other").focus());
  // The window loses and regains the keyboard: the field gets the events while it stays the active element.
  const keyboardOfWindow = (type) => page.evaluate((t) => { window.omnibox.urlInput.dispatchEvent(new FocusEvent(t)); }, type);
  const select = (from, to) => page.evaluate(([f, t]) => { const e = window.omnibox.urlInput; e.focus(); e.setSelectionRange(f, t); }, [from, to]);
  const typeIn = async () => { await page.evaluate(() => window.omnibox.focusAndSelect()); await page.keyboard.type(TYPED); await select(4, 7); };
  let tabs = 0;
  const fresh = () => show(`tab ${tabs += 1}`, ADDRESS);

  await fresh(); await typeIn(); await move(MOVED);
  expect("omnibox", "typed, and the page moves on", await state("omnibox"), [4, 7, TYPED]);
  await leave();
  expect("omnibox", "typed, then left", (await state("omnibox"))[2], TYPED);
  await page.evaluate(() => window.omnibox.urlInput.focus()); await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
  expect("omnibox", "typed, then given up with Escape", (await state("omnibox"))[2], MOVED);

  await fresh(); await select(8, 15); await move(MOVED);
  expect("omnibox", "only selected, and the page moves on", await state("omnibox"), [8, 15, ADDRESS]);
  await leave();
  expect("omnibox", "only selected, then left", (await state("omnibox"))[2], MOVED);

  await fresh(); await typeIn(); await keyboardOfWindow("blur"); await keyboardOfWindow("focus");
  expect("omnibox", "typed, and the window comes back", await state("omnibox"), [4, 7, TYPED]);
  await fresh(); await typeIn(); await move(MOVED); await keyboardOfWindow("blur"); await keyboardOfWindow("focus");
  expect("omnibox", "typed, the page moved on, and the window comes back", await state("omnibox"), [4, 7, TYPED]);
  await fresh(); await select(8, 15); await keyboardOfWindow("blur"); await keyboardOfWindow("focus");
  expect("omnibox", "only selected, and the window comes back", await state("omnibox"), [8, 15, ADDRESS]);

  await fresh(); await typeIn(); await page.evaluate((u) => { window.omnibox.setActiveTab("b"); window.omnibox.setValue(u); }, "https://example.org/b");
  expect("omnibox", "another tab's address", (await state("omnibox"))[2], "https://example.org/b");
}

for (const id of ["a plain text box", ...FIELDS.map(([id]) => id)]) process.stdout.write(`${failures.has(id) ? "FAIL" : "ok  "} ${id}${(failures.get(id) || []).map((f) => `\n       ${f}`).join("")}\n`);
await browser.close(); server.close();
process.exit(failures.size || broken.length ? 1 : 0);
