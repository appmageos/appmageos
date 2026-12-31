// docs/usage.md: the Assistant gets the same answers as the window: order, search, figures, and "not known" is never "none".
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TaskManagerModel } from "../src/client/TaskManagerModel.js";
import { OsTaskManagerApp } from "../src/client/components/OsTaskManagerApp.js";

const words = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
const process = (name, more = {}) => ({ key: `${name}:1`, pid: 10, name, cmd: `/usr/bin/${name}`, cpu: 0, mem: 0, memoryBytes: 0, state: "S", user: "me", ...more });

function model(more = {}) {
  const app = { pages: {}, root: {}, filter: {}, sort: {}, services: [], startup: [], ...more };
  return { app, model: new TaskManagerModel({ app }) };
}

test("a table read by memory or by description comes in that order", () => {
  const { model: subject } = model({
    snapshot: { timestamp: 1, processes: [process("small", { mem: 5 }), process("big", { mem: 90 }), process("middle", { mem: 40 })] },
    services: [{ name: "one", desc: "b" }, { name: "two", desc: "c" }, { name: "three", desc: "a" }]
  });
  assert.deepEqual(subject.list("processes", { sortBy: "mem", direction: "desc" }).rows.map(row => row.name), ["big", "middle", "small"]);
  assert.deepEqual(subject.list("services", { sortBy: "desc", direction: "asc" }).rows.map(row => row.description), ["a", "b", "c"]);
});

test("an empty table says whether there are none, or whether nobody knows", () => {
  const { app, model: subject } = model({ snapshot: {} });
  for (const kind of ["services", "startup"]) {
    assert.equal(subject.list(kind).status, "not-loaded", kind);
    app[`${kind}Error`] = { code: "QUERY_FAILED" };
    assert.equal(subject.list(kind).status, "error", kind);
    app[`${kind}Error`] = null;
    app[`${kind}ReadAt`] = 5;
    assert.deepEqual([subject.list(kind).status, subject.list(kind).total], ["ready", 0], kind);
  }
  assert.equal(subject.list("processes").status, "not-loaded");
  app.snapshot = { timestamp: 9, processes: [process("a")] };
  assert.equal(subject.list("processes").status, "ready");
  app.metricsLost = true;
  assert.equal(subject.list("processes").status, "outdated", "the window says so in its title bar");
});

test("the count of a search is the number of rows the window shows", () => {
  // The window's rows show the command line under the name, and the person's own name is in every row's User column.
  const { app, model: subject } = model({ snapshot: { timestamp: 1, processes: [process("python3", { cmd: "python3 backup-tool.py" }), process("bash")] } });
  app.pages.processes = {};
  app.queueSnapshot = () => {};
  assert.equal(subject.setFilter({ view: "processes", query: "Backup-Tool" }).visible, 1);
  assert.equal(subject.setFilter({ view: "processes", query: "me" }).visible, 0);
  assert.equal(subject.list("processes", { query: "backup-tool" }).total, 0, "a command line can hold a secret, so a list never answers about it");
});

test("the figures of the Performance view can be read, and what the hardware doesn't say is null", () => {
  const { app, model: subject } = model({ snapshot: { timestamp: 7, processes: [process("a")], summary: {
    cpuUsage: 12.5, cores: [{ id: 0, usage: 20 }], memory: { usedBytes: 4, totalBytes: 8 }, swap: { usedBytes: 1, totalBytes: 2 }, loadAverage: [0.5, 0.4, 0.3], uptimeSeconds: 60,
    pressure: { cpu: { avg10: 1.5 } }, disk: { readBytesPerSecond: 10, writeBytesPerSecond: 20, busyPercent: 3, usedBytes: 5, totalBytes: 9, path: "/var" },
    network: { receivedBytesPerSecond: 30, transmittedBytesPerSecond: 40, interfaces: ["wlan0"] },
    gpu: { cards: [{ name: "card0", driver: "amdgpu", busyPercent: 55, memoryUsedBytes: null, memoryTotalBytes: null, sharedUsedBytes: 6, sharedTotalBytes: 7 }] },
    hardware: { temperatures: [{ id: "x", label: "CPU", celsius: 61 }], batteries: [{ name: "BAT0", status: "Charging", capacityPercent: 80 }] }
  } } });
  const seen = subject.performance();
  assert.deepEqual([seen.status, seen.cpuPercent, seen.cores, seen.load, seen.pressurePercent], ["ready", 12.5, [{ id: "0", percent: 20 }], [0.5, 0.4, 0.3], { cpu: 1.5, memory: null, io: null }]);
  assert.deepEqual(seen.network, { receivedBytesPerSecond: 30, transmittedBytesPerSecond: 40, interfaces: ["wlan0"] });
  assert.deepEqual(seen.graphics, [{ driver: "amdgpu", busyPercent: 55, memoryUsedBytes: null, memoryTotalBytes: null, sharedUsedBytes: 6, sharedTotalBytes: 7 }]);
  assert.deepEqual([seen.temperatures, seen.fans, seen.batteries], [[{ label: "CPU", celsius: 61 }], [], [{ name: "BAT0", status: "Charging", percent: 80 }]]);
  app.snapshot = { summary: {} };
  assert.deepEqual([subject.performance().status, subject.performance().cpuPercent, subject.performance().disk.busyPercent], ["not-loaded", null, null], "never 0 for a figure nobody has");
});

function page(more = {}) {
  const alerts = [];
  const app = Object.assign(Object.create(OsTaskManagerApp.prototype), { log: { warn() {} }, alertDialog: async text => { alerts.push(text); }, ...more });
  app.t = (key, values) => `«${words(key, values)}»`;
  return { app, alerts };
}

test("a process the computer needs: the person is told that, for a task and for an app", async () => {
  const needed = { message: "«This computer needs that process to run. It was not stopped.»" };
  for (const [selected, action] of [[{ kind: "processes", key: "a:1" }, "end"], [{ kind: "applications", key: "app" }, "end-app"]]) {
    let refusal = needed;
    const { app, alerts } = page({ selected, snapshot: { processes: [process("a")] }, mergedApplications: () => [{ id: "app", name: "a" }], updateInspector() {},
      runCommand: async () => { app.lastCommandError = refusal; return null; } });
    await app.performAction(action);
    refusal = { message: "Administrator elevation is required." };
    await app.performAction(action);
    assert.deepEqual(alerts, [needed.message, "«a could not be ended.»"], action);
  }
});

test("Settings that doesn't open is said", async () => {
  const { app, alerts } = page({ rpc: async () => { throw new Error("no"); } });
  await app.openStartupSettings();
  assert.deepEqual(alerts, ["««Settings» could not be opened»"]);
});

test("every job has a host check and a live check, and the live script knows it", async () => {
  const { JOBS } = await import("../../../../../scripts/test/task-manager-live-contract.mjs");
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort();
  const of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  assert.deepEqual([...JOBS].sort(), jobs);
});
