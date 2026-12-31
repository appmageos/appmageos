// Browser: a page gets everything that is typed in it. Typing fast, held keys, copy and paste, going to another window
// and back with a key held, from the address bar into the page, and the keys of a remote desktop (its own program,
// started here for this person; no session with another device).
// Run: just test-app-script <instance> <uid> browser/tests/live/typing.live.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, chown, mkdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import net from "node:net";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Browser", name: "Browser" });
app.restoresWindows = true;
const uid = Number(app.uid), run = Date.now().toString(36), OTHER = "org.appmage.Calculator";
const PAGE = `<!doctype html><meta charset=utf-8><title>Typing ${run}</title><style>*{margin:0}textarea{display:block;width:100vw;height:90vh;font-size:20px}</style><textarea id="field" spellcheck="false"></textarea>
<script>document.body.dataset.keys = ""; for (const type of ["keydown", "keyup"]) addEventListener(type, (e) => { document.body.dataset.keys += " " + type[3] + e.key; }, true);</script>`;
const server = createServer((request, response) => { response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); response.end(PAGE); });
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
app.cleanup(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
const url = `http://127.0.0.1:${server.address().port}/`;
const active = async () => (await app.assistant("app.state.read", { id: "browser.state", input: {} })).value.activeTabId;
const inPage = async (script) => (await app.rpc("OsBrowserRpc.evaluateJs", { tabId: await active(), script })).result;
const keys = async (...steps) => { await app.hands.do(steps); app.used.real += 1; };
/** The keys the page got, as "da" and "ua"; the space key is "d" and "u". */
const pressed = async () => (await inPage("document.body.dataset.keys")).slice(1).split(/ (?=[du])/u);
const text = () => inPage('document.getElementById("field").value');
/** An empty field with the keyboard in it, put there by a click. */
const empty = async (value = "") => {
  await inPage(`{ const field = document.getElementById("field"); field.value = ${JSON.stringify(value)}; field.setSelectionRange(0, 0); } 1`);
  await keys({ click: [0.5, 0.5] }, { key: "Control+Home" }, { wait: 0.3 }); await inPage("document.body.dataset.keys = ''; 1");
};
const test = (name, work, job = "page-type") => app.test(name, { job, way: "person" }, work);
const others = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((one) => one.appId === OTHER);

/** The program that presses the keys of a remote desktop, for this person's own screen. */
const remote = async (program) => {
  const id = `appmage-live-${run}-${program.length}`, folder = `/run/appmage/remote-sessions/${id}`, runtime = `/run/user/${uid}`;
  await mkdir(folder, { mode: 0o700 }); await chown(folder, uid, uid); app.cleanup(() => rm(folder, { recursive: true, force: true }));
  const display = (await readdir(runtime)).find((name) => /^wayland-\d+$/u.test(name)), { stdout } = await promisify(execFile)("id", ["-nu", String(uid)]);
  const child = spawn("runuser", ["-u", stdout.trim(), "--", "env", `XDG_RUNTIME_DIR=${runtime}`, `WAYLAND_DISPLAY=${display}`, program, id], { stdio: "ignore" });
  app.cleanup(() => { child.kill(); });
  await app.until(() => access(`${folder}/input.sock`).then(() => true, () => false), "The remote desktop's keyboard did not start", 8000);
  const socket = net.connect(`${folder}/input.sock`); await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  app.cleanup(() => { socket.destroy(); });
  return async (...codes) => { for (const code of codes) for (const state of ["down", "up"]) { socket.write(`${JSON.stringify({ type: "key", code, state })}\n`); await new Promise((resolve) => { setTimeout(resolve, 40); }); } };
};
const remoteTypes = async (program) => {
  if (await inPage("location.href") !== url) { await app.assistant("browser.navigate", { url }); await app.until(async () => await inPage("document.title") === `Typing ${run}`, "The page is not shown", 15_000); }
  const press = await remote(program);
  await empty(); await press("KeyR", "KeyE", "KeyM", "KeyO", "KeyT", "KeyE", "Enter", "KeyO", "KeyK"); await keys({ wait: 0.6 });
  assert.equal(await text(), "remote\nok");
  // The same letters again after the address bar has had them.
  await keys({ key: "Control+l" }, { wait: 0.4 }); await press("KeyR", "KeyE", "KeyM"); await keys({ wait: 0.4 }, { key: "Escape" }, { wait: 0.4 });
  assert.equal(await text(), "remote\nok", "the page got what was typed in the address bar");
  await empty(); await press("KeyR", "KeyE", "KeyM", "Enter", "KeyE"); await keys({ wait: 0.6 }); assert.equal(await text(), "rem\ne");
};

try {
  await app.openFromLauncher(); await app.assistant("browser.navigate", { url });
  await app.until(async () => await inPage("document.title") === `Typing ${run}`, "The page is not shown", 15_000);
  await test("Typing fast, the next key before the last is let go", async () => {
    const line = "the quick brown fox jumps over the lazy dog and then it runs away from here ".repeat(4);
    await empty(); await keys({ fast: line }, { wait: 0.8 }); assert.equal(await text(), line);
    const got = await pressed(); for (const way of ["d", "u"]) assert.equal(got.filter((key) => key[0] === way).length, line.length);
  });
  await test("A letter held down", async () => {
    await empty(); await keys({ key: "h", hold: 1.5 }, { wait: 0.4 }); const after = await text(); assert.match(after, /^h{8,}$/u);
    await keys({ wait: 0.6 }); assert.equal(await text(), after, "it goes on after the key was let go"); assert.equal((await pressed()).at(-1), "uh");
  });
  await test("Arrows held, with Shift, and copy and paste", async () => {
    await empty("abcdefghijklmnopqrstuvwxyz"); await keys({ key: "Right", hold: 1.5 }, { wait: 0.3 }); assert.ok(await inPage("document.getElementById('field').selectionStart") > 8, "the held arrow did not move on");
    await keys({ key: "Home" }, { key: "Shift+Right" }, { key: "Shift+Right" }, { key: "Shift+Right" }, { key: "Control+c" }, { key: "End" }, { key: "Control+v" }, { key: "Control+v" }, { wait: 0.4 });
    assert.equal(await text(), "abcdefghijklmnopqrstuvwxyzabcabc");
    await keys({ key: "Home" }, { key: "Shift+Right", hold: 1.2 }, { key: "Control+x" }, { wait: 0.4 }); assert.ok((await text()).length < 25, "the held Shift and arrow did not select");
  });
  await test("Another window and back while a key is held", async () => {
    app.cleanup(async () => { for (const { id } of await others()) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }); });
    assert.equal((await others()).length, 0, "Calculator is already open");
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id: OTHER }); await app.until(async () => (await others()).length === 1, "Calculator did not open", 15_000); await keys({ wait: 1.5 }, { key: "Alt+Tab" }, { wait: 1 });
    const there = async () => await inPage("document.hasFocus()");
    for (const early of [true, false]) {
      await empty(); assert.equal(await there(), true, "the Browser is not in front");
      await keys({ down: "g" }, { wait: 0.1 }, { key: "Alt+Tab" }, { wait: 1 }); assert.equal(await there(), false, "the other window did not come");
      if (early) await keys({ up: "g" });
      await keys({ key: "Alt+Tab" }, { wait: 1 }); if (!early) await keys({ up: "g" });
      await keys({ wait: 0.3 }); const before = await text(); assert.equal(await there(), true, "the Browser did not come back");
      await keys({ wait: 0.6 }); assert.equal(await text(), before, "the letter goes on by itself");
      await keys({ text: "gag" }, { wait: 0.4 }); assert.equal(await text(), `${before}gag`);
    }
  });
  await test("From the address bar into the page, typing at once", async () => {
    // With suggestions shown the first click closes them, the next one is the page's.
    await empty(); await keys({ key: "Control+l" }, { click: [0.5, 0.5] }, { text: "abc " }, { key: "Control+l" }, { text: "abc" }, { click: [0.5, 0.5] }, { click: [0.5, 0.5] }, { text: "cab" }, { wait: 0.4 }); assert.equal(await text(), "abc cab");
    await inPage("document.body.dataset.keys = ''; 1"); await keys({ key: "Control+l" }, { down: "Right" }, { click: [0.5, 0.5] }, { wait: 0.8 }, { up: "Right" }, { wait: 0.3 });
    assert.ok(!(await pressed()).some((key) => key.includes("Arrow")), "a key held since the address bar reached the page");
    await keys({ text: "bb" }, { wait: 0.4 }); assert.equal(await text(), "abc cabbb");
  });
  await test("The keys of a remote desktop", () => remoteTypes("/usr/lib/appmage/appmage-remote-inputd"));
  await test("Accents with dead keys, on a second keyboard layout", async () => {
    const read = () => app.rpc("OSConfigurationRpc.getKeyboardState"), plain = (list) => list.map(({ layout, variant }) => ({ layout, variant: variant || "" }));
    const before = await read(), own = plain(before.layouts), back = () => app.rpc("OSConfigurationRpc.setKeyboardLayouts", { layouts: own, ...(before.switchKey && before.switchKey !== "other" ? { switchKey: before.switchKey } : {}) });
    app.cleanup(back);
    await app.rpc("OSConfigurationRpc.setKeyboardLayouts", { layouts: [...own, { layout: "us", variant: "intl" }], switchKey: "super-space" }); await keys({ wait: 1.5 });
    const accents = `'e~n"o`; // é, ñ and ö on this layout
    await empty(); await keys({ text: accents }, { wait: 0.4 }); assert.equal(await text(), accents, "the first layout is not the one before");
    await empty(); await keys({ key: "Super+Space" }, { wait: 1 }, { click: [0.5, 0.5] }, { text: accents }, { wait: 0.4 }); assert.equal(await text(), "éñö");
    await empty(); await keys({ key: "Control+l" }, { wait: 0.5 }, { click: [0.5, 0.5] }, { text: `${accents} abc` }, { wait: 0.4 }); assert.equal(await text(), "éñö abc", "right after the address bar had the keyboard");
    await empty(); await keys({ key: "Control+l" }, { wait: 0.5 }, { text: accents }, { wait: 0.5 }, { key: "Escape" }, { key: "Escape" }, { click: [0.5, 0.5] }, { click: [0.5, 0.5] }, { text: accents }, { wait: 0.4 }); assert.equal(await text(), "éñö", "after the same accents in the address bar");
    await keys({ key: "Super+Space" }, { wait: 0.6 }); await back(); await keys({ wait: 1.5 }); assert.deepEqual(plain((await read()).layouts), own);
    await empty(); await keys({ text: accents }, { wait: 0.4 }); assert.equal(await text(), accents, "the layout is still there");
  });
  const zero = "/tmp/appmage-live-input-zero";
  if (await access(zero).then(() => true, () => false)) await test("Keys that carry no time", () => remoteTypes(zero));
} finally {
  await app.assistant("browser.navigate", { url: "about:newtab" }).catch(() => {}); await app.hands?.do([{ wait: 1 }, { key: "Control+l" }]).catch(() => {});
  for (const page of (await app.assistant("browser.history.search", { query: url.slice(7) }).catch(() => ({ pages: [] }))).pages) await app.assistant("browser.history.remove", { url: page.url }).catch(() => {});
  await app.finish();
}
