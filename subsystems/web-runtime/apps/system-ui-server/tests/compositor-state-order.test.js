// The panel's workspace switcher shows what the last compositor state broadcast says. Each state read
// is its own Wayfire IPC connection, answered in either order; overlapping reads let an older state land last,
// and the switcher then showed the workspace before the last switch.
import test from "node:test";
import assert from "node:assert/strict";
import AppMageCompositorService from "../src/server/services/AppMageCompositorService.js";

function harness() {
  const compositor = { current: 0 };
  const pending = [];
  const emitted = [];
  const service = Object.create(AppMageCompositorService.prototype);
  Object.assign(service, {
    state: null, destroyed: true, log: { info() {}, warn() {}, debug() {} },
    appServer: { io: { emit: (name, data) => { if (name === "workspace-changed") emitted.push(data.current.workspaceX); } } }
  });
  // A read is answered with the compositor's state when it is handled; the test decides when each answer arrives.
  service.call = async method => {
    assert.equal(method, "appmage/get-state");
    const state = { targets: [0, 1].map(x => ({ workspaceX: x, workspaceY: 0, current: x === compositor.current })) };
    return new Promise(resolve => pending.push(() => resolve(state)));
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { compositor, pending, emitted, service, settle };
}

test("a state read that answers late never replaces a newer one", async () => {
  const { compositor, pending, emitted, service, settle } = harness();
  service.handleEvent({ event: "appmage/workspace-changed#" }); // read 1 starts: workspace 1 is current
  await settle();
  compositor.current = 1; // the person switches again before read 1 is answered
  service.handleEvent({ event: "appmage/workspace-changed#" });
  await settle();
  // The compositor answers the second connection first, then the first.
  while (pending.length) {
    pending.pop()();
    await settle();
  }
  await settle();
  assert.equal(service.state.targets.find(t => t.current).workspaceX, 1, "the state kept is the compositor's current one");
  assert.equal(emitted.at(-1), 1, "the last broadcast names the current workspace");
});

test("events during a read cause exactly one more read, after it", async () => {
  const { compositor, pending, service, settle } = harness();
  service.handleEvent({ event: "a" });
  await settle();
  compositor.current = 1;
  service.handleEvent({ event: "b" });
  service.handleEvent({ event: "c" });
  await settle();
  assert.equal(pending.length, 1, "only one read in flight");
  pending.shift()();
  await settle(); await settle();
  assert.equal(pending.length, 1, "one follow-up read for the events that came during the first");
  pending.shift()();
  await settle(); await settle();
  assert.equal(pending.length, 0);
  assert.equal(service.state.targets.find(t => t.current).workspaceX, 1);
});

test("setWorkspace resolves with the state read after the switch", async () => {
  const { compositor, pending, service, settle } = harness();
  const callState = service.call;
  service.call = async (method, data) => {
    if (method === "appmage/set-workspace") { compositor.current = data.x; return { ok: true }; }
    return callState(method, data);
  };
  service.handleEvent({ event: "a" }); // a read is in flight from before the switch
  await settle();
  const switched = service.setWorkspace(1, 0);
  await settle();
  while (pending.length) { pending.shift()(); await settle(); await settle(); }
  await switched;
  assert.equal(service.state.targets.find(t => t.current).workspaceX, 1);
});

test("getWorkspaceState reads the compositor afresh instead of answering from a state that outlived closed windows", async () => {
  const { default: DesktopWindowRpc } = await import("../src/server/rpc/DesktopWindowRpc.js");
  const stale = { targets: [{ current: true, windows: [{ id: 7, title: "closed long ago" }] }] };
  const fresh = { targets: [{ current: true, windows: [] }] };
  const compositor = { getState: () => stale, refresh: async () => fresh };
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = { getService: async () => compositor };
  assert.deepEqual(await rpc.getWorkspaceState(), fresh);
  compositor.refresh = async () => { throw new Error("compositor busy"); };
  assert.deepEqual(await rpc.getWorkspaceState(), stale, "only when the read fails, the last state");
});

test("a window event refreshes the state and tells the shell", async () => {
  const { pending, service, settle } = harness();
  const sent = [];
  service.appServer.io.emit = (name, data) => sent.push(name);
  service.handleEvent({ event: "appmage/windows-changed#" });
  await settle();
  pending.shift()();
  await settle();
  assert.ok(sent.includes("compositor-state-changed"));
});

test("a mirror cleared while it was still being set is removed, not left on screen", async () => {
  const service = Object.create(AppMageCompositorService.prototype);
  const requests = [];
  let answer;
  service.mirrors = new Map();
  service._session = { connected: true, request: (method, data) => { requests.push({ method, data }); return method === "appmage/mirror-set" ? new Promise(resolve => { answer = resolve; }) : Promise.resolve({ result: "ok" }); } };
  service.session = () => service._session;
  const ticket = service.mirrorTicket();
  const setting = service.setMirror({ id: "overview:win:5:", view: 5, rect: { x: 0, y: 0, width: 10, height: 10 }, ticket });
  await service.clearMirrors("overview:");
  answer({ result: "ok", id: "overview:win:5:" });
  const result = await setting;
  assert.ok(result.error, "the late set reports it was cleared");
  assert.ok(requests.some(r => r.method === "appmage/mirror-remove" && r.data.id === "overview:win:5:"), "and is removed");
  assert.equal(service.mirrors.size, 0);
});

test("the overview's switch is instant (no slide) and answers the state; other callers keep the animation", async () => {
  const calls = [];
  const service = Object.create(AppMageCompositorService.prototype);
  service.state = { targets: [] };
  service.call = async (method, data) => { calls.push({ method, data }); return { workspaceX: data?.x ?? 0 }; };
  service.refresh = async () => { service.state = { sequence: 3, targets: [{ current: true }] }; return service.state; };
  const { default: DesktopWindowRpc } = await import("../src/server/rpc/DesktopWindowRpc.js");
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = { getService: async () => service };
  const answer = await rpc.setWorkspace({ x: 1, y: 0, instant: true });
  assert.deepEqual(calls[0], { method: "appmage/set-workspace", data: { x: 1, y: 0, instant: true } });
  assert.equal(answer.state.sequence, 3, "the state after the switch comes back with it");
  await rpc.setWorkspace({ x: 0, y: 0 });
  assert.deepEqual(calls[1].data, { x: 0, y: 0 }, "no instant: vswitch animates as before");
});

test("the current workspace is the active output's, not the first output listed (a second monitor)", () => {
  const service = Object.create(AppMageCompositorService.prototype);
  service.state = { activeOutput: "HDMI-A-1", targets: [
    { output: "eDP-1", workspaceX: 0, current: true }, { output: "HDMI-A-1", workspaceX: 1, current: true }
  ] };
  assert.equal(service.currentTarget().output, "HDMI-A-1");
  assert.equal(service.currentTarget("eDP-1").output, "eDP-1");
});

test("\"go to workspace 2\" counts the active output's workspaces only", async () => {
  const { default: DesktopWindowRpc, activeOutputTargets } = await import("../src/server/rpc/DesktopWindowRpc.js");
  const grid = output => [0, 1].map(x => ({ output, workspaceX: x, workspaceY: 0, current: x === 0 }));
  const state = { activeOutput: "eDP-1", targets: [...grid("eDP-1"), ...grid("HDMI-A-1")] };
  assert.equal(activeOutputTargets(state).length, 2);
  const switched = [];
  const compositor = { refresh: async () => state, getState: () => state, setWorkspace: async (...args) => { switched.push(args); } };
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = { getService: async () => compositor };
  rpc.log = { error() {} };
  const result = await rpc.switchWorkspace({ index: 2 });
  assert.deepEqual(switched[0], [1, 0, "eDP-1"]);
  assert.equal(result.of, 2, "two workspaces, not four");
});
