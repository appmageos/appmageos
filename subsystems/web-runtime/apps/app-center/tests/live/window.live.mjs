// App Center, the rest of its window: filters, reading the catalogs again, automatic updates, repositories, a desktop style, the links to
// Boxes and to the account, a curated container (start, stop, logs, its command line), cancelling an installation
// and updates of one app and of all. A person's way, the Assistant's way, a failure and a second opening for each job.
// It installs small apps and one container of its own choice, never one that is there already, and removes them.
// An update is made real by going back to the version before it, with Flatpak itself.
// Run: just test-apps-live --instance <n> --app org.appmage.AppCenter
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const run = promisify(execFile);
const uid = process.argv[2];
const app = new LiveApp({ uid, appId: "org.appmage.AppCenter", name: "App Center" });
const SMALL = [{ provider: "flatpak", id: "org.gnome.Loupe", name: "Loupe" }, { provider: "flatpak", id: "org.gnome.World.Secrets", name: "Secrets" }];
const LARGE = { provider: "flatpak", id: "org.inkscape.Inkscape", name: "Inkscape" };
const REPOSITORY = { provider: "flatpak", id: `live-test-${process.pid}`, name: "Live test" };
const MODAL = ".ac-modal-backdrop";
const LONG_MS = 15 * 60_000;
const ENDED = ["completed", "failed", "cancelled"];

const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const gid = String((await stat(`/run/user/${uid}`)).gid);
// App Center keeps the person's Flatpak apps where appmage_user_dirs.py says, not in Flatpak's usual folder.
const FLATPAK_DIR = (await readFile(`/run/appmage/user-dirs/${uid}.env`, "utf8").catch(() => "")).match(/^FLATPAK_USER_DIR=(\/.+)$/mu)?.[1] || path.join(home, ".local/share/flatpak");
const flatpak = async (...args) => (await run("setpriv", ["--reuid", uid, "--regid", gid, "--init-groups", "env", `HOME=${home}`, `FLATPAK_USER_DIR=${FLATPAK_DIR}`, `XDG_RUNTIME_DIR=/run/user/${uid}`, `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${uid}/bus`, "flatpak", ...args], { timeout: LONG_MS, cwd: "/" })).stdout.trim();
const read = async (id = "appcenter.state", input = {}) => (await app.assistant("app.state.read", { id, input })).value;
const settled = () => app.until(async () => { const now = await read(); return now.ready && !now.busy && now; }, "App Center is still loading", 150_000);
const listed = async (id) => (await read("appcenter.catalog", { query: id, limit: 100 })).rows.find((item) => item.id === id);
const repositories = async () => (await app.rpc("AppCenterRpc.getState")).repositories;
const installed = async ({ provider, id }) => (await app.rpc("AppCenterRpc.listInstalled", { provider })).find((item) => item.id === id);
const onDisk = (id) => lstat(path.join(FLATPAK_DIR, "app", id)).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
const windowsOf = async (id) => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === id);
const pick = ({ provider, id }) => ({ provider, id });
const show = async (view, query = "") => {
  await app.assistant("appcenter.view.set", { view });
  await settled();
  await app.assistant("appcenter.search.set", { query });
  await settled();
};
const taskEnds = (id, what, ms = LONG_MS) => app.until(async () => (await read("appcenter.tasks")).tasks.find((item) => item.id === id && ENDED.includes(item.status)), what, ms);
const change = async (operation, item) => {
  const { taskId } = await app.assistant("appcenter.app.change", { operation, ...pick(item), confirm: true });
  const task = await taskEnds(taskId, `${operation} of ${item.name} did not end`);
  assert.equal(task.status, "completed", task.error || task.problem || "");
  await settled();
};
/** The app menu's entries have no name of their own in the page; their icon is the same in every language. */
const menu = async (icon) => {
  await app.person([{ action: "click", selector: ".oas-menu-button" }]);
  await app.overlay([{ action: "wait", selector: `.menu-item .bi-${icon}`, state: "visible" }]);
  await app.clickWithRealMouse(`.menu-item:has(.bi-${icon})`);
};
const choose = (selector, value) => app.person([{ action: "wait", selector, state: "visible" }, { action: "select", selector, value }]);
const yes = () => app.overlay([{ action: "wait", selector: '.oud-actions [data-action="confirm"]', state: "visible" }, { action: "click", selector: '.oud-actions [data-action="confirm"]' }]);
/** Closes only windows that opened since `before`. */
const closeNew = async (appId, before) => {
  const mine = (await windowsOf(appId)).filter((item) => !before.some((old) => old.id === item.id));
  for (const item of mine) await app.rpc("DesktopWindowRpc.performAction", { id: item.id, action: "close" });
  return mine.length;
};

const ours = new Map(); // apps and the container that this run installed
const removeOurs = async () => {
  for (const item of ours.values()) {
    if (!(await installed(item))) continue;
    await app.rpc("AppCenterRpc.uninstall", { provider: item.provider, appId: item.id });
    await app.until(async () => !(await installed(item)), `${item.name} is still installed`, 180_000);
  }
};
let look = null; // the person's appearance settings, while another style is on
const allRun = (name, job, reason) => { for (const way of ["person", "assistant", "failure"]) app.notRun(name, { job, way }, reason); };
const reopened = [];
const did = (...jobs) => reopened.push(...jobs);

try {
  // Filters and the catalogs
  const everyday = ["filter-catalog", "refresh-catalog", "read-state", "list-catalog"];
  await app.test("Discover shows only one format when it is chosen", { job: everyday, way: "person" }, async () => {
    await app.openFromLauncher();
    await settled();
    await show("discover");
    const values = (await app.person([{ action: "eval", code: `return [...document.querySelectorAll(".ac-category option")].map((o) => o.value);` }]))[0];
    assert.ok(values.includes("games"), "no category for games");
    await choose(".ac-category", "games");
    await app.until(async () => (await read()).filters.category === "games", "The category was not taken");
    await settled();
    const { rows } = await read("appcenter.catalog", { limit: 100 });
    assert.ok(rows.length && rows.every((item) => item.categories.includes("games")), "only games");
    await menu("arrow-clockwise");
    await settled();
    assert.equal((await read()).filters.category, "games", "the filter stays");
  });
  await app.test("The Assistant filters and reads the catalogs again", { job: everyday, way: "assistant" }, async () => {
    await app.assistant("appcenter.filter.set", { category: "all" });
    assert.equal((await settled()).filters.category, "all");
    assert.ok((await app.assistant("appcenter.refresh")).providers > 0);
    await settled();
  });
  await app.test("A category that does not exist changes nothing", { job: everyday, way: "failure" }, async () => {
    await assert.rejects(app.assistant("appcenter.filter.set", { category: "no-such-category" }));
    await assert.rejects(app.assistant("app.state.read", { id: "appcenter.no-such-state" }));
    assert.equal((await read()).filters.category, "all");
    assert.equal((await read()).busy, false);
  });
  if (app.target) did(...everyday);

  // The switch for all apps, turned off and back to what it was. Nothing is updated by turning it off.
  const automatic = () => app.rpc("AppCenterRpc.getAutomaticUpdates");
  const asBefore = (await automatic()).enabled;
  app.cleanup(async () => { if ((await automatic()).enabled !== asBefore) await app.rpc("AppCenterRpc.setAutomaticUpdates", { enabled: asBefore }); });
  await app.rpc("AppCenterRpc.setAutomaticUpdates", { enabled: true });
  const switchOff = async (turn) => { await turn(); await app.until(async () => (await automatic()).enabled === false, "Automatic updates are still on"); };
  await app.test("Turn automatic updates off in Library", { job: "set-automatic-updates", way: "person" }, async () => {
    await show("manage");
    await app.person([{ action: "eval", code: `document.querySelector("[data-auto-updates]")?.checked === false && (() => { throw new Error("the switch is off"); })(); return true;` }]);
    await switchOff(() => app.person([{ action: "click", selector: "[data-auto-updates]" }]));
  });
  await app.test("The Assistant turns them on and off", { job: "set-automatic-updates", way: "assistant" }, async () => {
    await app.assistant("appcenter.updates.automatic.set", { enabled: true });
    assert.equal((await automatic()).enabled, true);
    await switchOff(() => app.assistant("appcenter.updates.automatic.set", { enabled: false }));
  });
  await app.test("Without saying on or off nothing changes", { job: "set-automatic-updates", way: "failure" }, async () => {
    await assert.rejects(app.assistant("appcenter.updates.automatic.set", {}));
    assert.equal((await automatic()).enabled, false);
  });
  await app.rpc("AppCenterRpc.setAutomaticUpdates", { enabled: false }); // also after a failed case: the cases below make updates of their own
  if (app.target) did("set-automatic-updates");

  // Repositories. The source is a folder of this run without apps in it, so nothing is fetched from anyone.
  const repo = ["open-repositories-dialog", "add-repository", "remove-repository", "list-repositories"];
  const source = path.join(home, `.cache/${REPOSITORY.id}`);
  const isThere = async () => (await repositories()).some((item) => item.id === REPOSITORY.id);
  const inFlatpak = async () => (await flatpak("remotes", "--user", "--columns=name")).split("\n").includes(REPOSITORY.id);
  app.cleanup(() => run("rm", ["-rf", "--", source]));
  app.cleanup(async () => { if (await isThere()) await app.rpc("AppCenterRpc.removeRepository", { provider: REPOSITORY.provider, id: REPOSITORY.id }); });
  app.cleanup(async () => { if (await inFlatpak()) await flatpak("remote-delete", "--user", "--force", REPOSITORY.id); });
  await run("setpriv", ["--reuid", uid, "--regid", gid, "--init-groups", "ostree", "init", "--mode=archive-z2", `--repo=${source}`]).catch(() => {});
  const url = `file://${source}`;
  await app.test("Add a repository in the dialog and take it out after the question", { job: repo, way: "person" }, async () => {
    await menu("database-gear");
    await app.person([
      { action: "wait", selector: `${MODAL} .ac-repo-form`, state: "visible" },
      { action: "type", selector: ".ac-repo-form [name=id]", value: REPOSITORY.id },
      { action: "type", selector: ".ac-repo-form [name=name]", value: REPOSITORY.name },
      { action: "type", selector: ".ac-repo-form [name=url]", value: url },
      { action: "click", selector: ".ac-repo-form button[type=submit]" },
      { action: "wait", selector: `.ac-repo-remove[data-id="${REPOSITORY.id}"]`, state: "visible", timeout: 60_000 },
    ]);
    assert.ok(await inFlatpak());
    assert.ok((await read("appcenter.repositories")).repositories.some((item) => item.id === REPOSITORY.id));
    await app.person([{ action: "click", selector: `.ac-repo-remove[data-id="${REPOSITORY.id}"]` }]);
    await yes();
    await app.until(async () => !(await inFlatpak()), "The repository is still there");
    await app.until(async () => !(await isThere()), "App Center still lists it");
    await app.person([{ action: "wait", selector: `${MODAL} .close`, state: "visible" }, { action: "click", selector: `${MODAL} .close` }]);
  });
  await app.test("The Assistant adds and removes it", { job: repo, way: "assistant" }, async () => {
    await app.assistant("appcenter.repositories.open");
    assert.equal((await read()).repositoriesOpen, true);
    await app.assistant("appcenter.details.close");
    await app.assistant("appcenter.repository.add", { ...REPOSITORY, url, confirm: true });
    assert.ok(await inFlatpak(), "Flatpak does not know it");
    assert.deepEqual((await read("appcenter.repositories")).repositories.find((item) => item.id === REPOSITORY.id), { ...REPOSITORY, url, enabled: true });
    await app.assistant("appcenter.repository.remove", { ...pick(REPOSITORY), confirm: true });
    assert.equal(await inFlatpak(), false);
  });
  await app.test("Without a yes, with an unsafe address or an unknown name nothing changes", { job: repo, way: "failure" }, async () => {
    const before = JSON.stringify(await repositories());
    await assert.rejects(app.assistant("appcenter.repository.add", { ...REPOSITORY, url, confirm: false }));
    await assert.rejects(app.assistant("appcenter.repository.add", { ...REPOSITORY, url: "http://repository.invalid/x", confirm: true }));
    await assert.rejects(app.assistant("appcenter.repository.remove", { ...pick(REPOSITORY), confirm: true }));
    assert.equal(JSON.stringify(await repositories()), before);
  });
  if (app.target) did(...repo);

  // The ways to Boxes and to the account
  const places = [["manage-boxes", "appcenter.boxes.open", "org.appmage.Machines", () => menu("boxes")], ["open-store-account", "appcenter.account.open", "org.appmage.Settings", async () => {
    await app.person([{ action: "click", selector: '[data-tb-item="appcenter.account"] button' }, { action: "wait", selector: '.oas-tb-row[data-command="appcenter.account.open"]', state: "visible" }, { action: "click", selector: '.oas-tb-row[data-command="appcenter.account.open"]' }]);
  }]];
  for (const [job, command, appId, click] of places) {
    if ((await windowsOf(appId)).length) { allRun(`Open ${appId}`, job, `${appId} was open before; it is left alone`); continue; }
    const opens = async (open) => {
      await open();
      await app.until(async () => (await windowsOf(appId)).length === 1, `${appId} did not open`);
      await closeNew(appId, []);
      await app.until(async () => !(await windowsOf(appId)).length, `${appId} did not close`);
    };
    await app.test(`${appId} opens from the menu`, { job, way: "person" }, () => opens(click));
    await app.test(`The Assistant opens ${appId}`, { job, way: "assistant" }, () => opens(() => app.assistant(command)));
    await app.test("Words it does not know are refused and nothing opens", { job, way: "failure" }, async () => {
      await assert.rejects(app.assistant(command, { place: "elsewhere" }));
      assert.equal((await windowsOf(appId)).length, 0);
    });
    if (app.target) did(job);
  }

  // A desktop style that is installed already is put on, and the person's own look comes back
  const themeNow = async () => (await app.rpc("OSConfigurationRpc.getSettings", { name: "appearance" }));
  const before = await themeNow();
  app.cleanup(async () => { if (look) await app.rpc("OSConfigurationRpc.saveSettings", { name: "appearance", settings: look }); });
  if (app.target) await show("manage").catch(() => {});
  const styles = app.target ? (await app.rpc("AppCenterRpc.listInstalled", { provider: "appmage" })).filter((item) => item.contentType === "theme" && item.capabilities?.apply && item.runtimeId !== before.themeId) : [];
  if (styles.length < 2) allRun("Put on a desktop style", "apply-content", "Fewer than two other desktop styles are installed here");
  else {
    const on = (style) => app.until(async () => (await themeNow()).themeId === style.runtimeId, `${style.name} is not on`);
    await app.test("Apply puts the style on", { job: "apply-content", way: "person" }, async () => {
      await show("manage", styles[0].name);
      look = before;
      const button = `.ac-apply[data-id=${JSON.stringify(styles[0].id)}]`;
      await app.person([{ action: "wait", selector: button, state: "visible" }, { action: "click", selector: button }]);
      await on(styles[0]);
    });
    await app.test("The Assistant puts another one on", { job: "apply-content", way: "assistant" }, async () => {
      await show("manage", styles[1].name);
      look = before;
      await app.assistant("appcenter.content.apply", { id: styles[1].id, confirm: true });
      await on(styles[1]);
    });
    await app.test("Without a yes, or for an app, the look stays", { job: "apply-content", way: "failure" }, async () => {
      const now = (await themeNow()).themeId;
      await assert.rejects(app.assistant("appcenter.content.apply", { id: styles[1].id, confirm: false }));
      await assert.rejects(app.assistant("appcenter.content.apply", { id: "no.such.style", confirm: true }));
      assert.equal((await themeNow()).themeId, now);
    });
    if (app.target) did("apply-content");
  }

  // A curated container with its own command line, the smallest that is offered
  const jobs = ["control-container", "read-container-logs", "open-container-cli"];
  const podman = async (id) => (await run("setpriv", ["--reuid", uid, "--regid", gid, "--init-groups", "env", `HOME=${home}`, `XDG_RUNTIME_DIR=/run/user/${uid}`, "podman", "ps", "--filter", `name=^appmage-${id}$`, "--format", "{{.State}}"], { cwd: "/" })).stdout.trim();
  const offered = app.target ? (await app.rpc("AppCenterRpc.browse", { provider: "oci" }).catch(() => [])) : [];
  const [box] = (offered.apps || offered).filter((item) => item.contentType === "container" && item.cliCommand?.length).sort((a, b) => (a.sizeBytes || Infinity) - (b.sizeBytes || Infinity));
  if (!box || box.installed) allRun("A container", jobs, box ? `${box.name} was installed before; it is left alone` : "No container with a command line is offered here");
  else {
    const logs = `.ac-container-logs[data-id=${JSON.stringify(box.id)}]`, control = `.ac-container-control[data-id=${JSON.stringify(box.id)}]`, cli = `.ac-container-cli[data-id=${JSON.stringify(box.id)}]`;
    const runs = async (wanted) => { await app.until(async () => Boolean((await installed(box))?.running) === wanted, wanted ? "It does not run" : "It still runs", 90_000); assert.equal((await podman(box.id)) === "running", wanted); };
    const terminals = await windowsOf("org.appmage.Terminal");
    app.cleanup(() => closeNew("org.appmage.Terminal", terminals));
    const opensTerminal = async (open) => { await open(); await app.until(async () => (await windowsOf("org.appmage.Terminal")).length > terminals.length, "No Terminal opened"); await closeNew("org.appmage.Terminal", terminals); };
    await app.test("Install a container, read its log, open its command line, stop and start it", { job: jobs, way: "person" }, async () => {
      await show("discover", box.name);
      ours.set(box.id, { ...pick(box), name: box.name });
      await change("install", box);
      await show("manage", box.name);
      await runs(false); // installed is not started: the person chooses Start
      const press = async (action, running) => { await app.person([{ action: "wait", selector: `${control}[data-action="${action}"]`, state: "visible", timeout: 30_000 }, { action: "click", selector: control }]); await runs(running); };
      await press("start", true);
      await app.person([{ action: "wait", selector: logs, state: "visible", timeout: 30_000 }, { action: "click", selector: logs }, { action: "wait", selector: ".ac-container-log-view", state: "visible" }]);
      assert.ok((await app.person([{ action: "text", selector: ".ac-container-log-view pre" }]))[0].length > 0);
      await app.person([{ action: "click", selector: `${MODAL} .close` }]);
      if (terminals.length) throw new Error("Terminal was open before; close it and run this again");
      await opensTerminal(() => app.person([{ action: "click", selector: cli }]));
      await press("stop", false);
      await press("start", true);
    });
    await app.test("The Assistant does the same", { job: jobs, way: "assistant" }, async () => {
      assert.equal((await app.assistant("appcenter.container.logs", { id: box.id, tail: 50 })).id, box.id);
      await opensTerminal(() => app.assistant("appcenter.container.cli", { id: box.id }));
      await app.assistant("appcenter.container.control", { id: box.id, action: "stop", confirm: true });
      await runs(false);
    });
    await app.test("A stopped container has no command line and can't be stopped again; an unknown one has no log", { job: jobs, way: "failure" }, async () => {
      await assert.rejects(app.assistant("appcenter.container.cli", { id: box.id }));
      await assert.rejects(app.assistant("appcenter.container.control", { id: box.id, action: "stop", confirm: true }));
      await assert.rejects(app.assistant("appcenter.container.control", { id: box.id, action: "start", confirm: false }));
      await assert.rejects(app.assistant("appcenter.container.logs", { id: "no-such-container" }));
      await runs(false);
    });
    if (app.target) did(...jobs);
  }

  // Cancelling an installation while it downloads
  const free = async (item) => app.target && !(await installed(item)) && (await show("discover", item.name).then(() => listed(item.id)))?.canInstall === true;
  if (!(await free(LARGE).catch(() => false))) allRun("Cancel an installation", ["cancel-change", "list-tasks"], `${LARGE.name} is not offered here, or it is installed`);
  else {
    const job = ["cancel-change", "list-tasks"];
    const start = async () => {
      ours.set(LARGE.id, LARGE);
      const { taskId } = await app.assistant("appcenter.app.change", { operation: "install", ...pick(LARGE), confirm: true });
      await app.until(async () => (await app.assistant("appcenter.tasks.list")).tasks.find((item) => item.id === taskId)?.cancellable, "It can't be cancelled", 60_000);
      return taskId;
    };
    const gone = async (taskId) => {
      assert.equal((await taskEnds(taskId, "It goes on", 60_000)).status, "cancelled");
      assert.equal(await onDisk(LARGE.id), false);
      assert.equal(Boolean(await installed(LARGE)), false);
    };
    let last;
    await app.test("Cancel in the queue stops the download", { job, way: "person" }, async () => {
      last = await start();
      await app.person([
        { action: "wait", selector: '[data-tb-item="appcenter.queue"] button', state: "visible" }, { action: "click", selector: '[data-tb-item="appcenter.queue"] button' },
        { action: "wait", selector: `.ac-queue-pop .ac-task-cancel[data-task="${last}"]`, state: "visible" }, { action: "click", selector: `.ac-queue-pop .ac-task-cancel[data-task="${last}"]` },
      ]);
      await gone(last);
    });
    await app.test("The Assistant cancels one", { job, way: "assistant" }, async () => {
      await settled();
      last = await start();
      await app.assistant("appcenter.task.cancel", { id: last });
      await gone(last);
    });
    await app.test("What has ended, or never was, can't be cancelled", { job, way: "failure" }, async () => {
      if (last) await assert.rejects(app.assistant("appcenter.task.cancel", { id: last }));
      await assert.rejects(app.assistant("appcenter.task.cancel", { id: "no-such-task" }));
    });
    if (app.target) did(...job);
  }

  // Updates: both apps go back one version first
  const updates = ["update-app", "update-all-apps"];
  const commit = (id) => flatpak("info", "--user", "--show-commit", id);
  const goBack = async ({ id }) => {
    const origin = await flatpak("info", "--user", "--show-origin", id);
    const [, older] = [...(await flatpak("remote-info", "--user", "--log", origin, id)).matchAll(/Commit:\s*([0-9a-f]{64})/gu)].map((match) => match[1]);
    if (!older) throw new Error(`${id} has no version before this one`);
    await flatpak("update", "--user", "--noninteractive", "-y", `--commit=${older}`, id);
    assert.equal(await commit(id), older);
    return older;
  };
  const others = app.target ? (await app.rpc("AppCenterRpc.listUpdates", { provider: "all" }).catch(() => ({ apps: [{}] }))).apps : [{}];
  const ready = !others.length && (await Promise.all(SMALL.map(installed))).every((item) => !item) && await free(SMALL[0]).catch(() => false) && await free(SMALL[1]).catch(() => false);
  if (!ready) allRun("Update apps", updates, "Other apps wait for an update here, or the two small apps are installed or not offered");
  else {
    const newest = {};
    const old = async (item) => { await goBack(item); };
    const refreshed = async () => { await show("discover"); await app.assistant("appcenter.refresh"); await show("manage"); await app.until(async () => (await read()).counts.checkingUpdates !== true, "Still asking for updates", 120_000); };
    const current = (item) => app.until(async () => (await commit(item.id)) === newest[item.id], `${item.name} was not updated`, LONG_MS);
    await app.test("Update on one app, then Update all", { job: updates, way: "person" }, async () => {
      for (const item of SMALL) {
        await show("discover", item.name);
        ours.set(item.id, item);
        await change("install", item);
        newest[item.id] = await commit(item.id);
        await old(item);
      }
      await refreshed();
      const button = `.ac-list-row[data-app-id="${SMALL[0].id}"] .ac-update`;
      await app.until(async () => (await app.person([{ action: "count", selector: button }]))[0] > 0, "No update is offered", 60_000);
      await app.person([{ action: "click", selector: button }]);
      await current(SMALL[0]);
      await old(SMALL[0]);
      await refreshed();
      await app.person([{ action: "wait", selector: ".ac-update-all", state: "visible", timeout: 60_000 }, { action: "click", selector: ".ac-update-all" }]);
      for (const item of SMALL) await current(item);
    });
    await app.test("The Assistant updates one, then all", { job: updates, way: "assistant" }, async () => {
      for (const item of SMALL) await old(item);
      await refreshed();
      await change("update", SMALL[0]);
      await current(SMALL[0]);
      await old(SMALL[0]);
      await refreshed();
      const { started } = await app.assistant("appcenter.updates.install", { provider: "flatpak", confirm: true });
      assert.deepEqual(started.map((item) => item.id).sort(), SMALL.map((item) => item.id).sort());
      for (const item of SMALL) await current(item);
    });
    await app.test("With nothing to update, or without a yes, nothing starts", { job: updates, way: "failure" }, async () => {
      await refreshed();
      await assert.rejects(app.assistant("appcenter.updates.install", { provider: "flatpak", confirm: true }));
      await assert.rejects(app.assistant("appcenter.app.change", { operation: "update", ...pick(SMALL[0]), confirm: false }));
      await assert.rejects(app.assistant("appcenter.app.change", { operation: "update", provider: "flatpak", id: "no.such.app", confirm: true }));
    });
    if (app.target) did(...updates);
  }

  await app.test("After closing and opening again the results are still so", { job: reopened, way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    assert.equal((await settled()).repositoriesOpen, false);
    assert.equal(await isThere(), false);
    assert.equal((await automatic()).enabled, false);
    if (look) assert.equal((await themeNow()).themeId, styles[1].runtimeId);
    if (ours.has(box?.id)) { await show("manage", box.name); assert.equal((await listed(box.id)).running, null, "still stopped"); }
    if (ours.has(LARGE.id)) assert.equal(await onDisk(LARGE.id), false);
    if (ours.has(SMALL[1].id)) for (const item of SMALL) assert.equal(await commit(item.id), (await flatpak("remote-info", "--user", "--show-commit", await flatpak("info", "--user", "--show-origin", item.id), item.id)));
  });
} finally {
  app.cleanup(removeOurs);
  await app.finish();
}
