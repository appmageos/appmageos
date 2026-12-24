// The account removes this computer (de-enroll-machine): sessions closed, enrolment gone, no reconnect, also after a
// restart. What is not done is named, and the same command again finishes it (agent-connection-protocol.md).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AgentConnectionService from "../src/server/services/AgentConnectionService.js";
import OSSupernet from "../src/server/services/OSSupernet.js";
import { createAgentAppServer } from "../src/server/helpers/machine-agent-control.js";
import { giveUpEnrollment } from "../src/server/helpers/machine-enrollment.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const exists = (file) => fs.access(file).then(() => true, () => false);

/** A machine agent in a temporary folder, enrolled, with a connection that is open. */
async function agent(t, { rootFails = 0, sessions = [] } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "removed-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = { config: path.join(dir, "agent-config.json"), token: path.join(dir, "agent-token"), marker: path.join(dir, "enrolled") };
  await fs.writeFile(files.config, JSON.stringify({ machineId: "m1", subscriptionId: "s1", agentManagerUrl: "https://agent.test" }));
  await fs.writeFile(files.token, "TOKEN\n");
  await fs.writeFile(files.marker, "enrolled\n");
  await fs.writeFile(path.join(dir, "letter.odt"), "mine");
  const asked = [], open = new Map(sessions.map((s) => [s.sessionId, s])), services = new Map();
  services.set("RemoteSessionService", {
    async listActive() { return [...open.keys()].map((sessionId) => ({ sessionId })); },
    async about() { return null; },
    async remember() {},
    async closeSession(id) { if (open.get(id).fails-- > 0) throw new Error("busy"); open.delete(id); },
  });
  services.set("OSSupernet", { detach: async () => {
    const problems = await giveUpEnrollment({ keepOnFailure: true, files: Object.values(files),
      clearRoot: async () => { asked.push("machine-removed"); if (rootFails-- > 0) throw new Error("not done: enrolment"); } });
    return { ok: !problems.length, problems };
  } });
  const make = () => {
    const connection = new AgentConnectionService(createAgentAppServer(services, quiet), { allowSystemUser: true, configPath: files.config,
      tokenPath: files.token, statusPath: path.join(dir, "connected"), allowedCommands: ["de-enroll-machine"] });
    connection.log = quiet;
    connection.attempts = 0;
    connection._connect = () => { connection.attempts += 1; };
    return connection;
  };
  const connection = make(), sent = [];
  await connection.initialize();
  connection.disconnect({ reconnect: false });
  const ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)), close() { this.readyState = 3; }, removeAllListeners() {} };
  Object.assign(connection, { ws, _connected: true });
  const command = async () => {
    const before = sent.length;
    await connection._handleFrame({ type: "cmd", commandId: "c1", cmd: "de-enroll-machine", payload: {} });
    return sent.slice(before).find((frame) => frame.type === "cmd-result");
  };
  return { dir, files, asked, open, make, connection, ws, command };
}

test("removed by the account: sessions closed, enrolment gone, and it doesn't connect again, also after a restart", async (t) => {
  const a = await agent(t, { sessions: [{ sessionId: "r1", fails: 0 }] });
  const answer = await a.command();
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.payload.ok, true);
  assert.deepEqual([a.open.size, a.asked.length], [0, 1]);
  for (const file of Object.values(a.files)) assert.equal(await exists(file), false, file);
  assert.equal(await fs.readFile(path.join(a.dir, "letter.odt"), "utf8"), "mine", "nothing else is touched");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(a.ws.readyState, 3, "the connection ended after the answer");
  assert.equal(a.connection.wakeOnline("another network"), false);
  assert.equal((await a.connection.retryNow()).result, "not-joined");
  assert.equal(a.connection.attempts, 0);
  const restarted = a.make();
  t.after(() => restarted.destroy());
  await restarted.initialize();
  assert.deepEqual([restarted.attempts, restarted.agentToken], [0, null]);
});

test("a step that fails is named, the computer stays reachable, and the same command again finishes", async (t) => {
  const a = await agent(t, { rootFails: 1, sessions: [{ sessionId: "r1", fails: 1 }] });
  const first = await a.command();
  assert.equal(first.ok, false);
  assert.equal(first.code, "REMOVAL_INCOMPLETE");
  assert.match(first.error, /remote session r1 is still open: busy; the machine agent could not be cleared: not done: enrolment/);
  assert.deepEqual([await exists(a.files.config), await exists(a.files.token)], [true, true], "a restart can still be reached");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(a.ws.readyState, 1);
  const second = await a.command();
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual([a.open.size, await exists(a.files.config), await exists(a.files.token)], [0, false, false]);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(a.ws.readyState, 3);
});

test("a session still being opened doesn't outlive the removal, whatever the portal acknowledges meanwhile", async (t) => {
  for (const finishes of ["during", "after"]) {
    const a = await agent(t), gates = {};
    const gate = (name) => new Promise((resolve) => { gates[name] = resolve; });
    const remote = a.connection.appServer.getService("RemoteSessionService"), supernet = a.connection.appServer.getService("OSSupernet");
    const opened = gate("opened"), root = gate("root"), { detach } = supernet;
    remote.requestSession = async ({ sessionId }) => { await opened; a.open.set(sessionId, { fails: 0 }); return { sessionId }; };
    supernet.detach = async () => { await root; return detach(); };
    const ack = () => a.connection._handleFrame({ type: "heartbeat-ack", machineId: "m1" });
    const opening = a.connection._createRemoteSession({ sessionId: "r9" }).then(() => "stayed open", (error) => error.code);
    const removal = a.command();
    await ack();
    if (finishes === "during") { gates.opened(); assert.equal(await opening, "MACHINE_REFUSED", finishes); }
    gates.root();
    assert.equal((await removal).ok, true);
    if (finishes === "after") { await ack(); gates.opened(); assert.equal(await opening, "MACHINE_REFUSED", finishes); }
    assert.equal(a.open.size, 0, finishes);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
});

/** A person's own copy of the enrolment, and Root1's record of the machine id given up. */
async function session(t, { own = "m1", removed = null } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "removed-session-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const paths = Object.fromEntries(["agentConfig", "agentToken", "machineAccount", "portalLeavePending", "portalReleasePending", "machineEnrollment", "machineRemoved"].map((name) => [name, path.join(dir, name)]));
  await fs.writeFile(paths.agentConfig, JSON.stringify({ machineId: own, subscriptionId: "s1", agentManagerUrl: "https://agent.test" }));
  await fs.writeFile(paths.agentToken, "TOKEN");
  if (removed) await fs.writeFile(paths.machineRemoved, JSON.stringify({ machineId: removed }));
  const supernet = new OSSupernet({ log: quiet, io: { emit() {} }, getService: async () => null }, {});
  Object.assign(supernet, { paths, mesh: { state: async () => ({}) }, getPortalUrl: async () => "https://portal.test" });
  t.after(() => supernet.destroy());
  return { dir, paths, supernet };
}

test("a session's own copy goes too: at the next login, and at once in a session that is open", async (t) => {
  const later = await session(t, { removed: "m1" });
  await later.supernet.initialize();
  assert.deepEqual([later.supernet.enrolled, await exists(later.paths.agentConfig), await exists(later.paths.agentToken)], [false, false, false]);

  const open = await session(t);
  await open.supernet.initialize();
  assert.equal(open.supernet.enrolled, true);
  await fs.writeFile(open.paths.machineRemoved, JSON.stringify({ machineId: "m1" }));
  open.supernet._agentLinked = true; // and now the agent's connection is gone
  await open.supernet._checkAgentLink();
  assert.deepEqual([open.supernet.enrolled, open.supernet.machineId, await exists(open.paths.agentToken)], [false, null, false]);
});

test("a session never connects with an enrolment that was given up; another enrolment stays", async (t) => {
  for (const [removed, attempts] of [["m1", 0], ["m-before", 1]]) {
    const { dir, paths } = await session(t, { removed });
    const connection = new AgentConnectionService({ getService: async () => null }, { configPath: paths.agentConfig, tokenPath: paths.agentToken,
      removedPath: paths.machineRemoved, machineDelegationMarker: path.join(dir, "no-marker"), firstStateWaitMs: 1 });
    connection.log = quiet;
    let tried = 0;
    connection._connect = () => { tried += 1; };
    await connection.initialize();
    await new Promise((resolve) => setTimeout(resolve, 100));
    connection.disconnect({ reconnect: false });
    assert.deepEqual([tried, await exists(paths.agentToken)], [attempts, attempts === 1], removed);
  }
});
