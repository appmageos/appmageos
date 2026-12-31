// See run.sh. The page is ApplicationClient's own installation of the menu with plain fields and a page's usual habits:
// rows with a menu of their own, a field that closes when it loses the focus, a modal dialog, a closed shadow root.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";

const at = process.argv.indexOf("--root");
const ROOT = at > 0 ? path.resolve(process.argv[at + 1]) : path.resolve(import.meta.dirname, "../../../../../../..");
const CLIENT = path.join(ROOT, "subsystems/web-runtime/apps/system-ui-server/src/client");
const PAGE = `<!DOCTYPE html><html dir="ltr"><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/framework-base.css"></head>
<body style="font:16px monospace;margin:20px"><style>input,textarea,[contenteditable]{inline-size:300px;font:16px monospace;display:block;margin:6px}</style>
<input id="text"><textarea id="area"></textarea><input id="password" type="password"><input id="readonly" readonly value="one two"><input id="mail" type="email">
<div id="editor" contenteditable="true"><p>one two</p></div><input id="date" type="date"><input id="off" disabled>
<div id="list" tabindex="0" style="block-size:60px"><p id="item">a file</p></div>
<div id="row" style="padding:10px"><input id="rename"></div><div id="host"></div><button id="other">x</button><p id="words">words</p>
<dialog id="dialog"><input id="inside"></dialog>
<script type="module">
  const quiet = () => {}; window.Logger ||= class { info = quiet; debug = quiet; warn = quiet; error = quiet; };
  window.listMenus = []; document.getElementById("list").addEventListener("contextmenu", (e) => { e.preventDefault(); window.listMenus.push([e.target.id, document.elementFromPoint(e.clientX, e.clientY)?.id]); });
  import("/core/MenuKey.js").then((m) => { m.installMenuKey(window); window.menuKey = m; }).catch(() => null);
  window.rowMenus = 0; window.lost = 0;
  const load = import("/core/EditMenu.js").then((m) => { m.installEditMenu(window); return m; }).catch(() => null);
  document.getElementById("row").addEventListener("contextmenu", (e) => { e.preventDefault(); window.rowMenus++; });
  document.getElementById("rename").addEventListener("blur", () => { window.lost++; });
  const root = document.getElementById("host").attachShadow({ mode: "closed" }); root.innerHTML = '<input value="one two">'; window.shadowField = root.firstChild;
  load.then((m) => { m?.watchEditMenu(root); window.menuModule = m; window.ready = true; });
</script></body></html>`;
// The real lock screen, with a server that answers nothing.
const LOCK = `<!DOCTYPE html><html><head><meta charset="utf-8"><script type="importmap">{"imports":{"@appmage/app-sdk/component":"/sdk/component.js","@appmage/app-sdk/hosting":"/sdk/hosting.js","zod":"/zod/index.js"}}</script></head><body>
<script type="module">
  const quiet = () => {}; window.Logger ||= class { info = quiet; debug = quiet; warn = quiet; error = quiet; };
  await import("/core/EditMenu.js").then((m) => m.installEditMenu(window), quiet);
  const { OsLockScreen } = await import("/desktop-shell/components/lock/OsLockScreen.js");
  class Screen extends OsLockScreen { rpc() { return Promise.resolve({}); } t(text) { return text; } }
  document.body.append(await new Screen({ appClient: {} }).render()); window.ready = true;
</script></body></html>`;
const PLACES = { "/zod/": path.resolve(import.meta.dirname, "../../../node_modules/zod"), "/sdk/": path.join(ROOT, "subsystems/web-runtime/packages/app-sdk/src/client"), "/desktop-shell/": path.join(ROOT, "subsystems/web-runtime/apps/desktop-shell/src/client") };
const TYPES = { ".js": "text/javascript", ".css": "text/css" };
const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  if (pathname === "/") return response.setHeader("content-type", "text/html").end(PAGE);
  if (pathname === "/lock") return response.setHeader("content-type", "text/html").end(LOCK);
  const place = Object.keys(PLACES).find((prefix) => pathname.startsWith(prefix));
  try { const body = await readFile(place ? path.join(PLACES[place], pathname.slice(place.length)) : path.join(CLIENT, pathname)); response.setHeader("content-type", TYPES[path.extname(pathname)] || "application/octet-stream").end(body); } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const { webkit } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const browser = await webkit.launch();

const open = async (options = {}, address = "") => {
  const context = await browser.newContext({ viewport: { width: 700, height: 640 }, ...options });
  // As in the shell, whose own pages may read the clipboard (view_profile.rs).
  await context.grantPermissions(["clipboard-read"]);
  const page = await context.newPage();
  page.on("pageerror", (error) => process.stderr.write(`page: ${error.message}\n`));
  await page.goto(`http://127.0.0.1:${server.address().port}/${address}`);
  await page.waitForFunction(() => window.ready);
  return page;
};
const items = (page) => page.evaluate(() => [...document.querySelectorAll(".os-edit-menu button")].map((b) => b.dataset.edit + (b.disabled ? "-" : "")).join(" "));
const has = (page) => page.evaluate(() => document.querySelectorAll(".os-edit-menu").length);
const value = (page, id) => page.evaluate((i) => document.getElementById(i).value, id);
const set = (page, id, text, from, to = from) => page.evaluate(([i, t, f, e]) => { const el = document.getElementById(i); el.value = t; el.focus(); el.setSelectionRange(f, e); }, [id, text, from, to]);
const right = async (page, id) => { if (await has(page)) await page.keyboard.press("Escape"); await page.locator(`#${id}`).click({ button: "right", timeout: 5000 }); };
const pick = (page, entry) => page.locator(`.os-edit-menu [data-edit="${entry}"]`).click({ timeout: 2000 });
const settled = (page) => page.waitForTimeout(150); // reading the clipboard takes a moment
const same = (name, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${name}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); };

const CASES = {
  "the Menu key and Shift+F10 open the menu of a list, for its item or its empty area, and the focus stays": async () => {
    const page = await open(), menus = () => page.evaluate(() => window.listMenus.splice(0)), focus = () => page.evaluate(() => document.activeElement.id);
    await page.locator("#list").focus(); await page.keyboard.press("ContextMenu"); await page.keyboard.press("Shift+F10");
    same("the empty area", (await menus()).map(([target]) => target), ["list", "list"]);
    await page.evaluate(() => window.menuKey.setMenuKeyTarget(document.getElementById("list"), () => document.getElementById("item")));
    await page.keyboard.press("ContextMenu"); await page.keyboard.press("Shift+F10");
    same("the item, and the point is in it", await menus(), [["item", "item"], ["item", "item"]]);
    same("the focus", await focus(), "list");
    await page.evaluate(() => document.activeElement.blur()); await page.keyboard.press("ContextMenu");
    same("nothing has the focus", (await menus()).length, 1);
    await page.evaluate(() => { document.body.inert = true; }); await page.keyboard.press("ContextMenu");
    same("the page is inert while a question is open", (await menus()).length, 0);
    await page.evaluate(() => { document.body.inert = false; document.getElementById("dialog").showModal(); document.activeElement.blur(); }); await page.keyboard.press("ContextMenu");
    same("a dialog lies over the list", (await menus()).length, 0);
    await page.evaluate(() => document.getElementById("dialog").close());
    await page.locator("#text").focus(); await page.keyboard.press("ContextMenu");
    same("a text field has its own", [await has(page), (await menus()).length], [1, 0]);
  },
  "a text field: each entry does its work": async () => {
    const page = await open();
    await set(page, "text", "", 0); await page.keyboard.type("one two");
    await right(page, "text"); same("entries", (await items(page)).replaceAll("-", ""), "undo cut copy paste selectAll");
    await page.keyboard.press("Escape"); same("closed", await has(page), 0);
    await set(page, "area", "one two", 0, 3); await page.keyboard.press("Shift+F10");
    same("with a selection", (await items(page)).replace("undo-", "undo"), "undo cut copy paste selectAll");
    await pick(page, "cut"); same("cut", await value(page, "area"), " two");
    await set(page, "area", "", 0); await page.keyboard.press("Shift+F10"); await pick(page, "paste"); await settled(page); same("paste", await value(page, "area"), "one");
    await page.keyboard.press("Shift+F10"); await pick(page, "undo"); same("undo", await value(page, "area"), "");
    await set(page, "area", "abc", 1); await page.keyboard.press("Shift+F10"); await pick(page, "selectAll");
    same("select all", await page.evaluate(() => { const e = document.getElementById("area"); return [e.selectionStart, e.selectionEnd]; }), [0, 3]);
    await page.keyboard.press("Shift+F10"); await pick(page, "copy");
    await set(page, "text", "", 0); await page.keyboard.press("Control+v"); same("copy", await value(page, "text"), "abc");
  },
  "a password field: only paste, and nothing goes out": async () => {
    const page = await open();
    await set(page, "text", "secret", 0, 6); await page.keyboard.press("Control+c");
    await right(page, "password"); same("entries", await items(page), "paste"); await pick(page, "paste"); await settled(page); same("pasted", await value(page, "password"), "secret");
  },
  "a read-only field, an e-mail field, a date and a field that is off": async () => {
    const page = await open();
    await right(page, "readonly"); same("read-only", (await items(page)).replaceAll("-", ""), "copy selectAll");
    await right(page, "mail"); same("mail", await items(page), "undo- cut- copy- paste selectAll-");
    await right(page, "date"); same("date", await has(page), 0);
    await right(page, "words"); same("no field", await has(page), 0);
  },
  "an editor with its own history is asked first": async () => {
    const page = await open();
    await page.evaluate(() => { window.keys = []; document.getElementById("editor").addEventListener("keydown", (e) => { if (e.ctrlKey) { window.keys.push(e.key); if (e.key === "z") e.preventDefault(); } }); });
    await right(page, "editor"); await pick(page, "undo");
    await right(page, "editor"); await pick(page, "selectAll");
    same("keys", await page.evaluate(() => window.keys), ["z", "a"]); same("selected", await page.evaluate(() => String(getSelection()).trim()), "one two");
  },
  "a row's own menu stays shut, and the field keeps the focus": async () => {
    const page = await open();
    await page.locator("#rename").focus(); await right(page, "rename");
    same("the row's menu", await page.evaluate(() => window.rowMenus), 0); same("the field's", await has(page), 1);
    await pick(page, "paste"); same("lost the focus", await page.evaluate(() => window.lost), 0);
    await page.locator("#row").click({ button: "right", position: { x: 4, y: 4 } }); same("beside the field", await page.evaluate(() => window.rowMenus), 1);
  },
  "the keyboard: arrows, Enter, and typing on": async () => {
    const page = await open();
    await set(page, "text", "abc", 0, 0); await page.keyboard.press("ContextMenu"); same("open", await has(page), 1);
    const active = () => page.evaluate(() => [document.querySelector(".os-edit-menu [data-active]")?.dataset.edit, document.activeElement.id, document.getElementById(document.activeElement.getAttribute("aria-activedescendant"))?.dataset.edit]);
    await page.keyboard.press("End"); same("the last", await active(), ["selectAll", "text", "selectAll"]);
    await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowUp"); await page.keyboard.press("Enter");
    same("done", await page.evaluate(() => { const e = document.getElementById("text"); return [e.selectionStart, e.selectionEnd, e.value, e.hasAttribute("aria-activedescendant")]; }), [0, 3, "abc", false]);
    await page.keyboard.press("Shift+F10"); await page.keyboard.type("x"); same("typed", [await value(page, "text"), await has(page)], ["x", 0]);
  },
  "a modal dialog and a closed shadow root": async () => {
    const page = await open();
    await page.evaluate(() => document.getElementById("dialog").showModal()); await set(page, "inside", "abc", 0);
    await right(page, "inside"); await pick(page, "selectAll"); same("in the dialog", await page.evaluate(() => document.getElementById("inside").selectionEnd), 3);
    await page.evaluate(() => document.getElementById("dialog").close());
    await page.locator("#host").click({ button: "right", position: { x: 20, y: 12 } }); await pick(page, "selectAll"); same("in the shadow root", await page.evaluate(() => [window.shadowField.selectionStart, window.shadowField.selectionEnd]), [0, 7]);
  },
  "a field in a closed shadow root is not given away, and a person's own answer stays a person's": async () => {
    const page = await open();
    await page.evaluate(() => { window.seen = []; for (const on of [window, document]) on.addEventListener("appmage:edit-menu", (e) => window.seen.push(e.detail.field), true); document.getElementById("host").setAttribute("data-human-only", ""); });
    await page.locator("#host").click({ button: "right", position: { x: 20, y: 12 } });
    same("open", await has(page), 1);
    same("events", await page.evaluate(() => window.seen.length), 0);
    same("a way from the page to the field", await page.evaluate(() => {
      const found = [], done = new Set(), next = [["menu", window.__appmageEditMenu], ["module", window.menuModule], ["element", document.querySelector(".os-edit-menu")]];
      while (next.length && done.size < 5000) {
        const [way, at] = next.pop();
        if (at === window.shadowField || at === window.shadowField.getRootNode()) { found.push(way); continue; }
        if (!at || !/^(?:object|function)$/u.test(typeof at) || done.has(at) || at === window || at === document || (at instanceof Node && way !== "element")) continue;
        done.add(at);
        for (const key of Reflect.ownKeys(at)) { let value; try { value = at[key]; } catch { continue; } next.push([`${way}.${String(key)}`, value]); }
        next.push([`${way}.__proto__`, Object.getPrototypeOf(at)]);
      }
      return found;
    }), []);
    same("only a person presses it", await page.evaluate(() => document.querySelector(".os-edit-menu").hasAttribute("data-human-only")), true);
    await page.keyboard.press("Escape"); await right(page, "text");
    same("elsewhere", await page.evaluate(() => [window.seen.length > 0, document.querySelector(".os-edit-menu").hasAttribute("data-human-only")]), [true, false]);
  },
  "a password that is shown still can't be copied from the menu": async () => {
    const page = await open();
    await page.locator("#password").focus(); await page.keyboard.type("secret"); await page.evaluate(() => { document.getElementById("password").type = "text"; });
    await right(page, "password"); same("entries", await items(page), "paste");
  },
  "a password that was shown before anybody touched it can't be copied from the menu": async () => {
    const page = await open();
    await page.evaluate(() => { const field = document.getElementById("password"); field.value = "secret"; field.type = "text"; });
    await right(page, "password"); same("entries", await items(page), "paste");
  },
  "a password shown in an open shadow root before anybody touched it can't be copied either": async () => {
    const page = await open();
    await page.evaluate(() => {
      const host = document.createElement("div"); host.id = "eye"; document.body.prepend(host);
      const root = host.attachShadow({ mode: "open" }); root.innerHTML = '<input type="password" value="secret"><input value="plain">';
      root.querySelector("input").type = "text";
    });
    await page.locator("#eye input").first().click({ button: "right" }); same("entries", await items(page), "paste");
    await page.keyboard.press("Escape");
    await page.locator("#eye input").nth(1).click({ button: "right" }); same("an ordinary field beside it", /copy/u.test(await items(page)), true);
  },
  "a field in an open shadow root: also what stands around that root counts": async () => {
    const page = await open();
    await page.evaluate(() => {
      window.seen = 0; window.addEventListener("appmage:edit-menu", () => { window.seen++; }, true);
      const add = (parent, id) => { const host = document.createElement("div"); host.id = id; parent.append(host); const root = host.attachShadow({ mode: "open" }); root.innerHTML = '<input value="one two">'; return host; };
      const person = document.createElement("div"); person.setAttribute("data-human-only", ""); document.body.prepend(person); add(person, "open-host");
      const outer = document.createElement("div"); outer.id = "outer"; document.body.prepend(outer);
      const closed = outer.attachShadow({ mode: "closed" }); window.menuModule.watchEditMenu(closed); add(closed, "inner");
    });
    await page.locator("#open-host").click({ button: "right", position: { x: 20, y: 12 } });
    same("only a person presses it", await page.evaluate(() => document.querySelector(".os-edit-menu")?.hasAttribute("data-human-only")), true);
    await page.keyboard.press("Escape"); await page.evaluate(() => { window.seen = 0; });
    await page.locator("#outer").click({ button: "right", position: { x: 20, y: 12 } });
    same("open inside closed", [await has(page), await page.evaluate(() => window.seen)], [1, 0]);
  },
  "an app changes the entries, or shows a menu of its own": async () => {
    const page = await open();
    await page.evaluate(() => document.getElementById("text").addEventListener("appmage:edit-menu", (e) => { e.detail.items = [{ id: "mine", label: "Mine", run: () => { window.ran = true; } }]; }));
    await right(page, "text"); same("entries", await items(page), "mine"); await pick(page, "mine"); same("ran", await page.evaluate(() => window.ran), true);
    await page.evaluate(() => document.getElementById("area").addEventListener("appmage:edit-menu", (e) => e.preventDefault()));
    await right(page, "area"); same("none", await has(page), 0);
  },
  "a paste that is refused is said": async () => {
    const page = await open();
    await page.evaluate(() => { document.execCommand = () => false; navigator.clipboard.readText = async () => { throw new DOMException("no", "NotAllowedError"); }; });
    await right(page, "text"); await pick(page, "paste"); await page.waitForTimeout(50);
    same("said", await page.evaluate(() => document.querySelector(".os-edit-menu[role=alert]")?.textContent), "Could not paste. Press Ctrl+V instead.");
  },
  "a long touch opens it, lifting the finger presses nothing, a short touch and a scroll don't": async () => {
    const page = await open({ hasTouch: true });
    await set(page, "text", "abc", 0);
    const touch = (type, x, y) => page.evaluate(([t, cx, cy]) => { const el = document.getElementById("text"); el.dispatchEvent(new PointerEvent(t, { pointerType: "touch", isPrimary: true, bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy })); }, [type, x, y]);
    await touch("pointerdown", 40, 40); await touch("pointerup", 40, 40); await page.waitForTimeout(600); same("short", await has(page), 0);
    await touch("pointerdown", 40, 40); await touch("pointermove", 40, 90); await page.waitForTimeout(600); same("scroll", await has(page), 0);
    await touch("pointerdown", 40, 40); await page.waitForTimeout(600); same("long", await has(page), 1);
    await touch("pointerup", 40, 40); await page.evaluate(() => document.querySelector(".os-edit-menu button:not([disabled])").click()); same("lifted", await has(page), 1);
    await page.locator('.os-edit-menu [data-edit="selectAll"]').tap(); same("tapped", [await has(page), await page.evaluate(() => document.getElementById("text").selectionEnd)], [0, 3]);
  },
  "the lock screen: no menu, and nothing shows what is in the field": async () => {
    const page = await open({}, "lock"), field = page.locator(".os-lock-screen input");
    same("fields", await field.evaluateAll((all) => all.map((input) => input.type)), ["password"]);
    await field.click({ button: "right" }); same("right button", await has(page), 0);
    await field.focus(); for (const keys of ["Shift+F10", "ContextMenu"]) { await page.keyboard.press(keys); same(keys, await has(page), 0); }
    await page.keyboard.type("typed"); same("typing works", await field.inputValue(), "typed");
    // Every button that isn't Unlock, also one that is hidden now, leaves the field a password field.
    await page.evaluate(() => { for (const button of document.querySelectorAll('.os-lock-screen :is(button, [role="button"], svg):not([type="submit"])')) button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    same("after every button", await field.evaluateAll((all) => all.map((input) => input.type)), ["password"]);
  },
  "it stays inside a small window, also from right to left": async () => {
    for (const dir of ["ltr", "rtl"]) {
      const page = await open({ viewport: { width: 330, height: 260 } });
      await page.evaluate((d) => { document.documentElement.dir = d; }, dir);
      for (const x of [2, 290]) { await page.locator("#text").click({ button: "right", position: { x, y: 5 } });
        const b = await page.locator(".os-edit-menu").boundingBox(); if (b.x < 0 || b.y < 0 || b.x + b.width > 330 || b.y + b.height > 260) throw new Error(`${dir} ${x}: ${JSON.stringify(b)}`); }
    }
  }
};
let failed = 0;
for (const [name, body] of Object.entries(CASES)) {
  try { await body(); process.stdout.write(`ok   ${name}\n`); } catch (error) { failed++; process.stdout.write(`FAIL ${name}\n     ${error.message.split("\n")[0]}\n`); }
}
await browser.close(); server.close();
process.exit(failed ? 1 : 0);
