import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OsMachinesApp, imageProviderType } from "../src/client/components/OsMachinesApp.js";
import { constructMachines } from "./helpers/construct-machines.js";
import { MachinesHeader } from "../src/client/components/MachinesHeader.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const code = expected => error => error.code === expected;
const read = (fixture, id, input = {}) => fixture.commands.read(id, input).value;
const run = (fixture, id, input = {}) => fixture.commands.execute(id, input);
const source = name => fs.readFileSync(fileURLToPath(new URL(`../src/client/components/${name.replace(/^machines\//u, "")}`, import.meta.url)), "utf8");

let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

/**
 * A fake Machines backend behind the same RPC names, driving the REAL window methods and the REAL domain/feature/registry.
 * `behave` lets a test make a provider operation fail or lie so verification and error surfacing are exercised honestly.
 */
function fixture({ failList = [], behave = {} } = {}) {
  const db = {
    environments: [{ id: "env-default", name: "Default", isDefault: true }],
    workloads: [], components: [], blueprints: [], resources: [], operations: [],
    storage: { sizeBytes: 20 * 1024 ** 3, usedBytes: 5 * 1024 ** 3, freeBytes: 15 * 1024 ** 3, maxSizeBytes: 60 * 1024 ** 3, canGrow: true },
    images: [{ id: "img-oci", name: "docker.io/library/alpine:latest", names: ["docker.io/library/alpine:latest"], type: "container", provider: "podman", isCached: true, status: "cached" },
             { id: "img-vm", name: "ubuntu/24.04", names: ["ubuntu/24.04"], type: "vm", provider: "incus", isCached: true, status: "cached" },
             { id: "catalog-x", name: "Arch", type: "vm", provider: "incus", isCached: false, status: "available" }]
  };
  const calls = [];
  const health = (id, value) => { const component = db.components.find(item => item.id === id); if (component) component.live = { ...(component.live || {}), health: value, providerStatus: value }; };
  const handlers = {
    "MachinesEnvironmentRpc.list": () => db.environments,
    "MachinesWorkloadRpc.list": () => db.workloads,
    "MachinesComponentRpc.listBoxRecoveries": () => [{ profile: "ubuntu", key: "restore/box" }],
    "MachinesComponentRpc.configureBox": () => ({ taskId: uuid() }),
    "MachinesComponentRpc.listBoxes": params => params.details ? [{ id: "example", workloadId: "w", access: {}, apps: [] }] : [],
    "MachinesComponentRpc.list": p => db.components.filter(item => !p?.workloadId || item.workloadId === p.workloadId),
    "MachinesBlueprintRpc.list": () => db.blueprints,
    "MachinesResourceRpc.list": () => db.resources,
    "MachinesOperationRpc.list": () => db.operations,
    "MachinesImageRpc.list": () => ({ images: db.images, unread: [] }),
    "MachinesEnvironmentRpc.create": p => { const item = { id: uuid(), name: p.name, description: p.description, isDefault: false, policies: {} }; db.environments.push(item); return item; },
    "MachinesEnvironmentRpc.planDelete": p => ({ workloadsCount: db.workloads.filter(w => w.environmentId === p.id).length, componentsCount: db.components.filter(c => c.environmentId === p.id).length, resourcesCount: db.resources.filter(r => r.environmentId === p.id).length }),
    "MachinesEnvironmentRpc.delete": p => { db.environments = db.environments.filter(item => item.id !== p.id); return true; },
    "MachinesEnvironmentRpc.updatePolicies": p => { const env = db.environments.find(item => item.id === p.id); if (!behave.dropPolicies) env.policies = p.policies; return env; },
    "MachinesWorkloadRpc.create": p => { const item = { id: uuid(), environmentId: p.environmentId, name: p.name, description: p.description || "" }; db.workloads.push(item); return item; },
    "MachinesWorkloadRpc.start": p => { db.components.filter(c => c.workloadId === p.id).forEach(c => health(c.id, "running")); return true; },
    "MachinesWorkloadRpc.stop": p => { db.components.filter(c => c.workloadId === p.id).forEach(c => health(c.id, "stopped")); return true; },
    "MachinesWorkloadRpc.delete": p => { db.workloads = db.workloads.filter(item => item.id !== p.id); db.components = db.components.filter(item => item.workloadId !== p.id); return true; },
    "MachinesWorkloadRpc.saveAsBlueprint": p => { const bp = { id: `bp-${uuid()}`, metadata: { name: p.blueprintName }, components: [] }; db.blueprints.push(bp); return bp; },
    "MachinesComponentRpc.create": p => {
      if (behave.createFails) throw new Error("provider down");
      const item = { id: uuid(), name: p.name, environmentId: p.environmentId, workloadId: p.workloadId, runtimeType: p.runtimeType, environmentVariables: p.environmentVariables, live: { health: "creating" }, hardware: {} };
      db.components.push(item);
      return item;
    },
    "MachinesComponentRpc.start": p => { if (!behave.startLies) health(p.id, "running"); return true; },
    "MachinesComponentRpc.stop": p => { health(p.id, "stopped"); return true; },
    "MachinesComponentRpc.restart": p => { health(p.id, "running"); return true; },
    "MachinesComponentRpc.pause": p => { health(p.id, "paused"); return true; },
    "MachinesComponentRpc.unpause": p => { health(p.id, "running"); return true; },
    "MachinesComponentRpc.reset": p => { health(p.id, "running"); return true; },
    "MachinesComponentRpc.delete": p => { db.components = db.components.filter(item => item.id !== p.id); return true; },
    "MachinesComponentRpc.getLogs": () => Array.from({ length: 300 }, (_v, i) => `line ${i} ${"x".repeat(500)}`).join("\n"),
    "MachinesComponentRpc.updateHardware": p => { const item = db.components.find(c => c.id === p.id); item.hardware = { cpu: { cores: p.hardware.cpu?.cores }, memory: { sizeBytes: p.hardware.memory?.sizeBytes } }; return item; },
    "MachinesComponentRpc.listDevices": p => ({ id: p.id, can: ["iso", "folder", "usb"], devices: db.devices || [] }),
    "MachinesComponentRpc.insertIso": p => { if (!db.devicesLie) db.devices = [...(db.devices || []), { device: "install_media", kind: "iso", path: p.path, startsFrom: Boolean(p.startFrom) }]; return {}; },
    "MachinesComponentRpc.shareFolder": p => { db.devices = [...(db.devices || []), { device: "mount_0", kind: "folder", path: p.path, guestPath: p.guestPath.replace(/\/$/u, "") }]; return {}; },
    "MachinesComponentRpc.connectUsb": p => { db.devices = [...(db.devices || []), { device: "usb_0", kind: "usb", usb: p.usb.toLowerCase() }]; return {}; },
    "MachinesComponentRpc.removeDevice": p => { db.devices = db.devices.filter(item => item.device !== p.device); return {}; },
    "MachinesBlueprintRpc.save": p => { db.blueprints.push(p.blueprint); return p.blueprint; },
    "MachinesBlueprintRpc.apply": p => { const bp = db.blueprints.find(item => item.id === p.blueprintId); const wl = { id: uuid(), environmentId: p.environmentId, name: bp.metadata.name, blueprintId: bp.id }; db.workloads.push(wl); return wl; },
    "MachinesBlueprintRpc.delete": p => { db.blueprints = db.blueprints.filter(item => item.id !== p.id); return true; },
    "MachinesResourceRpc.getStorage": () => db.storage,
    "MachinesResourceRpc.growStorage": p => { if (!behave.growLies) db.storage = { ...db.storage, sizeBytes: p.sizeGb * 1024 ** 3 }; return db.storage; },
    "MachinesResourceRpc.delete": p => { db.resources = db.resources.filter(item => item.id !== p.id); return true; },
    "MachinesImageRpc.pull": p => { const op = { id: `op-${p.reference}`, type: "image.pull", status: behave.pullFails ? "failed" : "running", progress: 10 }; db.operations.push(op); return op; },
    "MachinesImageRpc.delete": p => { db.images = db.images.filter(item => item.id !== p.id); return true; },
    "MachinesOperationRpc.cancel": p => { const op = db.operations.find(item => item.id === p.id); op.status = "cancelled"; return true; }
  };

  const counters = { renders: 0, tabUpdates: 0, alerts: [] };
  // Construct real helper fields, not an app-shaped Domain mock. Only style
  // injection/rendering is stubbed in this host-only RPC fixture.
  const app = constructMachines();
  Object.assign(app, {
    destroyed: false, environments: [], workloads: [], components: [], blueprints: [], images: [], operations: [], resources: [],
    loadState: { status: "loading", errors: {} }, searchQuery: "", _pendingReloads: new Set(), _reloadTimer: null, _shellRendered: true,
    _tabs: [{ id: "tab-1", scope: { type: "launchpad", id: null }, workloadId: null, componentId: null, subView: "launchpad", customTitle: null }], activeTabId: "tab-1",
    contentEl: {}, container: { querySelector: () => null }, statusStrip: { setOperations() {} }, sidebar: { setEnvironments() {} },
    t: value => value, log: { warn() {}, error() {}, debug() {}, info() {} },
    updateTabs() { counters.tabUpdates += 1; },
    renderCurrentTabWorkspace() { counters.renders += 1; const tab = this.currentTab; this.currentViewInstance = tab?.componentId ? { component: this.components.find(item => item.id === tab.componentId) } : null; },
    saveSession() {},
    async alertDialog(message) { counters.alerts.push(message); },
    async destructiveDialog() { return true; },
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (failList.includes(method)) throw new Error(`${method} failed`);
      if (!handlers[method]) throw new Error(`unexpected rpc ${method}`);
      return JSON.parse(JSON.stringify(handlers[method](params) ?? null));
    }
  });
  app.uiController = null;
  app.initializeCapabilities(); app.markCapabilitiesReady();
  const commands = app.applicationContract;
  return { app, commands, db, calls, counters, load: () => app.machineReload(), health };
}

// ---- definitions ------------------------------------------------------------------------------------------------------------------

test("the Machines component validates under the bounded schema subset, with unique ids and a verifier for every mutation", () => {
  const f = fixture();
  const described = f.commands.describe();
  const ids = [...described.commands, ...described.states].map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(described.commands.length, 56);
  assert.equal(described.states.length, 2);
  assert.ok(!ids.includes("machines.search.set"), "there is no search UI, so no search capability is invented");
  const unverified = described.commands.filter(item => !item.verification).map(item => item.id);
  assert.deepEqual(unverified, ["machines.component.metrics.read", "machines.component.logs.read"], "only reading has nothing to verify");
});

test("all component helper schemas derive statically and equal runtime validation", async () => {
  const { extractComponentCapabilities } = await import("../../../../../scripts/lib/extract-component-capabilities.mjs");
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const component = fileURLToPath(new URL("../src/client/components/OsMachinesApp.js", import.meta.url));
  const extracted = await extractComponentCapabilities(component, root, { packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url)) });
  const actual = fixture().commands.describe();
  assert.deepEqual(extracted.gaps, []);
  assert.equal(extracted.commands.length, 56); assert.equal(extracted.states.length, 2);
  for (const [kind, entries] of [["commands", extracted.commands], ["states", extracted.states]]) {
    for (const entry of entries) assert.deepEqual(entry.inputSchema, actual[kind].find(item => item.id === entry.id)?.inputSchema, entry.id);
  }
});

test("registration with the shared UiController is duplicate-rejecting and cleans up", () => {
  const f = fixture();
  const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map();
  const disconnect = f.commands.connectUi(controller);
  for (const id of [...f.commands.describe().commands.map(item => item.id), "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => f.commands.connectUi(controller), /Duplicate agent command id/u);
  disconnect();
  assert.equal(controller.commands.size, 0);
});

// ---- loading, readiness, errors ---------------------------------------------------------------------------------------------------

test("M-006: a failed collection is reported, never silently shown as empty; refresh recovers", async () => {
  const f = fixture({ failList: ["MachinesBlueprintRpc.list"] });
  await f.load();
  const state = read(f, "machines.state");
  assert.equal(state.ready, true);
  assert.equal(state.load.status, "error");
  assert.deepEqual(state.load.failed, ["blueprints"]);
  assert.equal(f.app.environments.length, 1, "the other collections still loaded");
  f.app.rpc = ((original) => async (method, params) => (method === "MachinesBlueprintRpc.list" ? [] : original(method, params)))(f.app.rpc);
  const outcome = await run(f, "machines.refresh");
  assert.equal(outcome.result.status, "ready");
  assert.equal(read(f, "machines.state").load.status, "ready");
});

test("commands are refused until the first load settles, and state reads never throw while loading", async () => {
  const f = fixture();
  assert.equal(read(f, "machines.state").ready, false);
  await assert.rejects(run(f, "machines.environment.create", { name: "x" }), code("CONTROL_NOT_ACTIONABLE"));
  await f.load();
  assert.equal(read(f, "machines.state").ready, true);
});

// ---- environments, workloads, components ------------------------------------------------------------------------------------------

test("environment create is verified by the owning service; delete needs confirm, refuses default and non-empty environments (M-101)", async () => {
  const f = fixture(); await f.load();
  const created = await run(f, "machines.environment.create", { name: "  Lab  " });
  assert.equal(created.verification.passed, true);
  assert.equal(f.db.environments.find(item => item.id === created.result.id).name, "Lab");
  assert.equal(read(f, "machines.state").activeTab.scope.id, created.result.id, "the tab switches to the new environment, as for a human");
  await assert.rejects(run(f, "machines.environment.delete", { id: created.result.id, confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(f, "machines.environment.delete", { id: "env-default", confirm: true }), /Default environment/u);
  const wl = await run(f, "machines.workload.create", { environmentId: created.result.id, name: "stack" });
  await assert.rejects(run(f, "machines.environment.delete", { id: created.result.id, confirm: true }), /still has 1 workload/u);
  await run(f, "machines.workload.delete", { id: wl.result.id, confirm: true });
  const removed = await run(f, "machines.environment.delete", { id: created.result.id, confirm: true });
  assert.equal(removed.verification.passed, true);
  assert.ok(f.db.environments.every(item => item.id !== created.result.id));
  assert.notEqual(read(f, "machines.state").activeTab.scope.id, created.result.id, "no tab keeps pointing at the removed environment");
});

test("component create: auto workload is made and removed again on failure (M-009); env record becomes name/value pairs; read back from the service", async () => {
  const f = fixture(); await f.load();
  const spec = { name: "web", environmentId: "env-default", runtimeType: "podman-container", source: { type: "oci", reference: "alpine" }, environment: [{ name: "A", value: "1" }], ports: [{ host: 8080, container: 80 }] };
  const ok = await run(f, "machines.component.create", spec);
  assert.equal(ok.verification.passed, true);
  assert.equal(ok.result.autoWorkload, true);
  assert.equal(f.db.workloads.find(item => item.id === ok.result.workloadId).name, "web-stack");
  const create = f.calls.find(([method]) => method === "MachinesComponentRpc.create")[1];
  assert.deepEqual(create.environmentVariables, { A: "1" });
  assert.equal(create.asyncProvisioning, true);
  assert.ok(!("environment" in create));
  const before = f.db.workloads.length;
  const failing = fixture({ behave: { createFails: true } }); await failing.load();
  await assert.rejects(run(failing, "machines.component.create", spec), /provider down/u);
  assert.equal(failing.db.workloads.length, 0, "the auto-created workload is removed again");
  assert.equal(before, 1);
});

test("component create rejects a workload from another environment and unknown environments", async () => {
  const f = fixture(); await f.load();
  const other = await run(f, "machines.environment.create", { name: "Other" });
  const wl = await run(f, "machines.workload.create", { environmentId: other.result.id, name: "w" });
  const spec = { name: "c", runtimeType: "podman-container", source: { type: "oci", reference: "alpine" } };
  await assert.rejects(run(f, "machines.component.create", { ...spec, environmentId: "env-default", workloadId: wl.result.id }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(f, "machines.component.create", { ...spec, environmentId: "missing" }), code("TARGET_NOT_FOUND"));
});

test("lifecycle commands are verified against the owning service's reported health, and a lying start is VERIFICATION_FAILED", async () => {
  const f = fixture(); await f.load();
  const created = await run(f, "machines.component.create", { name: "c", environmentId: "env-default", runtimeType: "podman-container", source: { type: "oci", reference: "alpine" } });
  const id = created.result.id;
  assert.equal((await run(f, "machines.component.start", { id })).verification.passed, true);
  assert.equal((await run(f, "machines.component.pause", { id })).verification.passed, true);
  assert.equal((await run(f, "machines.component.unpause", { id })).verification.passed, true);
  assert.equal((await run(f, "machines.component.restart", { id })).verification.passed, true);
  assert.equal((await run(f, "machines.component.stop", { id })).verification.passed, true);
  await assert.rejects(run(f, "machines.component.reset", { id, confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  const liar = fixture({ behave: { startLies: true } }); await liar.load();
  const c = await run(liar, "machines.component.create", { name: "c", environmentId: "env-default", runtimeType: "incus-vm", source: { type: "incus-remote", reference: "ubuntu/24.04" } });
  await assert.rejects(run(liar, "machines.component.start", { id: c.result.id }), code("VERIFICATION_FAILED"));
});

test("workload start/stop verify every component; delete needs confirm and removes components", async () => {
  const f = fixture(); await f.load();
  const wl = await run(f, "machines.workload.create", { environmentId: "env-default", name: "stack" });
  for (const name of ["a", "b"]) await run(f, "machines.component.create", { name, environmentId: "env-default", workloadId: wl.result.id, runtimeType: "podman-container", source: { type: "oci", reference: "alpine" } });
  const started = await run(f, "machines.workload.start", { id: wl.result.id });
  assert.deepEqual(started.verification.evidence.states, ["running"]);
  const stopped = await run(f, "machines.workload.stop", { id: wl.result.id, force: true });
  assert.deepEqual(stopped.verification.evidence.states, ["stopped"]);
  await assert.rejects(run(f, "machines.workload.delete", { id: wl.result.id, confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  const removed = await run(f, "machines.workload.delete", { id: wl.result.id, confirm: true });
  assert.equal(removed.verification.passed, true);
  assert.equal(read(f, "machines.inventory", { kind: "components" }).total, 0);
});

test("discs, folders and USB devices are read back from the machine, and a change that didn't happen is no success", async () => {
  const f = fixture(); await f.load();
  const { id } = (await run(f, "machines.component.create", { name: "c", environmentId: "env-default", runtimeType: "incus-vm", source: { type: "incus-remote", reference: "u" } })).result;
  for (const [command, input] of [["iso.insert", { path: "/home/me/a.iso", startFrom: true }], ["folder.add", { path: "/home/me/work", guestPath: "/mnt/work/" }], ["usb.connect", { usb: "046D:C52B" }], ["device.detach", { device: "mount_0" }]]) {
    assert.equal((await run(f, `machines.component.${command}`, { id, ...input })).verification.passed, true, command);
  }
  assert.deepEqual((await run(f, "machines.component.devices.list", { id })).result.devices.map(item => item.kind), ["iso", "usb"]);
  f.db.devices = []; f.db.devicesLie = true;
  await assert.rejects(run(f, "machines.component.iso.insert", { id, path: "/home/me/a.iso" }), code("VERIFICATION_FAILED"));
});

test("component delete, hardware update, blueprint, resource, image and operation commands are verified independently", async () => {
  const f = fixture(); await f.load();
  const created = await run(f, "machines.component.create", { name: "c", environmentId: "env-default", runtimeType: "incus-vm", source: { type: "incus-remote", reference: "u" } });
  const hw = await run(f, "machines.component.hardware.update", { id: created.result.id, cpuCores: 4, memoryMb: 2048 });
  assert.equal(hw.verification.passed, true);
  const bp = await run(f, "machines.workload.blueprint.save", { id: created.result.workloadId });
  assert.equal(bp.verification.passed, true);
  assert.equal(read(f, "machines.state").activeTab.scope.type, "blueprints");
  const deployed = await run(f, "machines.blueprint.deploy", { blueprintId: bp.result.id, environmentId: "env-default" });
  assert.equal(deployed.verification.passed, true);
  f.db.resources.push({ id: "res-1", name: "data", type: "volume", environmentId: "env-default" });
  await f.load();
  assert.equal((await run(f, "machines.resource.delete", { id: "res-1", confirm: true })).verification.passed, true);
  assert.equal((await run(f, "machines.blueprint.delete", { id: bp.result.id, confirm: true })).verification.passed, true);
  assert.equal((await run(f, "machines.component.delete", { id: created.result.id, confirm: true })).verification.passed, true);
  f.db.operations.push({ id: "op1", status: "running", type: "image.pull", progress: 10 });
  await f.load();
  assert.equal((await run(f, "machines.operation.cancel", { id: "op1" })).verification.passed, true);
});

test("M-104: image delete maps the listed type to the provider type and refuses catalog entries; M-105: pull is verified by the operation the service reports", async () => {
  const f = fixture(); await f.load();
  assert.equal(imageProviderType("container"), "oci");
  assert.equal(imageProviderType("system-container"), "incus-container");
  assert.equal(imageProviderType("bogus"), null);
  await run(f, "machines.image.delete", { type: "container", id: "img-oci", confirm: true });
  assert.deepEqual(f.calls.find(([method]) => method === "MachinesImageRpc.delete")[1], { type: "oci", id: "img-oci", answerWithinMs: 12_000 });
  await assert.rejects(run(f, "machines.image.delete", { type: "vm", id: "catalog-x", confirm: true }), /not cached/u);
  const pulled = await run(f, "machines.image.pull", { type: "container", reference: "redis:7" });
  assert.equal(pulled.verification.passed, true);
  assert.equal(pulled.result.operationId, "op-redis:7");
  assert.equal(pulled.result.status, "running");
  const failing = fixture({ behave: { pullFails: true } }); await failing.load();
  await assert.rejects(run(failing, "machines.image.pull", { type: "container", reference: "x:1" }), code("VERIFICATION_FAILED"));
  assert.deepEqual(f.calls.find(([method]) => method === "MachinesImageRpc.pull")[1], { type: "oci", reference: "redis:7" });
});

test("environment policies are verified by reading each supplied value back (M-016 is surfaced, not hidden)", async () => {
  const f = fixture(); await f.load();
  const policies = { lifecycle: { autoStart: true, bootPriority: 3 }, quotas: { maxCpuCores: 4 } };
  assert.equal((await run(f, "machines.environment.policies.update", { id: "env-default", policies })).verification.passed, true);
  const dropping = fixture({ behave: { dropPolicies: true } }); await dropping.load();
  await assert.rejects(run(dropping, "machines.environment.policies.update", { id: "env-default", policies }), code("VERIFICATION_FAILED"));
});

// ---- navigation and queries -------------------------------------------------------------------------------------------------------

test("tabs, scope, workload and component navigation are exact-id, verified and refuse stale targets", async () => {
  const f = fixture(); await f.load();
  const wl = await run(f, "machines.workload.create", { environmentId: "env-default", name: "stack" });
  const comp = await run(f, "machines.component.create", { name: "c", environmentId: "env-default", workloadId: wl.result.id, runtimeType: "podman-container", source: { type: "oci", reference: "alpine" } });
  assert.equal((await run(f, "machines.scope.select", { type: "environment", id: "env-default" })).verification.passed, true);
  await assert.rejects(run(f, "machines.scope.select", { type: "environment", id: "nope" }), code("TARGET_NOT_FOUND"));
  assert.equal((await run(f, "machines.workload.open", { id: wl.result.id })).verification.passed, true);
  const first = f.app.activeTabId;
  const open = await run(f, "machines.component.open", { id: comp.result.id, view: "terminal" });
  assert.equal(open.verification.passed, true);
  assert.equal(read(f, "machines.state").activeTab.subView, "terminal");
  assert.equal((await run(f, "machines.tab.select", { tabId: first })).verification.passed, true);
  await assert.rejects(run(f, "machines.tab.select", { tabId: "gone" }), code("TARGET_NOT_FOUND"));
  assert.equal(read(f, "machines.state").tabs.length, 2);
  f.app.renameTabTitle = f.app.renameTabTitle.bind(f.app);
  const renamed = await run(f, "machines.tab.rename", { tabId: first, title: "  Build box " });
  assert.equal(renamed.verification.passed, true);
  assert.equal(read(f, "machines.state").tabs.find(tab => tab.id === first).title, "Build box");
  await run(f, "machines.tab.rename", { tabId: first, title: "" });
  assert.equal(read(f, "machines.state").tabs.find(tab => tab.id === first).title, null);
  await assert.rejects(run(f, "machines.tab.rename", { tabId: "gone", title: "x" }), code("TARGET_NOT_FOUND"));
});

test("with more tabs than the bounded list, the active tab is still listed and a new tab verifies", async () => {
  const f = fixture(); await f.load();
  for (let i = 0; i < 30; i += 1) await run(f, "machines.tab.new");
  const state = read(f, "machines.state");
  assert.equal(state.tabCount, 31);
  assert.equal(state.tabs.length, 16);
  assert.ok(state.tabs.some(tab => tab.active), "the active tab is never hidden by the bound");
  const fresh = await run(f, "machines.tab.new");
  assert.equal(fresh.verification.passed, true);
  const renamed = await run(f, "machines.tab.rename", { tabId: fresh.result.tabId, title: "late" });
  assert.equal(renamed.verification.passed, true);
});

test("terminal input needs confirmation, a running component and a connected terminal, and is verified only as accepted by the Terminal service", async () => {
  const f = fixture();
  const sessionId = "11111111-1111-4111-8111-111111111111";
  f.db.components.push({ id: "c1", name: "n", environmentId: "env-default", workloadId: "w", runtimeType: "podman-container", live: { health: "running" } });
  f.db.components.push({ id: "c2", name: "m", environmentId: "env-default", workloadId: "w", runtimeType: "podman-container", live: { health: "stopped" } });
  const written = [];
  let listed = [{ id: sessionId }];
  const handlers = {
    "TerminalRpc.writeInput": p => { written.push(p); return { accepted: true, sessionId: p.sessionId, bytes: p.data.length }; },
    "TerminalRpc.listSessions": () => listed
  };
  await f.load();
  const baseRpc = f.app.rpc;
  f.app.rpc = async (method, params) => (handlers[method] ? JSON.parse(JSON.stringify(handlers[method](params))) : baseRpc(method, params));
  const input = { id: "c1", text: "echo hi", confirm: true };
  await assert.rejects(run(f, "machines.terminal.input.send", { ...input, confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(f, "machines.terminal.input.send", input), /Open the component's terminal first/u);
  assert.equal(read(f, "machines.state").terminal, null);
  f.app._cachedViews = new Map([["term:c1", { session: { id: sessionId } }]]);
  await assert.rejects(run(f, "machines.terminal.input.send", { ...input, id: "c2" }), /not running/u);
  await assert.rejects(run(f, "machines.terminal.input.send", { ...input, text: "a\u0007b" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(f, "machines.terminal.input.send", { ...input, text: "x".repeat(1025) }), code("INVALID_COMMAND_INPUT"));
  const ok = await run(f, "machines.terminal.input.send", input);
  assert.equal(ok.verification.passed, true);
  assert.equal(ok.verification.evidence.completion, "not-observed");
  assert.deepEqual(written, [{ sessionId, data: "echo hi\r" }]);
  assert.ok(!JSON.stringify(ok.result).includes("echo hi"), "the typed text is not echoed back in the result");
  listed = [];
  await assert.rejects(run(f, "machines.terminal.input.send", { ...input, enter: false }), code("VERIFICATION_FAILED"));
  assert.equal(written.at(-1).data, "echo hi");
});

test("console controls need a running VM with an open display and are verified from the viewer's own status, never the request", { timeout: 60_000 }, async () => {
  const f = fixture();
  f.db.components.push({ id: "vm1", name: "vm", environmentId: "env-default", workloadId: "w", runtimeType: "incus-vm", live: { health: "running" } });
  f.db.components.push({ id: "ct1", name: "ct", environmentId: "env-default", workloadId: "w", runtimeType: "podman-container", live: { health: "running" } });
  const viewer = { autoScale: true, fullscreenRequested: false, fullscreenConfirmed: false, grabActive: true, mouseGrabbed: true, keyboardGrabbed: true, releaseConfirmed: true, combosQueued: 0, lastCombo: "", connected: true, displayActive: true };
  const calls = [];
  let active = true;
  const handlers = {
    "MachinesConsoleRpc.getViewerStatus": p => { if (!active || p.sessionId !== "native-vm1") throw new Error("Native console session is not active"); return { ...viewer }; },
    "MachinesConsoleRpc.setAutoscale": p => { calls.push(["autoscale", p]); viewer.autoScale = p.enabled; return { status: "ok" }; },
    "MachinesConsoleRpc.setFullscreen": p => { calls.push(["fullscreen", p]); viewer.fullscreenRequested = p.enabled; return { status: "ok" }; },
    "MachinesConsoleRpc.ungrab": () => { const was = viewer.grabActive; if (!viewer.releaseConfirmed) return { status: "ok", was_active: was }; if (viewer.unknownGrab) { viewer.grabActive = null; viewer.mouseGrabbed = null; viewer.keyboardGrabbed = null; return { status: "ok", was_active: was }; } viewer.grabActive = false; viewer.mouseGrabbed = false; viewer.keyboardGrabbed = false; return { status: "ok", was_active: was }; },
    "MachinesConsoleRpc.grab": () => { if (viewer.grabWorks === "mouse") { viewer.mouseGrabbed = true; viewer.keyboardGrabbed = false; viewer.grabActive = true; } else if (viewer.grabWorks === "keyboard") { viewer.keyboardGrabbed = true; viewer.mouseGrabbed = false; viewer.grabActive = true; } else if (viewer.grabWorks) { viewer.mouseGrabbed = true; viewer.keyboardGrabbed = true; viewer.grabActive = true; } return { status: "ok", requested: true }; },
    "MachinesConsoleRpc.sendKeyCombo": p => { if (p.combo === "alt-tab" && viewer.rejectKeys) return { status: "error", message: "SPICE display is not active" }; viewer.combosQueued += 1; viewer.lastCombo = p.combo; return { status: "ok" }; },
    "MachinesConsoleRpc.takeScreenshot": () => ({ name: "shot-1.png", path: "/run/user/1000/appmage/spice-shots/shot-1.png", bytes: 120, width: 8, height: 4, verified: true })
  };
  await f.load();
  const baseRpc = f.app.rpc;
  f.app.rpc = async (method, params) => { if (!handlers[method]) return baseRpc(method, params); return JSON.parse(JSON.stringify(handlers[method](params))); };

  await assert.rejects(run(f, "machines.console.autoscale.set", { id: "ct1", enabled: false }), /Only virtual machine/u);
  active = false;
  await assert.rejects(run(f, "machines.console.autoscale.set", { id: "vm1", enabled: false }), /Open the component's display first/u);
  active = true;

  assert.equal((await run(f, "machines.console.autoscale.set", { id: "vm1", enabled: false })).verification.evidence.autoScale, false);
  const key = await run(f, "machines.console.key.send", { id: "vm1", combo: "ctrl-alt-del" });
  assert.equal(key.verification.evidence.completion, "not-observed");
  assert.equal(key.verification.evidence.queued, 1);
  await assert.rejects(run(f, "machines.console.key.send", { id: "vm1", combo: "format-disk" }), code("INVALID_COMMAND_INPUT"));
  viewer.rejectKeys = true;
  await assert.rejects(run(f, "machines.console.key.send", { id: "vm1", combo: "alt-tab" }), /not active/u);
  const ungrab = await run(f, "machines.console.cursor-capture.set", { id: "vm1", captured: false });
  assert.equal(ungrab.result.wasActive, true);
  // a capture SPICE does not confirm is never success, whatever the viewer acknowledged, and one device is not enough
  await assert.rejects(run(f, "machines.console.cursor-capture.set", { id: "vm1", captured: true }), code("VERIFICATION_FAILED"));
  viewer.grabWorks = "mouse";
  await assert.rejects(run(f, "machines.console.cursor-capture.set", { id: "vm1", captured: true }), code("VERIFICATION_FAILED"));
  viewer.grabWorks = "keyboard";
  await assert.rejects(run(f, "machines.console.cursor-capture.set", { id: "vm1", captured: true }), code("VERIFICATION_FAILED"));
  // a release the viewer acknowledged but SPICE never confirmed stays failed
  viewer.releaseConfirmed = false;
  await assert.rejects(run(f, "machines.console.cursor-capture.set", { id: "vm1", captured: false }), code("VERIFICATION_FAILED"));
  viewer.releaseConfirmed = true;
  // missing observations are unknown, and unknown can never satisfy release
  viewer.unknownGrab = true;
  await assert.rejects(run(f, "machines.console.cursor-capture.set", { id: "vm1", captured: false }), code("VERIFICATION_FAILED"));
  viewer.unknownGrab = false;
  viewer.grabWorks = true;
  assert.equal((await run(f, "machines.console.cursor-capture.set", { id: "vm1", captured: true })).verification.evidence.grabActive, true);
  // HUD pin is read back from the view, the bar and the rendered button
  await assert.rejects(run(f, "machines.console.hud-pin.set", { id: "vm1", pinned: true }), /Open the component's display first/u);
  f.app.currentViewInstance = { component: { id: "vm1" }, isPinned: false, capabilityBar: { isPinned: false, container: null }, updateCapabilityBar() { this.capabilityBar.isPinned = this.isPinned; } };
  assert.equal((await run(f, "machines.console.hud-pin.set", { id: "vm1", pinned: true })).verification.passed, true);
  const shot = await run(f, "machines.console.screenshot.take", { id: "vm1" });
  assert.equal(shot.verification.passed, true);
  assert.ok(!("path" in shot.result), "the file location is not handed to the agent");
  // fullscreen: the requested flag is never proof, only the window system's confirmation is
  await assert.rejects(run(f, "machines.console.fullscreen.set", { id: "vm1", enabled: true }), code("VERIFICATION_FAILED"));
  viewer.fullscreenConfirmed = true;
  viewer.windowStateSeen = true;
  assert.equal((await run(f, "machines.console.fullscreen.set", { id: "vm1", enabled: true })).verification.passed, true);
  // leaving fullscreen is only verified when the window state was actually observed, never from an absent field
  viewer.fullscreenConfirmed = false;
  viewer.windowStateSeen = false;
  await assert.rejects(run(f, "machines.console.fullscreen.set", { id: "vm1", enabled: false }), code("VERIFICATION_FAILED"));
  viewer.windowStateSeen = true;
  assert.equal((await run(f, "machines.console.fullscreen.set", { id: "vm1", enabled: false })).verification.passed, true);
});

test("inventory is bounded, filterable and never exposes more than ids, names and lifecycle state", async () => {
  const f = fixture(); await f.load();
  for (let i = 0; i < 130; i += 1) f.db.components.push({ id: `c${i}`, name: `n${i}`, environmentId: "env-default", workloadId: "w", runtimeType: "podman-container", live: { health: "running" }, environmentVariables: { SECRET: "x" } });
  await f.load();
  const page = read(f, "machines.inventory", { kind: "components", limit: 100 });
  assert.equal(page.rows.length, 100);
  assert.equal(page.truncated, true);
  assert.ok(!JSON.stringify(page).includes("SECRET"));
  assert.equal(read(f, "machines.inventory", { kind: "components", workloadId: "other" }).total, 0);
  assert.throws(() => f.commands.read("machines.inventory", { kind: "nope" }), code("INVALID_COMMAND_INPUT"));
});

test("logs are bounded to 200 lines of 240 characters and 40,000 characters in total", async () => {
  const f = fixture(); await f.load();
  f.db.components.push({ id: "c1", name: "n", environmentId: "env-default", workloadId: "w", runtimeType: "podman-container", live: { health: "running" } });
  await f.load();
  const { result } = await run(f, "machines.component.logs.read", { id: "c1", tail: 200 });
  assert.ok(result.count <= 200);
  assert.ok(result.lines.every(line => line.length <= 240));
  assert.ok(result.lines.join("").length <= 40_000);
  assert.equal(result.truncated, true);
  assert.match(result.lines.at(-1), /^line 299 /u, "the newest line is kept");
  await assert.rejects(run(f, "machines.component.logs.read", { id: "c1", tail: 201 }), code("INVALID_COMMAND_INPUT"));
});

// ---- schema and payload boundaries ------------------------------------------------------------------------------------------------

test("malformed, oversized and unknown-property inputs are rejected before any RPC", async () => {
  const f = fixture(); await f.load();
  const before = f.calls.length;
  await assert.rejects(run(f, "machines.component.create", { name: "c", environmentId: "e", runtimeType: "docker", source: { type: "oci" } }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(f, "machines.component.create", { name: "c", environmentId: "e", runtimeType: "podman-container", source: { type: "oci" }, extra: 1 }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(f, "machines.component.create", { name: "x".repeat(65), environmentId: "e", runtimeType: "podman-container", source: { type: "oci" } }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(f, "machines.component.create", { name: "c", environmentId: "e", runtimeType: "podman-container", source: { type: "oci" }, ports: [{ host: 70000, container: 1 }] }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(f, "machines.image.pull", { type: "container", reference: undefined }), code("INVALID_PAYLOAD"));
  assert.equal(f.calls.length, before);
});

test("a command that cannot settle blocks the next one with COMMAND_BUSY, and a destroyed window refuses everything", async () => {
  const f = fixture(); await f.load();
  f.db.workloads.push({ id: "w1", environmentId: "env-default", name: "w" });
  await f.load();
  let release;
  let hung = false;
  f.app.rpc = () => (hung ? Promise.resolve([]) : (hung = true, new Promise(resolve => { release = () => resolve(true); })));
  const slow = run(f, "machines.workload.create", { name: "slow", environmentId: "env-default" });
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(run(f, "machines.tab.new"), code("COMMAND_BUSY"));
  release();
  await slow.catch(() => null);
  f.commands.destroy();
  await assert.rejects(run(f, "machines.tab.new"), code("CONTRACT_CLOSED"));
});

// ---- the window's human entry points use the same executor -------------------------------------------------------------------------

function humanApp(f) {
  f.app.attachApplicationContract = undefined;
  return f.app;
}

test("M-001/M-005: the window's own start/stop/restart methods run the shared command and surface failures instead of swallowing them", async () => {
  const f = fixture(); await f.load();
  const created = await run(f, "machines.component.create", { name: "c", environmentId: "env-default", runtimeType: "podman-container", source: { type: "oci", reference: "alpine" } });
  const app = humanApp(f);
  assert.equal(typeof app.restartComponent, "function", "restartComponent exists");
  assert.equal(await app.startComponent(created.result.id), true);
  assert.equal(f.app.components.find(item => item.id === created.result.id).live.health, "running");
  assert.equal(await app.restartComponent(created.result.id), true);
  const missing = await app.stopComponent("00000000-0000-4000-8000-ffffffffffff");
  assert.equal(missing, false);
  assert.match(f.counters.alerts.at(-1), /This isn't there any more/u);
});

test("the window's create dialogs path: record env vars, auto workload and undefined fields reach the command as typed input", async () => {
  const f = fixture(); await f.load();
  const result = await f.app.createComponent({
    name: "db", environmentId: "env-default", workloadId: "__new__", runtimeType: "podman-container", source: { type: "oci", reference: "postgres" },
    environmentVariables: { POSTGRES_DB: "main" }, command: undefined, networkMode: "bridge", asyncProvisioning: true,
    security: { privileged: true, nesting: false }, hardware: { cpu: { cores: 2 }, memory: { sizeString: "512MiB" } }
  });
  assert.ok(result.id);
  const create = f.calls.find(([method]) => method === "MachinesComponentRpc.create")[1];
  assert.deepEqual(create.environmentVariables, { POSTGRES_DB: "main" });
  assert.ok(!JSON.stringify(create).includes("privileged"));
});

test("human error path: a failing create reaches the dialog as a thrown error, a failing click as an alert", async () => {
  const f = fixture({ behave: { createFails: true } }); await f.load();
  await assert.rejects(f.app.createComponent({ name: "c", environmentId: "env-default", runtimeType: "podman-container", source: { type: "oci", reference: "a" } }), /provider down/u);
  assert.equal(await f.app.deleteComponent("00000000-0000-4000-8000-ffffffffffff"), false);
  assert.equal(f.counters.alerts.length, 1);
});

// ---- backend events ---------------------------------------------------------------------------------------------------------------

test("M-007: health-change, operation and structural events update the window; deletions disappear after the coalesced re-read", async () => {
  const f = fixture(); await f.load();
  const created = await run(f, "machines.component.create", { name: "c", environmentId: "env-default", runtimeType: "podman-container", source: { type: "oci", reference: "alpine" } });
  const id = created.result.id;
  f.app.handleMachinesEvent({ type: "component.state.changed", data: { componentId: id, payload: { currentHealth: "error", providerStatus: "exited" } } });
  assert.equal(f.app.components.find(item => item.id === id).live.health, "error");
  f.app.handleMachinesEvent({ type: "operation.progress", data: { payload: { id: "op9", progress: 40, message: "pulling" } } });
  assert.equal(f.app.operations.find(item => item.id === "op9").progress, 40);
  f.db.components = [];
  f.app.handleMachinesEvent({ type: "component.deleted", data: { componentId: id, payload: { id } } });
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(f.app.components.length, 0);
});

test("Root teardown releases its header's real window listener", () => {
  const f = fixture(), priorWindow = globalThis.window, priorDocument = globalThis.document;
  const listeners = new Set();
  globalThis.window = { removeEventListener(_event, callback) { listeners.delete(callback); } };
  globalThis.document = { removeEventListener() {} };
  try {
    f.app.header = new MachinesHeader(f.app);
    listeners.add(f.app.header.onWindowClick); // the exact listener installed by mount()
    f.app.destroy();
    assert.equal(listeners.size, 0, "Header listener survived the owning app");
    assert.equal(f.app._componentDisposed, true);
  } finally { globalThis.window = priorWindow; globalThis.document = priorDocument; }
});

test("destroying the window removes the machines:event listener and pending reload timers (M-008)", () => {
  const f = fixture();
  const removed = [];
  const socket = { on() {}, off: (event, handler) => removed.push([event, handler]) };
  Object.defineProperty(f.app, "socket", { value: socket, configurable: true });
  f.app.setupEventSubscriptions();
  const scopes = [];
  f.app.workloads = [{ id: "boxes", labels: { "io.appmage.boxes": "default" } }];
  f.app.drillIntoWorkload = id => scopes.push(id);
  f.app._boxesLink({ appId: "another", tab: "boxes" });
  f.app._boxesLink({ appId: "org.appmage.Machines", tab: "boxes" });
  assert.deepEqual(scopes, ["boxes"]);
  f.app.scheduleReload(["components"]);
  assert.ok(f.app._reloadTimer);
  f.app.currentViewInstance = null;
  Object.getPrototypeOf(OsMachinesApp.prototype).destroy = Object.getPrototypeOf(OsMachinesApp.prototype).destroy || (() => {});
  try { f.app.destroy(); } catch { /* base-class teardown needs a mounted shell */ }
  assert.deepEqual(removed.map(item => item[0]), ["app:open-tab", "boxes-changed", "machines:event"]);
  assert.equal(f.app._reloadTimer, null);
});

// ---- static guards for the defect classes found in the inventory -------------------------------------------------------------------

test("static: the window defines each method once and every host method the views call exists", () => {
  const app = source("OsMachinesApp.js");
  const names = [...app.matchAll(/^  (?:async )?([A-Za-z_]\w*)\([^)]*\) \{/gmu)].map(match => match[1]);
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index && name !== "if");
  assert.deepEqual([...new Set(duplicates)], [], "duplicate method definitions shadow each other");
  assert.ok(!/this\.currentViewType/u.test(app), "currentViewType was never assigned");
  const defined = new Set(names);
  const called = new Set();
  for (const file of ["machines/MachinesHeader.js", "machines/views/MachinesEnvironmentView.js", "machines/views/MachinesImagesView.js", "machines/views/MachinesBlueprintsView.js", "machines/console/MachinesMetricsView.js", "machines/console/MachinesTerminalView.js"]) {
    for (const match of source(file).matchAll(/this\.host\.([A-Za-z_]\w*)\(/gu)) called.add(match[1]);
  }
  const inherited = new Set(["t", "rpc", "confirmDialog", "alertDialog", "destructiveDialog", "promptDialog"]);
  const missing = [...called].filter(name => !defined.has(name) && !inherited.has(name));
  assert.deepEqual(missing, [], "views call host methods the window does not define");
});

test("static: views and dialogs mutate through host methods, not by stamping health locally or calling Machines RPCs for mutations", () => {
  for (const file of ["machines/views/MachinesEnvironmentView.js", "machines/dialogs/MachinesEnvironmentPolicyDialog.js"]) {
    const text = source(file);
    assert.ok(!/\.live\.health\s*=/u.test(text), `${file} stamps health locally`);
    assert.ok(!/updatePolicies|updateHardware/u.test(text.replace(/updateEnvironmentPolicies|updateComponentHardware/gu, "")), `${file} calls a mutating RPC directly`);
  }
  assert.ok(!/AppMageDialog\?\.confirm/u.test(source("machines/views/MachinesEnvironmentView.js")));
});

test("the window overrides only the OsAppShellBase methods it intends to (no accidental shadowing such as selectTab; closeTab asks about a running program first)", async () => {
  const { OsAppShellBase } = await import("@appmage/app-sdk");
  const own = Object.getOwnPropertyNames(OsMachinesApp.prototype).filter(name => name !== "constructor" && typeof Object.getOwnPropertyDescriptor(OsMachinesApp.prototype, name).value === "function");
  const inherited = new Set();
  for (let proto = OsAppShellBase.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) for (const name of Object.getOwnPropertyNames(proto)) inherited.add(name);
  const shadowed = own.filter(name => inherited.has(name)).sort();
  assert.deepEqual(shadowed, ["closeTab", "closeTabUnattended", "destroy", "initialize", "onTabRenameRequested", "runningPrograms", "terminalPanels"]);   // selectTab belongs to the base tab strip
});

// ---- the authored inventory, the live script and the feature agree --------------------------------------------------------------------

test("the operation inventory maps every feature command and state, and a live script tries each job", async () => {
  const live = await import("../../../../../scripts/test/machines-live-contract.mjs");
  const authored = JSON.parse(fs.readFileSync(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = authored.operationInventory.jobs;
  const f = fixture();
  const described = f.commands.describe();
  const executionRefs = new Set(jobs.map(job => job.execution.reference === "app.state.read" ? job.execution.input.id : job.execution.reference));
  for (const command of described.commands) assert.ok(executionRefs.has(command.id), `command ${command.id} has no inventory job`);
  for (const state of described.states) assert.ok(executionRefs.has(state.id), `state ${state.id} has no inventory job`);
  const elsewhere = new Set(authored.qualification.checks.filter(check => check.kind === "live" && check.id !== "installed").flatMap(check => check.jobs));   // tried by a script of their own
  const ids = jobs.map(job => job.id);
  assert.deepEqual(live.JOBS.filter(id => !ids.includes(id)), [], "the installed script names a job that is not in the inventory");
  assert.deepEqual(ids.filter(id => !live.JOBS.includes(id) && !elsewhere.has(id)), [], "no live script tries these jobs");
  for (const id of [...live.ENGINE_JOBS, ...live.DOWNLOAD_JOBS]) assert.ok(live.JOBS.includes(id), `${id} is not a job`);
  const unsupported = authored.operationInventory.unsupportedJobs.filter(item => item.nonJobCapability !== true).map(item => item.id);
  assert.deepEqual(unsupported, [], "no unsupported user job remains; the only exception is generic menu dispatch");
});

test("installed script preflight refuses an open Machines window and engine selection never invents an image", async () => {
  const { startPreflight, chooseEngineImage } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  assert.equal(startPreflight({ windows: [], controllers: [] }).safe, true);
  assert.equal(startPreflight({ windows: [{}], controllers: [] }).safe, false);
  assert.equal(startPreflight({ windows: [], controllers: [{}] }).safe, false);
  assert.equal(startPreflight({ windows: null, controllers: [] }).safe, false);
  assert.equal(chooseEngineImage([]).image, null);
  assert.match(chooseEngineImage([{ isCached: false, provider: "podman", name: "x" }]).reason, /--pull/u);
  const pick = chooseEngineImage([
    { id: "b", isCached: true, provider: "podman", names: ["big:1"], sizeBytes: 900 },
    { id: "a", isCached: true, provider: "podman", names: ["small:1"], sizeBytes: 10 },
    { id: "v", isCached: true, provider: "incus", names: ["vm"], sizeBytes: 1 }
  ]);
  assert.deepEqual(pick.image, { id: "a", reference: "small:1" });
});

test("the live script's independent PNG decoder accepts a complete image and rejects corrupt, truncated and mismatched ones", async () => {
  const zlib = await import("node:zlib");
  const { decodePngSummary } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type, "latin1"), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body)); return Buffer.concat([len, body, crc]); };
  const png = (width, height, rawLength) => {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.alloc(rawLength ?? height * (1 + width * 3)))), chunk("IEND", Buffer.alloc(0))]);
  };
  assert.deepEqual(decodePngSummary(png(6, 3)), { width: 6, height: 3, colorType: 2, depth: 8, rawBytes: 3 * (1 + 18) });
  assert.throws(() => decodePngSummary(png(6, 3, 10)), /does not match/u);
  const damaged = Buffer.from(png(6, 3)); damaged[40] ^= 0xff;
  assert.throws(() => decodePngSummary(damaged), /CRC|inflate|incorrect|invalid/iu);
  assert.throws(() => decodePngSummary(png(6, 3).subarray(0, 60)), /truncated|incomplete/u);
  assert.throws(() => decodePngSummary(Buffer.alloc(64, 7)), /not a PNG/u);
});

test("saved tab-session snapshot and restore: eval values are never lost, absent differs from empty, readback must match exactly", async () => {
  const { unwrapEval, sessionReadCode, sessionRestoreCode, sessionMatches, SESSION_KEY } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  assert.deepEqual(unwrapEval({ ok: true, present: true, value: "x" }), { ok: true, present: true, value: "x" });   // direct value (the real os-cfg ui eval shape)
  assert.deepEqual(unwrapEval({ results: [{ ok: true, value: { ok: true, present: false, value: null } }] }), { ok: true, present: false, value: null });
  assert.equal(unwrapEval(undefined), undefined);

  // run the generated code against a real Storage-like object to prove it restores exactly
  const run = (code, storage) => new Function("localStorage", `return (function(){ ${code} })();`)(storage);
  const store = () => { const data = new Map(); return { getItem: key => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)), removeItem: key => data.delete(key), data }; };
  const original = store(); original.setItem(SESSION_KEY, JSON.stringify({ tabs: [{ id: "u" }], activeTabId: "u" }));
  const snapshot = run(sessionReadCode(), original);
  assert.deepEqual({ ok: snapshot.ok, present: snapshot.present }, { ok: true, present: true });
  original.setItem(SESSION_KEY, JSON.stringify({ tabs: new Array(30).fill({ id: "t" }) }));   // the run pollutes it
  const readback = run(sessionRestoreCode(snapshot), original);
  assert.equal(sessionMatches(snapshot, readback), true);
  assert.equal(original.getItem(SESSION_KEY), snapshot.value);

  // an originally absent key is removed again, and an empty string is a different state from absent
  const absent = store();
  const none = run(sessionReadCode(), absent);
  assert.equal(none.present, false);
  absent.setItem(SESSION_KEY, "polluted");
  assert.equal(sessionMatches(none, run(sessionRestoreCode(none), absent)), true);
  assert.equal(absent.getItem(SESSION_KEY), null);
  const empty = store(); empty.setItem(SESSION_KEY, "");
  const emptySnapshot = run(sessionReadCode(), empty);
  assert.equal(emptySnapshot.present, true);
  assert.equal(sessionMatches(emptySnapshot, { ok: true, present: false, value: null }), false);

  // failures are never a match: unreadable storage, missing readback, a snapshot that was itself a failure
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } };
  const failedRead = run(sessionReadCode(), broken);
  assert.deepEqual({ ok: failedRead.ok }, { ok: false });
  assert.equal(sessionMatches(snapshot, run(sessionRestoreCode(snapshot), broken)), false);
  assert.equal(sessionMatches(snapshot, undefined), false);
  assert.equal(sessionMatches(failedRead, { ok: true, present: false, value: null }), false);
});

test("tab-session diagnostics carry presence, length and a digest, never the saved content", async () => {
  const { describeSession } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  const secret = JSON.stringify({ tabs: [{ id: "PRIVATE-TAB-TITLE" }] });
  const described = JSON.stringify(describeSession({ ok: true, present: true, value: secret }));
  assert.ok(!described.includes("PRIVATE-TAB-TITLE"));
  assert.deepEqual(Object.keys(JSON.parse(described)).sort(), ["bytes", "digest", "ok", "present"]);
  assert.equal(JSON.parse(described).bytes, Buffer.byteLength(secret));
  assert.deepEqual(describeSession({ ok: false, error: "contains PRIVATE-TAB-TITLE" }), { ok: false, failure: "storage-error" });
  assert.deepEqual(describeSession(undefined), { ok: false, failure: "no-result" });
  assert.deepEqual(describeSession({ ok: true, present: false, value: null }), { ok: true, present: false, bytes: 0, digest: null });
  // the script source never formats a raw readback or snapshot into a message
  const source = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/test/machines-live-contract.mjs", import.meta.url)), "utf8");
  assert.ok(!/JSON\.stringify\((readback|sessionSnapshot)\)/u.test(source));
});

test("post-close session proof detects a mutation by the closing window, repairs it, and fails when it cannot", async () => {
  const { reconcileSession } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  const snapshot = { ok: true, present: true, value: "ORIGINAL-PRIVATE" };
  // unchanged after close
  assert.deepEqual(await reconcileSession({ snapshot, read: async () => ({ ok: true, present: true, value: "ORIGINAL-PRIVATE" }), restore: async () => true }), { ok: true, mutatedAfterClose: false });
  // the closing window wrote the session: detected, restored, confirmed
  let stored = { ok: true, present: true, value: "WRITTEN-BY-CLOSING-WINDOW" };
  const repaired = await reconcileSession({ snapshot, read: async () => stored, restore: async () => { stored = { ok: true, present: true, value: "ORIGINAL-PRIVATE" }; return true; } });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.mutatedAfterClose, true);
  assert.ok(!JSON.stringify(repaired).includes("PRIVATE") && !JSON.stringify(repaired).includes("WRITTEN"), "no saved content in the outcome");
  // a restore that does not take effect is a failure, never success
  const stuck = await reconcileSession({ snapshot, read: async () => ({ ok: true, present: true, value: "OTHER" }), restore: async () => true });
  assert.equal(stuck.ok, false);
  // an unreadable store after close is a failure
  assert.equal((await reconcileSession({ snapshot, read: async () => ({ ok: false, error: "x" }), restore: async () => true })).ok, false);
  // a key that came back after being absent is detected too
  const absent = { ok: true, present: false, value: null };
  assert.equal((await reconcileSession({ snapshot: absent, read: async () => ({ ok: true, present: true, value: "{}" }), restore: async () => false })).ok, false);
  // wiring: the script runs the post-close proof in the failure path as well (it lives in finally, after windows are closed)
  const source = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/test/machines-live-contract.mjs", import.meta.url)), "utf8");
  const closeAt = source.indexOf('attempt("close owned windows"');
  const verifyAt = source.indexOf('attempt("verify the saved tab session after the window closed"');
  assert.ok(closeAt > 0 && verifyAt > closeAt);
});

test("only the image proven to belong to the fixture instance is owned; unrelated, pre-cached and unprovable images are left alone", async () => {
  const { ownedFixtureImage } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  const FIXTURE = "6adcc02187a531bb435e7b7417eaeed876d6da025652087bab4d4973a5a66ef6";
  const images = [
    { id: FIXTURE, provider: "incus", isCached: true, type: "vm", name: "alpine/3.24", names: ["alpine/3.24", "alpine/3.24/default"] },
    { id: "ffffffffffff1111111111111111111111111111111111111111111111111111", provider: "incus", isCached: true, type: "vm", name: "ubuntu/24.04", names: ["ubuntu/24.04"] },
    { id: "5af4063c69e3aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", provider: "incus", isCached: true, type: "vm", name: "appmageos-dev", names: ["appmageos-dev"] }
  ];
  const base = { images, baselineImageIds: ["5af4063c69e3aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], expectedAlias: "images:alpine/3.24" };
  // proven ownership: the instance's own base image, new, with the approved alias
  assert.deepEqual(ownedFixtureImage({ ...base, instanceConfig: { "volatile.base_image": FIXTURE } }), { owned: { id: FIXTURE, type: "incus-vm" }, reason: null });
  // a remotely pulled image has no local alias: its identity is the daemon's recorded update source alias for that fingerprint
  const aliasless = [{ id: FIXTURE, provider: "incus", isCached: true, type: "vm", name: "Virtual Machine Image", names: [] }];
  const remote = { images: aliasless, baselineImageIds: [], expectedAlias: "images:alpine/3.24", instanceConfig: { "volatile.base_image": FIXTURE } };
  assert.equal(ownedFixtureImage({ ...remote, imageMetadata: { fingerprint: FIXTURE, update_source: { alias: "alpine/3.24" } } }).owned?.id, FIXTURE);
  assert.equal(ownedFixtureImage({ ...remote, imageMetadata: { fingerprint: FIXTURE, update_source: { alias: "ubuntu/24.04" } } }).reason, "alias-not-the-approved-fixture");
  assert.equal(ownedFixtureImage({ ...remote, imageMetadata: { fingerprint: "e".repeat(64), update_source: { alias: "alpine/3.24" } } }).owned, null);
  assert.equal(ownedFixtureImage({ ...remote, imageMetadata: null }).owned, null);
  // another new image (a user or background pull) appears: it is not owned even though it is new
  assert.equal(ownedFixtureImage({ ...base, instanceConfig: { "volatile.base_image": "ffffffffffff1111111111111111111111111111111111111111111111111111" } }).reason, "alias-not-the-approved-fixture");
  // the fixture image was already cached before the run: nothing to delete
  assert.equal(ownedFixtureImage({ ...base, baselineImageIds: [FIXTURE], instanceConfig: { "volatile.base_image": FIXTURE } }).reason, "cached-before-the-run");
  // unprovable: missing or malformed fingerprint, unknown image, instance lookup failure
  for (const instanceConfig of [null, {}, { "volatile.base_image": "" }, { "volatile.base_image": "../etc" }, { "volatile.base_image": FIXTURE.toUpperCase() }]) assert.equal(ownedFixtureImage({ ...base, instanceConfig }).owned, null);
  assert.equal(ownedFixtureImage({ ...base, instanceConfig: { "volatile.base_image": "123456789abc".padEnd(64, "0") } }).reason, "not-listed");
  assert.equal(ownedFixtureImage({ ...base, images: [{ ...images[0], isCached: false }], instanceConfig: { "volatile.base_image": FIXTURE } }).reason, "not-cached");
  // exact identity: a shortened or prefix-only fingerprint is never accepted, even when it would select a listed image
  assert.equal(ownedFixtureImage({ ...base, instanceConfig: { "volatile.base_image": FIXTURE.slice(0, 12) } }).reason, "no-complete-instance-fingerprint");
  assert.equal(ownedFixtureImage({ ...base, instanceConfig: { "volatile.base_image": FIXTURE.slice(0, 63) } }).reason, "no-complete-instance-fingerprint");
  assert.equal(ownedFixtureImage({ ...base, instanceConfig: { "volatile.base_image": `${FIXTURE}0` } }).reason, "no-complete-instance-fingerprint");
  // a FOREIGN image that shares the first 12 characters and is listed first must never be selected
  const foreign = FIXTURE.slice(0, 12) + "f".repeat(52);
  const collision = [{ id: foreign, provider: "incus", isCached: true, type: "vm", name: "alpine/3.24", names: ["alpine/3.24"] }, images[0]];
  assert.equal(ownedFixtureImage({ ...base, images: collision, instanceConfig: { "volatile.base_image": FIXTURE } }).owned?.id, FIXTURE);
  assert.equal(ownedFixtureImage({ ...base, images: [collision[0]], instanceConfig: { "volatile.base_image": FIXTURE } }).reason, "not-listed");
  assert.equal(ownedFixtureImage({ ...base, images: [collision[0], images[0]], instanceConfig: { "volatile.base_image": foreign } }).owned?.id, foreign);   // exact equality still decides
  // duplicates of the exact identity are ambiguous and therefore not owned
  assert.equal(ownedFixtureImage({ ...base, images: [images[0], { ...images[0] }], instanceConfig: { "volatile.base_image": FIXTURE } }).reason, "duplicate-image-identity");
  // metadata for another fingerprint (even one sharing the prefix) proves nothing about this image
  const noAlias = [{ id: FIXTURE, provider: "incus", isCached: true, type: "vm", name: "Virtual Machine Image", names: [] }];
  assert.equal(ownedFixtureImage({ images: noAlias, baselineImageIds: [], expectedAlias: "images:alpine/3.24", instanceConfig: { "volatile.base_image": FIXTURE }, imageMetadata: { fingerprint: foreign, update_source: { alias: "alpine/3.24" } } }).owned, null);
  // the script no longer contains the broad "every new cached image" deletion
  const source = fs.readFileSync(fileURLToPath(new URL("../../../../../scripts/test/machines-live-contract.mjs", import.meta.url)), "utf8");
  assert.ok(!/!baseline\.images\.includes\(image\.id\)\) \{\s*await rpc\("MachinesImageRpc\.delete"/u.test(source));
  assert.ok(!/!imagesBefore\.has\(image\.id\)/u.test(source));
});

test("the live fixture input is taken from the shipped catalog preset, not a hand-typed image", async () => {
  const { presetVmSource } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  const { ComponentCatalog } = await import("../src/server/services/machines/managers/ComponentCatalog.js");
  const catalog = ComponentCatalog.list({ runtimeType: "incus-vm" });
  const source = presetVmSource(catalog, "alpine");
  assert.deepEqual(source, { type: "incus-remote", reference: "images:alpine/3.24", alias: "alpine/3.24" });
  // the exact preset-derived source is accepted by the real create command and forwarded unchanged
  const f = fixture(); await f.load();
  await run(f, "machines.component.create", { name: "preset-vm", runtimeType: "incus-vm", environmentId: "env-default", source, hardware: { cpu: { cores: 1 }, memory: { sizeString: "512MiB" }, disk: { sizeString: "5GiB" }, gpu: { type: "none" } }, security: { secureboot: false, tpm: false, nesting: false } });
  assert.deepEqual(f.calls.find(([method]) => method === "MachinesComponentRpc.create")[1].source, source);
  // an extra catalog-only key is rejected by the command schema, which is what the live fixture hit
  await assert.rejects(run(f, "machines.component.create", { name: "preset-vm-2", runtimeType: "incus-vm", environmentId: "env-default", source: { ...source, remote: "images" } }), code("INVALID_COMMAND_INPUT"));
  assert.throws(() => presetVmSource(catalog, "no-such-preset"), /no incus-vm source/u);
  assert.throws(() => presetVmSource([], "alpine"), /no incus-vm source/u);
  // the registered plan consumes the preset flag, never a literal VM image
  const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./qualification.json", import.meta.url)), "utf8"));
  const plan = JSON.stringify(manifest);
  assert.ok(plan.includes("--vm-preset"));
  assert.ok(!plan.includes("--vm-image"));
});


test("the shared storage is read and made larger, and a growth that didn't happen is no success", async () => {
  const f = fixture(); await f.load();
  assert.equal((await run(f, "machines.storage.read", {})).result.freeBytes, 15 * 1024 ** 3);
  assert.equal((await run(f, "machines.storage.grow", { sizeGb: 40 })).result.sizeBytes, 40 * 1024 ** 3);
  await assert.rejects(run(f, "machines.storage.grow", { sizeGb: "40GiB" }), code("INVALID_COMMAND_INPUT"));
  const lying = fixture({ behave: { growLies: true } }); await lying.load();
  await assert.rejects(run(lying, "machines.storage.grow", { sizeGb: 40 }), code("VERIFICATION_FAILED"));
});

test("Box inventory resolves its async query through the command contract", async () => {
  const f = fixture();
  const { result } = await run(f, "machines.box.inventory", {});
  assert.deepEqual(result, [{ id: "example", workloadId: "w", access: {}, apps: [] }]);
});

test("Box recovery discovery returns the provider choices", async () => {
  const { result } = await run(fixture(), "machines.box.recoveries", {});
  assert.deepEqual(result, [{ profile: "ubuntu", key: "restore/box" }]);
});

test("Windows version changes require one exact installation through the Box command", async () => {
  const f = fixture();
  const input = { name: uuid(), installationId: uuid(), windowsVersion: "win7" };
  const { result } = await run(f, "machines.box.configure", input);
  assert.ok(result.taskId);
  assert.deepEqual(f.calls.at(-1), ["MachinesComponentRpc.configureBox", input]);
  for (const invalid of [{ ...input, network: "off" }, { name: input.name, windowsVersion: "win11" },
    { name: input.name, installationId: input.installationId }]) {
    await assert.rejects(run(f, "machines.box.configure", invalid));
  }
  assert.equal(f.calls.filter(([method]) => method === "MachinesComponentRpc.configureBox").length, 1);
});

test("Box overview follows the active tab through out-of-order replies and returns to the workload on deletion", async () => {
  const f = fixture();
  const { app, db } = f;
  const workload = { id: uuid(), environmentId: "env-default", name: "Boxes" };
  const box = { id: uuid(), environmentId: workload.environmentId, workloadId: workload.id,
    name: "wine", box: { profile: "wine" }, runtimeType: "podman-container" };
  db.workloads.push({ ...workload, id: uuid(), name: "Other" }, workload);
  db.components.push(box);
  await f.load();
  const { MachinesEnvironmentView } = await import("../src/client/components/views/MachinesEnvironmentView.js");
  app.renderCurrentTabWorkspace = OsMachinesApp.prototype.renderCurrentTabWorkspace;
  app.header = null;
  app.switchView = (View, initialize) => {
    assert.equal(View, MachinesEnvironmentView);
    app.currentViewInstance = new View(app);
    initialize(app.currentViewInstance);
  };
  app.runCommand = (id, input) => run(f, id, input);
  await app.openBoxes(false, box.id);
  const tab = read(f, "machines.state").activeTab;
  assert.equal(tab.componentId, box.id);
  assert.equal(tab.workloadId, workload.id);
  assert.equal(tab.scope.id, workload.environmentId);
  assert.equal(read(f, "machines.state").terminal, null);
  assert.equal(app.currentViewInstance.component.id, box.id);
  await assert.rejects(run(f, "machines.component.open", { id: box.id, view: "terminal" }), code("CONTROL_NOT_ACTIONABLE"));
  const rpc = app.rpc;
  let resolve;
  const stale = new Promise(done => { resolve = done; });
  app.rpc = (method, params) => method === "MachinesComponentRpc.list" ? stale : rpc(method, params);
  const prior = app.machineReload(["components", "workloads"]);
  app.rpc = rpc;
  await app.machineReload(["components"]);
  resolve([]);
  await prior;
  assert.equal(app.currentViewInstance.component.id, box.id);
  app.rpc = async () => null;
  await app.machineReload(["components"]);
  assert.equal(app.loadState.status, "error");
  assert.equal(app.currentViewInstance.component.id, box.id);
  app.rpc = rpc;
  await app.machineReload(["components"]);
  await run(f, "machines.workload.open", { id: workload.id });
  assert.equal(app.currentViewInstance.selectedComponentId, null);
  await run(f, "machines.component.open", { id: box.id, view: "overview" });
  await run(f, "machines.tab.select", { tabId: tab.id });
  assert.equal(app.currentViewInstance.selectedComponentId, null);
  const other = app._tabs.find(t => t.id !== tab.id);
  await run(f, "machines.tab.select", { tabId: other.id });
  assert.equal(app.currentViewInstance.component.id, box.id);
  db.components = [];
  await app.machineReload(["components"]);
  assert.equal(app.currentTab.id, other.id);
  assert.equal(app.currentTab.componentId, null);
  assert.equal(app.currentViewInstance.selectedWorkloadId, workload.id);
  assert.equal(app.currentViewInstance.selectedComponentId, null);
});

test("closing a tab never ends a program in its terminal unasked: refused for an agent, asked for a person, silent when it runs on", async () => {
  const f = fixture(); await f.load();
  const { app, commands } = f, ended = [], asked = [];
  let ends = true, answer = "cancel";
  const rpc = app.rpc;
  app.rpc = async (method, params) => method === "TerminalRpc.runningPrograms"
    ? params.sessionIds.map(sessionId => ({ sessionId, title: "box", program: "incus", endsWithWindow: ends })) : rpc(method, params);
  app.askRunning = async question => { asked.push(question); return answer; };
  const open = id => {
    app._tabs = [{ id: "tab-1", scope: { type: "launchpad", id: null }, subView: "launchpad" }, { id, scope: { type: "launchpad", id: null }, componentId: "machine-1", subView: "terminal" }];
    app._cachedViews = new Map([["term:machine-1", { session: { id: "session-1" }, destroy: () => ended.push(id) }]]);
  };
  open("t2");
  await assert.rejects(run(f, "machines.tab.close", { tabId: "t2" }), code("PROGRAM_RUNNING"));
  await assert.rejects(app.closeTabUnattended("t2"), code("PROGRAM_RUNNING"));
  assert.equal(asked.length, 0, "an agent's call waits for nobody");
  assert.equal(await app.closeTab("t2"), false);
  assert.deepEqual([asked.length, ended, app._tabs.length], [1, [], 2]);
  assert.match(asked[0].message, /may still be running/u);
  // the window's own close asks the same
  assert.equal(await app.unsavedGuard.confirmClose(), false);
  assert.equal(asked.length, 2);
  answer = "close";
  assert.equal(await app.closeTab("t2"), true);
  assert.deepEqual([ended, app._tabs.length], [["t2"], 1]);
  open("t3");
  assert.equal((await run(f, "machines.tab.close", { tabId: "t3", endProgram: true })).verification.passed, true);
  // Terminal's default setting: the program runs on after the tab is gone
  ends = false; open("t4"); asked.length = 0;
  assert.equal(await app.closeTab("t4"), true);
  open("t5");
  assert.equal((await run(f, "machines.tab.close", { tabId: "t5" })).verification.passed, true);
  assert.equal(await app.unsavedGuard.confirmClose(), true);
  assert.deepEqual(asked, []);
  assert.equal(commands.describe().commands.find(item => item.id === "machines.tab.close").inputSchema.properties.endProgram.type, "boolean");
});
