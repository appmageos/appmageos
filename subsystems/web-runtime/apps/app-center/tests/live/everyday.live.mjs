// App Center, the everyday jobs as a person does them: find an app, look at its details, open it, hide it,
// install a small app and remove it again. Each job is also done the Assistant's way, has one failure case
// and is checked outside the window: in the list of open windows, in the installed apps and on the disk.
// The app that is installed is Loupe, a small picture viewer from the curated list; when it was there before, nothing is installed
// or removed and the case says so. What it needs to run (a shared runtime) stays, as after any removal.
// Run: just test-apps-live --instance <n> --app org.appmage.AppCenter
import assert from "node:assert/strict";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.AppCenter", name: "App Center" });
// One of the apps of the system that App Center lists.
const EDITOR = "org.appmage.TextEditor";
const SMALL = { provider: "flatpak", id: "org.gnome.Loupe", name: "Loupe" };
const SEARCH = 'input[data-command="appcenter.search.set"]';
const VIEW = (view) => `[data-command="appcenter.view.set"][data-value="${view}"]`;
const row = (id) => `.ac-list-row[data-app-id=${JSON.stringify(id)}]`;
const MODAL = ".ac-modal-backdrop";
const INSTALL_MS = 15 * 60_000;

const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const state = async (id = "appcenter.state", input = {}) => (await app.assistant("app.state.read", { id, input })).value;
const settled = () => app.until(async () => { const now = await state(); return now.ready && !now.busy && now; }, "App Center is still loading", 150_000);
const list = async (query) => (await state("appcenter.catalog", { query, limit: 100 })).rows;
const listed = async (id) => (await list(id)).find((item) => item.id === id);
const windowsOf = async (id) => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === id);
// App Center keeps the person's Flatpak apps where appmage_user_dirs.py says, not in Flatpak's usual folder.
const FLATPAK_DIR = (await readFile(`/run/appmage/user-dirs/${process.argv[2]}.env`, "utf8").catch(() => "")).match(/^FLATPAK_USER_DIR=(\/.+)$/mu)?.[1] || path.join(home, ".local/share/flatpak");
const onDisk = (id) => lstat(path.join(FLATPAK_DIR, "app", id)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
const installed = async (id) => (await app.rpc("AppCenterRpc.listInstalled", { provider: SMALL.provider })).some((item) => item.id === id);
const show = async (view) => { await app.person([{ action: "wait", selector: VIEW(view), state: "visible" }, { action: "click", selector: VIEW(view) }]); await app.until(async () => (await state()).view === view, `The view ${view} did not open`); await settled(); };
const search = async (text) => { await app.person([{ action: "type", selector: SEARCH, value: text }]); await app.until(async () => (await state()).filters.query === text, "The search was not taken"); await settled(); };
const closeEditor = async () => {
  for (const item of await windowsOf(EDITOR)) await app.rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
  await app.until(async () => !(await windowsOf(EDITOR)).length, "Text Editor did not close");
};
const taskEnds = async (id, wanted, what) => {
  const task = await app.until(async () => (await state("appcenter.tasks")).tasks.find((item) => item.id === id && ["completed", "failed", "cancelled"].includes(item.status)), what, INSTALL_MS);
  assert.equal(task.status, wanted, task.error || task.problem || "");
};

let hidden = false; // the source of Text Editor while this run hides it
let ours = false; // installed by this run
try {
  await app.test("Library shows Text Editor when its name is typed", { job: ["switch-view", "search-catalog"], way: "person" }, async () => {
    await app.openFromLauncher();
    await settled();
    await show("manage");
    await search("text ed");
    await app.person([{ action: "wait", selector: row(EDITOR), state: "visible" }]);
  });
  await app.test("The Assistant switches the view and searches", { job: ["switch-view", "search-catalog"], way: "assistant" }, async () => {
    await app.assistant("appcenter.view.set", { view: "discover" });
    assert.equal((await settled()).view, "discover");
    await app.assistant("appcenter.view.set", { view: "manage" });
    await app.assistant("appcenter.search.set", { query: "text editor" });
    await settled();
    assert.ok(await listed(EDITOR));
  });
  await app.test("Words no app has show no app, and an unknown view is refused", { job: ["switch-view", "search-catalog"], way: "failure" }, async () => {
    await search("zzqqzz");
    assert.equal((await list("")).length, 0);
    await assert.rejects(app.assistant("appcenter.view.set", { view: "nowhere" }));
    assert.equal((await state()).view, "manage");
    await search("text ed");
  });

  await app.test("A click on the app shows its details, the cross closes them", { job: ["view-app-details", "close-dialog"], way: "person" }, async () => {
    await app.person([{ action: "wait", selector: row(EDITOR), state: "visible" }, { action: "click", selector: row(EDITOR) }, { action: "wait", selector: MODAL, state: "visible" }]);
    assert.match((await app.person([{ action: "text", selector: MODAL }]))[0], /Text Editor/u);
    await app.person([{ action: "click", selector: `${MODAL} .close` }, { action: "wait", selector: MODAL, state: "absent" }]);
  });
  await app.test("The Assistant opens and closes the details", { job: ["view-app-details", "close-dialog"], way: "assistant" }, async () => {
    const { provider } = await listed(EDITOR);
    await app.assistant("appcenter.details.open", { provider, id: EDITOR });
    assert.equal((await state()).detail.open, true);
    await app.assistant("appcenter.details.close");
    assert.equal((await state()).detail.open, false);
  });
  await app.test("Details of an app that is not listed are refused", { job: ["view-app-details", "close-dialog"], way: "failure" }, async () => {
    await assert.rejects(app.assistant("appcenter.details.open", { provider: "flatpak", id: "no.such.app" }));
    assert.equal((await state()).detail.open, false);
  });

  await app.test("Open starts Text Editor", { job: "open-app", way: "person" }, async () => {
    assert.equal((await windowsOf(EDITOR)).length, 0, "Text Editor must be closed before this case");
    await app.person([{ action: "click", selector: `${row(EDITOR)} .ac-launch` }]);
    await app.until(async () => (await windowsOf(EDITOR)).length === 1, "Text Editor did not open");
    await closeEditor();
  });
  await app.test("The Assistant starts it too", { job: "open-app", way: "assistant" }, async () => {
    const { provider } = await listed(EDITOR);
    await app.assistant("appcenter.app.launch", { provider, id: EDITOR });
    await app.until(async () => (await windowsOf(EDITOR)).length === 1, "Text Editor did not open");
    await closeEditor();
  });
  await app.test("An app that is not listed is not started", { job: "open-app", way: "failure" }, async () => {
    await assert.rejects(app.assistant("appcenter.app.launch", { provider: "flatpak", id: "no.such.app" }));
  });

  await app.test("Hide and show an app again", { job: "hide-app", way: "person" }, async () => {
    assert.equal((await listed(EDITOR)).hidden === true, false, "Text Editor is hidden already; this setting of the person is left alone");
    const button = `${row(EDITOR)} .ac-hide-app`;
    hidden = (await listed(EDITOR)).provider;
    await app.person([{ action: "click", selector: button }]);
    await app.until(async () => (await listed(EDITOR))?.hidden === true, "Text Editor is not hidden");
    await app.person([{ action: "wait", selector: button, state: "visible" }, { action: "click", selector: button }]);
    await app.until(async () => (await listed(EDITOR))?.hidden !== true, "Text Editor stays hidden");
    hidden = false;
  });
  await app.test("The Assistant hides it; it stays so until the end", { job: "hide-app", way: "assistant" }, async () => {
    const { provider } = await listed(EDITOR);
    hidden = (await listed(EDITOR)).provider;
    await app.assistant("appcenter.app.hidden.set", { provider, id: EDITOR, hidden: true });
    assert.equal((await listed(EDITOR)).hidden, true);
  });
  await app.test("An app that is not listed can't be hidden", { job: "hide-app", way: "failure" }, async () => {
    await assert.rejects(app.assistant("appcenter.app.hidden.set", { provider: "flatpak", id: "no.such.app", hidden: true }));
  });

  const change = ["install-app", "uninstall-app"];
  const before = await installed(SMALL.id).catch(() => null);
  if (app.target && before === false) await app.assistant("appcenter.view.set", { view: "discover" }).then(() => app.assistant("appcenter.search.set", { query: SMALL.name })).then(settled).catch(() => {});
  const offered = app.target && before === false && (await listed(SMALL.id).catch(() => null))?.canInstall;
  if (!offered) {
    for (const way of ["person", "assistant", "failure"]) app.notRun("Install a small app and remove it", { job: change, way }, before ? `${SMALL.name} was installed before; it is left alone` : `${SMALL.name} is not offered here (no internet, or no Flatpak source)`);
  } else {
    await app.test("Without a yes nothing is installed", { job: change, way: "failure" }, async () => {
      ours = true; // so it goes again at the end, should the refusal ever fail
      await assert.rejects(app.assistant("appcenter.app.change", { operation: "install", ...pick(SMALL), confirm: false }));
      await assert.rejects(app.assistant("appcenter.app.change", { operation: "uninstall", ...pick(SMALL), confirm: true }));
      assert.equal(await onDisk(SMALL.id), false);
      ours = false;
    });
    const card = `.ac-card[data-app-id=${JSON.stringify(SMALL.id)}]`;
    await app.test("Install with a click, and Remove after the question", { job: change, way: "person" }, async () => {
      ours = true;
      await app.person([{ action: "wait", selector: `${card} .ac-action`, state: "visible" }, { action: "click", selector: `${card} .ac-action` }]);
      await app.until(() => installed(SMALL.id), "The app was not installed", INSTALL_MS);
      assert.equal(await onDisk(SMALL.id), true);
      await show("manage");
      await search(SMALL.name);
      const remove = `${row(SMALL.id)} .ac-action[data-installed="true"]`;
      await app.person([{ action: "wait", selector: remove, state: "visible", timeout: 30_000 }, { action: "click", selector: remove }]);
      await app.overlay([{ action: "wait", selector: '.oud-actions [data-action="confirm"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="confirm"]' }]);
      await app.until(async () => !(await onDisk(SMALL.id)), "The app is still on the disk", 120_000);
      ours = false;
    });
    await app.test("The Assistant installs and removes it", { job: change, way: "assistant" }, async () => {
      await app.assistant("appcenter.view.set", { view: "discover" });
      await app.assistant("appcenter.search.set", { query: SMALL.name });
      await settled();
      ours = true;
      await taskEnds((await app.assistant("appcenter.app.change", { operation: "install", ...pick(SMALL), confirm: true })).taskId, "completed", "The installation did not end");
      assert.equal(await onDisk(SMALL.id), true);
      await settled();
      await taskEnds((await app.assistant("appcenter.app.change", { operation: "uninstall", ...pick(SMALL), confirm: true })).taskId, "completed", "The removal did not end");
      assert.equal(await onDisk(SMALL.id), false);
      ours = false;
    });
  }

  await app.test("After closing and opening again all of it is still so", { job: ["switch-view", "search-catalog", "view-app-details", "close-dialog", "open-app", "hide-app", ...change], way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await settled();
    await show("manage");
    await search("text ed");
    assert.equal((await listed(EDITOR)).hidden, true, "still hidden");
    if (before === false) assert.equal(await installed(SMALL.id), false, "still removed");
    await app.person([{ action: "click", selector: row(EDITOR) }, { action: "wait", selector: MODAL, state: "visible" }, { action: "click", selector: `${MODAL} .close` }]);
    await app.person([{ action: "click", selector: `${row(EDITOR)} .ac-launch` }]);
    await app.until(async () => (await windowsOf(EDITOR)).length === 1, "Text Editor did not open");
    await closeEditor();
  });
} finally {
  app.cleanup(async () => { if (hidden) await app.rpc("AppCenterRpc.unhideApp", { provider: hidden, appId: EDITOR }); });
  app.cleanup(async () => {
    if (!ours || !(await installed(SMALL.id))) return;
    await app.rpc("AppCenterRpc.uninstall", { provider: SMALL.provider, appId: SMALL.id });
    await app.until(async () => !(await onDisk(SMALL.id)), "The test app is still installed", 120_000);
  });
  await app.finish();
}

function pick({ provider, id }) { return { provider, id }; }
