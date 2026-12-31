// docs/usage.md: services and startup can be changed, rows are reached by keyboard, and old numbers are said to be old.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TaskManagerModel } from "../src/client/TaskManagerModel.js";
import { OsTaskManagerApp } from "../src/client/components/OsTaskManagerApp.js";

const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
const source = await readFile(new URL("../../system-ui-server/src/server/rpc/SystemRpc.js", import.meta.url), "utf8");

function controlService(run) {
  const rules = source.match(/^const (?:SERVICE_NAME|NEEDED_SERVICES) = .+$/gmu)?.join("\n") || "";
  const body = /async controlService\(\{ name, action \}\) \{([\s\S]*?)\n  \}\n/u.exec(source)?.[1];
  assert.ok(body, "the production method must be tested");
  const make = new Function("run", "exec", `${rules}\nreturn { log: { info() {} }, _execFile: run, async controlService({ name, action }) {${body}\n} };`);
  return make(run, (line, done) => { run("sh", [line]); done(null); });
}

test("a service's name reaches systemctl as one argument, and nothing else is run", async () => {
  const ran = [];
  const rpc = controlService(async (command, args) => { ran.push([command, ...args]); return "inactive"; });
  assert.deepEqual(await rpc.controlService({ name: "syncer@home.service", action: "stop" }), { name: "syncer@home.service", action: "stop", active: "inactive" });
  assert.deepEqual(ran[0], ["systemctl", "--user", "stop", "--", "syncer@home.service"]);
  ran.length = 0;
  for (const name of ["a.service; touch /tmp/x", "$(id).service", "--now.service", "../a.service", "a.timer", ""]) await assert.rejects(rpc.controlService({ name, action: "stop" }), { code: "INVALID_COMMAND_INPUT" }, name);
  for (const name of ["dbus-broker.service", "wayland-wm@wayfire.service", "appmage-desktop-shell.service", "systemd-tmpfiles-setup.service"]) await assert.rejects(rpc.controlService({ name, action: "restart" }), { code: "SERVICE_NEEDED" }, name);
  assert.deepEqual(ran, []);
  await assert.rejects(controlService(async () => { throw new Error("Job failed"); }).controlService({ name: "a.service", action: "start" }), { code: "SERVICE_CONTROL_FAILED" });
});

function model(more = {}) {
  const calls = [];
  const app = { pages: {}, root: {}, snapshot: {}, startup: [{ id: "syncer.desktop", name: "Syncer", exec: "syncer" }],
    services: [{ name: "syncer.service", scope: "user", active: "active", canControl: true }, { name: "dbus.service", scope: "user", canControl: false }, { name: "sshd.service", scope: "system" }],
    rpc: async (method, params) => { calls.push([method, params]); if (method === "SystemRpc.removeStartupApp") app.startup = []; return { active: "inactive" }; },
    refreshServices: async () => {}, refreshStartup: async () => {}, ...more };
  return { model: new TaskManagerModel({ app }), calls };
}

test("only the person's own services can be changed, and startup entries by their id", async () => {
  const { model: subject, calls } = model();
  assert.equal((await subject.controlService({ name: "syncer.service", action: "stop" })).active, "inactive");
  await assert.rejects(subject.controlService({ name: "dbus.service", action: "stop" }), { code: "CONTROL_NOT_ACTIONABLE" });
  await assert.rejects(subject.controlService({ name: "sshd.service", action: "stop" }), { code: "TARGET_NOT_FOUND" });
  await assert.rejects(subject.removeStartup({ id: "other.desktop" }), { code: "TARGET_NOT_FOUND" });
  assert.equal(subject.list("startup").rows[0].id, "syncer.desktop");
  assert.deepEqual(await subject.removeStartup({ id: "syncer.desktop" }), { id: "syncer.desktop", listed: false });
  assert.deepEqual(calls.map(([method]) => method), ["SystemRpc.controlService", "SystemRpc.removeStartupApp"]);
});

function page(more = {}) {
  const said = { ran: [], asked: [], alerts: [], yes: true, works: true };
  const app = Object.assign(Object.create(OsTaskManagerApp.prototype), {
    startup: [{ id: "syncer.desktop", name: "Syncer" }], log: { warn() {} },
    runCommand: async (id, input) => { said.ran.push([id, input]); return said.works ? { result: {} } : null; },
    destructiveDialog: async text => { said.asked.push(text); return said.yes; }, confirmDialog: async text => { said.asked.push(text); return said.yes; },
    alertDialog: async text => { said.alerts.push(text); }, ...more });
  app.t = words;
  return { app, said };
}

test("stopping is asked first, starting isn't, and a failure is said", async () => {
  const { app, said } = page();
  await app.changeService("a.service", "start");
  assert.deepEqual(said.asked, []);
  said.yes = false;
  await app.changeService("a.service", "stop");
  await app.removeFromStartup("syncer.desktop");
  assert.deepEqual([said.asked.length, said.ran.length], [2, 1], "no means no");
  said.yes = true; said.works = false;
  await app.changeService("a.service", "restart");
  await app.removeFromStartup("syncer.desktop");
  assert.deepEqual(said.alerts, ["a.service could not be changed.", "Syncer could not be changed."]);
});

function table(kind, keys) {
  const body = { children: [] };
  body.children = keys.map(key => ({ dataset: { kind, key }, tabIndex: -1, parentElement: body, focused: 0, focus() { body.at = this; }, matches: selector => selector === "tbody tr" }));
  return body;
}

test("the arrow keys move through the rows, Enter opens the details, Delete asks before it ends anything", async () => {
  const { app, said } = page({ snapshot: { processes: [{ key: "1:a", name: "alpha" }, { key: "2:b", name: "beta" }] }, performAction: async action => { said.ran.push([action]); } });
  const body = table("processes", ["1:a", "2:b"]);
  app.keepReachable(body);
  assert.deepEqual(body.children.map(row => row.tabIndex), [0, -1], "one row is reached with Tab");
  const press = (row, key) => app.onTableKey({ key, target: row, preventDefault() {} });
  press(body.children[0], "ArrowDown");
  assert.equal(body.at, body.children[1]);
  assert.deepEqual(body.children.map(row => row.tabIndex), [-1, 0]);
  press(body.children[1], "Home");
  assert.equal(body.at, body.children[0]);
  await press(body.children[1], "Enter");
  assert.deepEqual(said.ran.pop(), ["task-manager.inspect", { kind: "processes", key: "2:b" }]);
  said.yes = false;
  await press(body.children[1], "Delete");
  assert.deepEqual([said.asked, said.ran], [["End beta?"], []]);
  said.yes = true;
  await press(body.children[1], "Delete");
  assert.deepEqual(said.ran.at(-1), ["end"]);
});

test("numbers that stopped arriving are said to be old, asked for again, and fine again with the next sample", async () => {
  let up = false, asked = 0;
  const { app } = page({ content: null, titlebar: { sync() {} }, subscribe: async () => { asked += 1; if (!up) throw new Error("offline"); app.sampleArrived(); } });
  app.sampleArrived();
  app.renewedAt = Date.now();
  await app.renewMetrics();
  assert.deepEqual([asked, app.metricsLost], [0, undefined]);
  app.lastSampleAt = Date.now() - 20_000;
  await app.renewMetrics();
  await app.renewMetrics();
  assert.deepEqual([asked, app.metricsLost], [2, true]);
  const status = Object.values(app.titlebarSpec()).flat().find(item => item?.id === "task-manager.refresh" && item.kind === "status");
  assert.equal(status.label(), "Not up to date. Trying again…");
  up = true;
  await app.renewMetrics();
  assert.equal(app.metricsLost, false);
});

test("the values are in the person's language", () => {
  const { app } = page();
  app.t = (key, values) => `«${words(key, values)}»`;
  assert.deepEqual([app.countText(3, 9), app.countText(9, 9), app.kindWord("native"), app.stateWord("S")], ["«3 of 9»", "9", "«Native»", "«Sleeping»"]);
  let title;
  Object.assign(app, { config: { title: "Resources" }, setWindowTitle: text => { title = text; }, renderShell() {}, refreshCurrent() {}, content: { replaceChildren() {} } });
  try { app.onLanguageChanged(); } catch { /* the rest needs a page */ }
  assert.equal(title, "«Resources»");
});
