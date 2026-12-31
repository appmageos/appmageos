// App Center, the Boxes for Ubuntu and Arch packages: the default Box a format needs is created from Discover, and the programs
// in it may show windows after a yes. A person's way, the Assistant's way, a failure and a second opening for each job.
// Discover offers the Box only while the format's runtime was never downloaded, so each format can be tried once on a
// computer: the first is the person's, the second the Assistant's. Its package list counts too: it is kept after the runtime is gone.
// It deletes the Boxes it made and the program in them, not the runtimes (a few hundred MB).
// Run: just test-apps-live --instance <n> --app org.appmage.AppCenter
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.AppCenter", name: "App Center" });
const LONG_MS = 20 * 60_000;
const ENDED = ["completed", "failed", "cancelled"];
const PROGRAM = "galculator"; // small, with a window, in both formats

const read = async (id = "appcenter.state", input = {}) => (await app.assistant("app.state.read", { id, input })).value;
// The first plan of a new Box reads its package lists: about 30 seconds for Ubuntu. The app itself waits 60.
const planOf = (params) => app.cli(["rpc", "call", "AppCenterRpc.planInstall", "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url"), "--timeout", "50000"]);
const settled = () => app.until(async () => { const now = await read(); return now.ready && !now.busy && now; }, "App Center is still loading", 150_000);
const boxes = () => app.rpc("MachinesComponentRpc.listBoxes");
const boxOf = async (profile) => (await boxes()).find((box) => box.isDefault && box.profile === profile) || null;
const task = (id, what) => app.until(async () => {
  const found = (await app.rpc("TaskRunnerRpc.listTasks")).find((item) => item.id === id);
  if (!ENDED.includes(found?.status)) return null;
  assert.equal(found.status, "completed", `${what}: ${found.error || found.status}`);
  return found;
}, `${what} did not end`, LONG_MS);
const made = new Set(); // ids of the Boxes this run made
const remove = async (id) => {
  const box = (await boxes()).find((one) => one.id === id);
  if (!box) return;
  // A Box with programs in it can't be deleted; this run put them there.
  for (const program of (await app.rpc("AppCenterRpc.listInstalled", { provider: box.profile })).filter((one) => one.boxId === id)) {
    const plan = await planOf({ provider: box.profile, appId: program.id, operation: "uninstall" });
    await app.rpc("AppCenterRpc.uninstall", { provider: box.profile, appId: program.id, approved: plan.transaction.digest });
  }
  await app.until(async () => !(await app.rpc("AppCenterRpc.listInstalled", { provider: box.profile })).some((one) => one.boxId === id), "The programs are still in the Box", 300_000);
  await task((await app.rpc("MachinesComponentRpc.deleteBox", { name: id })).taskId, "Deleting the Box");
  await app.until(async () => !(await boxes()).some((box) => box.id === id), "The Box is still there", 60_000);
};
app.cleanup(async () => { for (const id of made) await remove(id); });
const skip = (name, job, reason) => { for (const way of ["person", "assistant", "failure"]) app.notRun(name, { job, way }, reason); };
const reopened = [];
let profile = null, format = null, box = null, item = null;
let second = null; // the format and Box of the Assistant's way

/** The default Box as it is made now. Remembered before it is ready, so a run that stops deletes it too. */
const arrives = async (profile) => {
  const found = await app.until(() => boxOf(profile), "No Box is being made", 120_000);
  made.add(found.id);
  return app.until(async () => { const now = await boxOf(profile); return now && !now.pending && ["running", "stopped"].includes(now.status) && now; }, "The Box did not become ready", LONG_MS);
};
const offered = async ({ profile, format }) => {
  await app.assistant("appcenter.view.set", { view: "discover" });
  await settled();
  await app.assistant("appcenter.filter.set", { format });
  return app.until(async () => { const { setup } = await read(); return setup?.profile === profile && !setup.active && setup; }, "Discover doesn't offer the Box", 60_000);
};

try {
  const create = "create-catalog-box", display = "enable-box-display";
  await app.test("Create a new Box in Discover", { job: create, way: "person" }, async () => {
    await app.openFromLauncher();
    await settled();
    const { providers } = await app.rpc("AppCenterRpc.getState");
    for (const id of ["ubuntu", "arch"]) {
      const source = providers.find((one) => one.id === id && one.available !== false && one.boxTarget);
      if (!source || !(await app.rpc("AppCenterRpc.browse", { provider: id, limit: 1 })).catalogSetup) continue;
      if (!profile) { profile = id; format = source.runtimeType; } else second = { profile: id, format: source.runtimeType };
    }
    if (!profile) app.notHere("Both runtimes are on this computer already, or neither can be used; use a fresh one");
    await app.person([{ action: "wait", selector: ".ac-format-select", state: "visible" }, { action: "select", selector: ".ac-format-select", value: format }]);
    await settled();
    await app.person([{ action: "wait", selector: ".ac-catalog-setup > button.primary", state: "visible", timeout: 60_000 }, { action: "click", selector: ".ac-catalog-setup > button.primary" }]);
    box = await arrives(profile);
    await app.until(async () => { const now = await read(); return !now.setup && !now.busy; }, "Discover still asks for a Box", 120_000);
  });
  if (!profile) skip("The Assistant creates one", create, "No format without a default Box");
  else {
    if (!second) app.notRun("The Assistant creates one", { job: create, way: "assistant" }, "The other format's runtime is on this computer already");
    else await app.test("The Assistant creates one", { job: create, way: "assistant" }, async () => {
      await offered(second);
      const { taskId } = await app.assistant("appcenter.box.create", { profile: second.profile, confirm: true });
      second.box = await arrives(second.profile);
      await task(taskId, "Creating the Box");
    });
    await app.test("Without a yes, or when no Box is needed, none is made", { job: create, way: "failure" }, async () => {
      const before = (await boxes()).map((one) => one.id).sort();
      await assert.rejects(app.assistant("appcenter.box.create", { profile, confirm: false }));
      await assert.rejects(app.assistant("appcenter.box.create", { profile, confirm: true }));   // it is there already
      await assert.rejects(app.assistant("appcenter.box.create", { profile: "no-such-format", confirm: true }));
      assert.deepEqual((await boxes()).map((one) => one.id).sort(), before);
    });
    reopened.push(create);
  }

  const details = async () => app.rpc("AppCenterRpc.getAppDetails", { provider: profile, appId: item });
  const shows = async (wanted) => {
    await app.until(async () => { const now = await boxOf(profile); return Boolean(now?.display) === wanted && !now.pending; }, wanted ? "The display is still off" : "The display is still on", 180_000);
    assert.equal(Boolean((await details()).displayRequest), !wanted);
  };
  const off = async () => { await task((await app.rpc("MachinesComponentRpc.configureBox", { name: box.id, display: "off" })).taskId, "Turning the display off"); await shows(false); };
  const inLibrary = async () => {
    await app.assistant("appcenter.view.set", { view: "manage" });
    await settled();
    await app.assistant("appcenter.search.set", { query: PROGRAM });
    await app.assistant("appcenter.refresh");
    await settled();
  };
  if (!box) skip("Enable display", display, "There is no Box of this run");
  else {
    await app.test("Enable display, after its question", { job: display, way: "person" }, async () => {
      const plan = await planOf({ provider: profile, appId: PROGRAM, box: box.id });
      assert.equal(plan.executable, true, "the program can't be installed");
      await app.rpc("AppCenterRpc.install", { provider: profile, appId: PROGRAM, box: box.id, approved: plan.transaction.digest });
      item = `${PROGRAM}@${box.id}`;
      await app.until(async () => (await details())?.installed, "The program was not installed", LONG_MS);
      if ((await boxOf(profile)).display) await off();
      await inLibrary();
      const button = `.ac-display[data-id=${JSON.stringify(item)}]`, dialog = "dialog.ac-box-plan";
      // "Not now" first: it stays off.
      await app.person([{ action: "wait", selector: button, state: "visible", timeout: 60_000 }, { action: "click", selector: button }, { action: "wait", selector: `${dialog} [value=cancel]`, state: "visible" }, { action: "click", selector: `${dialog} [value=cancel]` }, { action: "wait", selector: dialog, state: "absent" }]);
      await shows(false);
      await app.person([{ action: "click", selector: button }, { action: "wait", selector: `${dialog} [value=allow]`, state: "visible" }, { action: "click", selector: `${dialog} [value=allow]` }]);
      await shows(true);
    });
    await app.test("The Assistant turns it on", { job: display, way: "assistant" }, async () => {
      assert.ok(item, "the program is not installed");
      await off();
      await inLibrary();
      const { taskId } = await app.assistant("appcenter.box.display.enable", { provider: profile, id: item, confirm: true });
      await task(taskId, "Turning the display on");
      await shows(true);
    });
    await app.test("Without a yes, for a Box that has it, or for an unknown program nothing changes", { job: display, way: "failure" }, async () => {
      assert.ok(item, "the program is not installed");
      await assert.rejects(app.assistant("appcenter.box.display.enable", { provider: profile, id: item, confirm: true }));   // it is on
      await off();
      await inLibrary();
      await assert.rejects(app.assistant("appcenter.box.display.enable", { provider: profile, id: item, confirm: false }));
      await assert.rejects(app.assistant("appcenter.box.display.enable", { provider: profile, id: `no-such-program@${box.id}`, confirm: true }));
      await shows(false);
    });
    reopened.push(display);
  }

  if (reopened.length) await app.test("After closing and opening again the Box is there, and its display as it was left", { job: reopened, way: "reopen" }, async () => {
    await app.close();
    await app.openFromLauncher();
    await settled();
    assert.equal((await boxOf(profile))?.id, box.id);
    if (second?.box) assert.equal((await boxOf(second.profile))?.id, second.box.id);
    await app.assistant("appcenter.filter.set", { format });
    await settled();
    assert.equal((await read()).setup ?? null, null, "Discover asks for no Box");
    if (reopened.includes(display)) await shows(false);
  });
} finally {
  await app.finish();
}
