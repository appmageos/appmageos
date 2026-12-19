// What App Center and the app list do with a service that is still starting (ServiceRegistry.js).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { AppProvider } from "../src/server/services/app-center/AppProvider.js";
import { BoxAppProvider } from "../src/server/services/app-center/BoxAppProvider.js";
import { RpcClient } from "../src/client/core/RpcClient.js";
import { ServiceRegistry, STILL_STARTING } from "../../user-session-server/src/session/ServiceRegistry.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";

const MACHINES = "org.appmage.Machines::MachinesService";
const later = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function setup(Provider, slowName) {
  const context = new RequestContext(), registry = new ServiceRegistry({ waits: { desktopMs: 20, actionMs: 2_000 } }), made = {};
  const service = (name, methods) => registry.registerService(name, class {
    constructor() { made[name] = (made[name] || 0) + 1; Object.assign(this, methods); }
    async initialize() { if (name === slowName) await later(120); }
  }, { onDemand: true });
  service("TaskRunnerService", { createTask: () => ({ id: "t", status: "pending" }), updateTask() {}, broadcastTasks() {} });
  service(MACHINES, {});
  const appServer = { getContextManager: () => context, getService: (name) => registry.getService(name) };
  await registry.initialize(appServer);
  const center = { appServer, inventoryChanged: async () => {}, enqueueOperation: (task, _runner, work) => { task.status = "running"; void work(); } };
  class Source extends Provider { static definition = { id: "store", profile: "wine" }; }
  return { source: new Source(center), made, registry, context };
}

test("an update pressed while the Task Runner is still starting waits and runs once", async () => {
  const { source, made, registry, context } = await setup(AppProvider, "TaskRunnerService");
  // The desktop asked first and went on without it.
  await assert.rejects(context.run({ desktopPath: true }, () => registry.getService("TaskRunnerService")), { code: "SERVICE_STARTING" });
  let ran = 0;
  assert.equal(await source.task("update", "a.b.C", async () => { ran += 1; return "done"; }, { waitForResult: true }), "done");
  assert.deepEqual([ran, made.TaskRunnerService], [1, 1]);
});

test("a Box app's work begins only when Machines has started", async () => {
  const { source, made, registry } = await setup(BoxAppProvider, MACHINES);
  let machines;
  await source.task("install", "a.b.C", async () => { machines = await registry.getService(MACHINES); }, { waitForResult: true });
  assert.ok(machines);
  assert.equal(made[MACHINES], 1);
});

test("every app shows the answer in the person's language", async () => {
  globalThis.translationManager = { t: (key) => key === STILL_STARTING ? "translated" : key };
  try {
    const client = Object.create(RpcClient.prototype);
    let shown;
    Object.assign(client, { config: { errorHandler: { middleware: {} } }, _clearPending() {}, callbacks: { 1: { reject: (error) => { shown = error; } } } });
    client.handleRpcResponse({ id: 1, error: { code: "SERVICE_STARTING", message: STILL_STARTING } });
    assert.deepEqual([shown.code, shown.message], ["SERVICE_STARTING", "translated"]);
  } finally { delete globalThis.translationManager; }
  for (const language of ["es", "hi", "ta", "ar"]) {
    const words = JSON.parse(await readFile(new URL(`../src/client/i18n/${language}.json`, import.meta.url), "utf8"))[STILL_STARTING];
    assert.ok(words && words !== STILL_STARTING, language);
  }
});
