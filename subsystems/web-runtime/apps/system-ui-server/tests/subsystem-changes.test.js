// Settings › Subsystems: every change needs an administrator's approval, and does what was chosen to the part that was chosen.
import test from "node:test";
import assert from "node:assert/strict";
import SubsystemService from "../src/server/services/SubsystemService.js";
import SubsystemRpc from "../src/server/rpc/SubsystemRpc.js.transpiled.mjs";

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

function computer({ approved = true } = {}) {
  const asked = [], tasks = [], sent = [], state = { id: "example", installed: true, enabled: true, runtimeReady: true };
  const services = {
    OSElevationService: { verifyElevationToken: (token, need) => approved && token === "yes" && need.scopes.includes("settings.system") },
    DesktopAppRegistryService: { refresh: async () => {} },
    TaskRunnerService: {
      createTask: (type) => { const task = { id: "t1", type }; tasks.push(task); return task; },
      updateTask: (task, change) => Object.assign(task, change), broadcastTasks() {}, completeTask: (task) => { task.status = "completed"; }, failTask: (task) => { task.status = "failed"; },
    },
  };
  const appServer = { getService: async (name) => services[name], getContextManager: () => null, io: { emit: (topic, data) => sent.push([topic, data.id, data.enabled]) } };
  class Service extends SubsystemService {
    async run(args) {
      if (args[0] === "list") return [{ ...state }];
      if (args[0] === "status") return { ...state };
      asked.push(args);
      if (args[0] === "disable") state.enabled = false;
      return { ok: true };
    }
    async discoverAvailableSubsystems() { return []; }
  }
  services.SubsystemService = new Service(appServer);
  return { rpc: new SubsystemRpc({}, appServer), asked, tasks, sent, state };
}

const CHANGES = [["install", { id: "example" }], ["update", { id: "example" }], ["setEnabled", { id: "example", enabled: false }], ["uninstall", { id: "example" }], ["resetUserData", { id: "example" }], ["controlContainer", { id: "example", action: "stop" }]];

test("without an administrator's approval no part of the system is changed", async () => {
  for (const [method, input] of CHANGES) {
    for (const [approved, context] of [[true, undefined], [true, { elevationToken: "other" }], [false, { elevationToken: "yes" }]]) {
      const { rpc, asked, tasks } = computer({ approved });
      await assert.rejects(rpc[method](input, context), /Administrator elevation is required/, method);
      assert.deepEqual([asked, tasks], [[], []], method);
    }
  }
});

test("turning a part off reaches root for that part, and the open pages hear of it", async () => {
  const { rpc, asked, sent } = computer();
  assert.deepEqual(await rpc.setEnabled({ id: "example", enabled: false }, { elevationToken: "yes" }), { ok: true });
  assert.deepEqual([asked, sent], [[["disable", "example"]], [["subsystem-state-changed", "example", false]]]);
  assert.equal((await rpc.list())[0].enabled, false);
});

test("an update runs for that part, as a task that names it", async () => {
  const { rpc, asked, tasks } = computer();
  await rpc.update({ id: "example" }, { elevationToken: "yes" });
  await settled();
  assert.deepEqual([asked, tasks.map(({ type, appId }) => [type, appId])], [[["update", "example"]], [["subsystem-update", "subsystem:example"]]]);
});

test("a part nobody offers is refused, and Boxes are changed in Machines only", async () => {
  const { rpc, asked } = computer();
  await assert.rejects(rpc.update({ id: "made-up" }, { elevationToken: "yes" }), /Unsupported subsystem/);
  await assert.rejects(rpc.setEnabled({ id: "android", enabled: false }, { elevationToken: "yes" }), /Machines/);
  assert.deepEqual(asked, []);
});
