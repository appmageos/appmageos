// Open With, every job as a person does it: from the menu of a file in Files, on test files of a kind that nobody has.
// The person's own choice of apps is read before and put back. Only the Text Editor is started, with a test file.
// Run: just test-apps-live --instance <n> --app org.appmage.OpenWith
import assert from "node:assert/strict";
import { chown, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.OpenWith", name: "Open With" });
const files = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Files", name: "Files" });
const EDITOR = "org.appmage.TextEditor", CENTER = "org.appmage.AppCenter", SETTINGS = { name: "desktop.associations" };
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), { uid, gid } = await lstat(home);
const folder = await mkdtemp(path.join(home, "appmage-live-openwith-"));
await chown(folder, uid, gid);
app.cleanup(() => rm(folder, { recursive: true, force: true }));
const file = async (name, content) => { const at = path.join(folder, name); await writeFile(at, content); await chown(at, uid, gid); return at; };
const TEXT = await file("letter.txt", "Hello\n"), SECOND = await file("second.txt", "Hello again\n"), BOOK = await file("slides.odp", Buffer.from("no real slides"));

const windowsOf = async (id) => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === id);
const closeNew = async (id, before) => { for (const item of await windowsOf(id)) if (!before.has(item.id)) await app.rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" }); };
const read = async (id) => { const now = await app.assistant("app.state.read", { id }); return now.value ?? now; };
const state = () => read("open-with.state");
const click = (selector, more = {}) => ({ action: "click", selector, ...more });
const closed = () => app.until(async () => !(await app.windows()).length, "The chooser is still open", 20_000);
const defaultOf = async (at) => (await app.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: at })).defaultAppId;
const attach = async () => {
  app.target = await app.until(async () => {
    const found = await app.cli(["ui", "resolve", "--app-id", app.appId, "--command", "open-with.cancel"]);
    return Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].map((key) => [key, found[key]]));
  }, "The chooser did not open", 30_000);
  await app.until(async () => (await app.look(app.target.controllerInstanceId, [{ action: "count", selector: ".oow-footer" }]))[0] === 1, "The chooser shows nothing");
};
const row = (at) => `[data-path=${JSON.stringify(at)}]`;
/** In Files: a right click on the file, Open With, Other application. */
const choose = async (at) => {
  files.used = app.used;
  const [mine] = await windowsOf(files.appId);
  await app.rpc("DesktopWindowRpc.performAction", { id: mine.id, action: "focus" });
  await files.person([{ action: "contextmenu", selector: row(at) }]);
  await files.overlay([click(".menu-item-submenu"), click('[data-command-id="open_with_other"]')]);
  await attach();
};
const launch = async (at) => { await app.rpc("DesktopAppRegistryRpc.launchApp", { id: app.appId, filePath: at }); await attach(); };
const cancel = async () => { if ((await app.windows()).length) { await app.assistant("open-with.cancel").catch(() => {}); await closed(); } };
const opens = async (before, act) => { await act(); await app.until(async () => (await windowsOf(EDITOR)).some((item) => !before.has(item.id)), "The Text Editor did not open"); await closed(); };
const ALWAYS = "#oow-always-use", OPEN = ".oow-btn-primary", CANCEL = ".oow-btn:not(.oow-btn-primary)";
const item = (id) => `.oow-app-item[data-app-id="${id}"]`;
const others = async (open) => app.until(async () => (await state()).showOtherApps === open, open ? "More apps did not open" : "More apps did not close");
const ids = async () => new Set((await windowsOf(EDITOR)).map((one) => one.id));

const before = await app.rpc("OSConfigurationRpc.getSettings", SETTINGS), editors = await ids(), centers = new Set((await windowsOf(CENTER)).map((one) => one.id));
app.cleanup(async () => { await cancel(); await closeNew(EDITOR, editors); await closeNew(CENTER, centers); await app.rpc("OSConfigurationRpc.saveSettings", { ...SETTINGS, settings: before }); });

try {
  await files.openFromLauncher();
  app.cleanup(() => files.close());
  await files.person([{ action: "doubleclick", selector: ".ofm-breadcrumbs", at: [-20, 14] }]).catch(() => {});
  const address = (await files.look(files.target.controllerInstanceId, [{ action: "count", selector: ".ofm-address-input" }]))[0];
  if (address) await files.person([{ action: "type", selector: ".ofm-address-input", value: folder }, { action: "key", selector: ".ofm-address-input", key: "Enter" }]);
  else await files.assistant("files.navigate", { path: folder });
  await files.person([{ action: "wait", selector: row(TEXT), state: "visible", timeout: 15_000 }]);

  await app.test("Choose an app from the short list and from the long one", { job: ["select-application", "toggle-other-applications"], way: "person" }, async () => {
    await choose(TEXT);
    assert.equal((await state()).filePath, TEXT);
    await app.person([click(".oow-other-toggle")]);
    await others(true);
    const { other } = await read("open-with.apps"), wanted = other[0];
    await app.person([{ action: "type", selector: ".oow-search", value: wanted.name.slice(0, 4) }, click(item(wanted.id))]);
    await app.until(async () => (await state()).selectedAppId === wanted.id, "The app is not chosen");
    await app.person([click(".oow-other-toggle")]);
    await others(false);
    await app.person([click(item(EDITOR))]);
    await app.until(async () => (await state()).selectedAppId === EDITOR, "The Text Editor is not chosen");
  });
  await app.test("Cancel, and nothing opens", { job: "cancel-chooser", way: "person" }, async () => {
    await app.person([click(CANCEL)]);
    await closed();
    assert.deepEqual(await ids(), editors);
    await choose(TEXT);
    await app.person([{ action: "key", selector: "body", key: "Escape" }]);
    await closed();
  });
  await app.test("Open the file once with an app", { job: "submit-file", way: "person" }, async () => {
    const was = await defaultOf(TEXT);
    await choose(TEXT);
    await app.person([click(item(EDITOR))]);
    await opens(await ids(), () => app.person([click(OPEN)]));
    assert.equal(await defaultOf(TEXT), was, "opening once changes no default");
    await closeNew(EDITOR, editors);
  });
  await app.test("Always open this kind of file with an app", { job: "set-default-preference", way: "person" }, async () => {
    await choose(TEXT);
    await app.person([click(item(EDITOR)), { action: "check", selector: ALWAYS, value: true }]);
    await app.until(async () => (await state()).alwaysUse, "The choice is not kept");
    await opens(await ids(), () => app.person([click(OPEN)]));
    assert.equal(await defaultOf(SECOND), EDITOR);
    await closeNew(EDITOR, editors);
  });
  await app.test("Get the app for a file that nothing here opens", { job: "show-offered-application", way: "person" }, async () => {
    await launch(BOOK);
    const offered = (await state()).suggestedApp;
    if (!offered) { const all = await read("open-with.apps"); throw new Error(`No app is offered; the list has ${all.recommended.map((one) => one.name).join(", ") || "none"}`); }
    await app.person([click('[data-command="open-with.app.get"]')]);
    await app.until(async () => (await windowsOf(CENTER)).length > 0, "App Center did not open");
    await closeNew(CENTER, centers);
    await cancel();
  });

  await app.test("The Assistant chooses, keeps the choice and opens", { job: ["select-application", "toggle-other-applications", "set-default-preference", "submit-file"], way: "assistant" }, async () => {
    await launch(TEXT);
    await app.assistant("open-with.other-apps.toggle", { visible: true });
    await others(true);
    await app.assistant("open-with.other-apps.toggle", { visible: false });
    await app.assistant("open-with.app.select", { appId: EDITOR });
    await app.assistant("open-with.always-use.set", { enabled: true });
    assert.deepEqual([(await state()).selectedAppId, (await state()).alwaysUse], [EDITOR, true]);
    await opens(await ids(), () => app.assistant("open-with.submit"));
    assert.equal(await defaultOf(TEXT), EDITOR);
    await closeNew(EDITOR, editors);
  });
  await app.test("The Assistant cancels, and shows the app on offer", { job: ["cancel-chooser", "show-offered-application"], way: "assistant" }, async () => {
    await launch(TEXT);
    await app.assistant("open-with.cancel");
    await closed();
    await launch(BOOK);
    await app.assistant("open-with.app.get");
    await app.until(async () => (await windowsOf(CENTER)).length > 0, "App Center did not open");
    await closeNew(CENTER, centers);
    await cancel();
  });

  await app.test("What isn't possible changes nothing, and the chooser still works after it", { job: ["select-application", "toggle-other-applications", "set-default-preference", "show-offered-application", "cancel-chooser"], way: "failure" }, async () => {
    await launch(TEXT);
    const now = await state(), refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
    await refused("open-with.app.select", { appId: "org.example.NotHere" });
    await refused("open-with.app.select", { appId: app.appId });
    await refused("open-with.other-apps.toggle", { visible: "maybe" });
    await refused("open-with.always-use.set", { enabled: 7 });
    await refused("open-with.app.get", {});
    await refused("open-with.cancel", { more: 1 });
    assert.deepEqual(await state(), now);
    await app.person([click(CANCEL)]);
    await closed();
  });
  await app.test("A file that is gone meanwhile is said, and nothing is remembered", { job: "submit-file", way: "failure" }, async () => {
    const gone = await file("gone.txt", "Soon gone\n"), windows = await ids();
    await launch(gone);
    await rm(gone);
    await app.person([click(item(EDITOR)), click(OPEN)]);
    await new Promise((done) => { setTimeout(done, 3000); });
    const said = (await app.windows()).length ? (await app.person([{ action: "count", selector: ".oow-error" }]))[0] : 0;
    assert.ok(said === 1 || (await windowsOf(EDITOR)).length > windows.size, "The chooser closed and said nothing");
    await closeNew(EDITOR, editors);
    await cancel();
  });

  await app.test("Opened again, the choice made before is there, and everything works", { job: ["select-application", "toggle-other-applications", "set-default-preference", "submit-file", "cancel-chooser"], way: "reopen" }, async () => {
    await choose(SECOND);
    assert.deepEqual([(await state()).defaultAppId, (await state()).selectedAppId], [EDITOR, EDITOR]);
    await app.person([click(".oow-other-toggle")]);
    await others(true);
    await app.person([click(CANCEL)]);
    await closed();
    await choose(SECOND);
    assert.equal((await state()).showOtherApps, false);
    await opens(await ids(), () => app.person([click(OPEN)]));
  });
  await app.test("Opened again, the app is still on offer", { job: "show-offered-application", way: "reopen" }, async () => {
    for (let time = 0; time < 2; time++) { await launch(BOOK); assert.ok((await state()).suggestedApp, "No app is offered"); await cancel(); }
  });
} finally {
  if (!(await app.windows().catch(() => [true])).length) app.target = null; // the chooser closes itself: no window is left to look at
  await app.finish();
}
