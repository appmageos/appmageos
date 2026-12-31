// What SystemRpc lets an agent see and end: the person's own processes, by number and start time, never the desktop's own parts.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import SystemRpc, { neededByDesktop } from "../src/server/rpc/SystemRpc.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { asCaller } from "../src/server/helpers/whose-words.js";

const all = { timestamp: 1, processes: [{ pid: 5, own: true, name: "mine", cmd: "mine --token=x" }, { pid: 6, own: false, name: "theirs", cmd: "theirs --token=y" }], applications: [{ id: "a", cmd: "mine --token=x" }] };
function rpc() {
  const asked = [], rooted = [];
  const services = {
    SystemMetricsService: { sampleNow: async () => all, getSnapshot: () => all, subscribe: () => all, ownSnapshot: async sample => ({ ...sample, processes: sample.processes.filter(item => item.own) }) },
    OSElevationService: { verifyElevationToken: (token, need) => { asked.push(need); return token === "approved" && need.shownInWindow === true ? {} : null; } },
    SubsystemService: { run: async args => { rooted.push(args); return { success: true }; } }
  };
  const self = Object.create(SystemRpc.prototype);
  Object.assign(self, { appServer: { getService: async name => services[name] }, log: { info() {}, warn() {} } });
  return { self, asked, rooted };
}
const agents = [run => runAsAgent(run), run => asCaller("person", run, { agentTask: "assistant:t1" })];

test("everybody's processes only with the approval, and never a command line for an agent", async () => {
  const { self } = rpc();
  assert.deepEqual((await self.listProcesses()).map(item => item.name), ["mine"]);
  assert.deepEqual((await self.getSystemMetricsSnapshot({}, {})).processes.map(item => item.name), ["mine"]);
  assert.deepEqual((await self.getSystemMetricsSnapshot({}, { elevationToken: "approved" })).processes.map(item => item.name), ["mine", "theirs"]);
  await assert.rejects(self.subscribeSystemMetrics({ consumerId: "x", allProcesses: true }, {}));
  for (const as of agents) {
    const list = await as(() => self.listProcesses());
    assert.deepEqual(list, [{ pid: 5, own: true, name: "mine" }]);
    const sample = await as(() => self.getSystemMetricsSnapshot({}, {}));
    assert.equal(JSON.stringify(sample).includes("--token"), false);
  }
});

test("an agent ends only the person's own process, by number and start time", async () => {
  const { self, rooted } = rpc();
  const child = spawn("sleep", ["30"]);
  try {
    for (const as of agents) {
      assert.equal((await as(() => self.killProcess({ pid: child.pid }, {}))).code, "KEY_REQUIRED");
      assert.equal((await as(() => self.killProcess({ pid: process.pid, expectedKey: "1:1" }, {}))).code, "NEEDED_BY_COMPUTER");
      // In a container the first process can belong to the person who runs the tests.
      if (statSync("/proc/1").uid !== process.getuid()) assert.equal((await as(() => self.killProcess({ pid: 1, expectedKey: "2:0" }, { elevationToken: "approved" }))).code, "NOT_OWN_PROCESS");
    }
    assert.deepEqual(rooted, []);
    assert.equal(child.exitCode, null);
    assert.deepEqual(await self.killProcess({ pid: child.pid }, {}), { success: true });     // the person
  } finally { child.kill("SIGKILL"); }
});

test("the desktop's processes are protected by the rule for its services", () => {
  const session = "0::/user.slice/user-1000.slice/user@1000.service/";
  for (const unit of ["session.slice/wayland-wm@wayfire.service", "app.slice/appmage-desktop-shell.service", "init.scope", "session.slice/dbus-broker.service"]) assert.equal(neededByDesktop(session + unit, 7), true, unit);
  for (const unit of ["app.slice/app-org.appmage.Files-12.scope", "app.slice/syncer.service"]) assert.equal(neededByDesktop(session + unit, 7), false, unit);
  assert.equal(neededByDesktop("0::/system.slice/user-session-server@1000.service", 7), true);
  assert.equal(neededByDesktop("", process.pid), true);
});
