// The panel's workspace switcher must always show the compositor's real current workspace. When the
// stock Wayfire expo was enabled it missed switches, showed the wrong desktop and sometimes did not switch.
// Every switch source reaches the shell the same way (the compositor's workspace_changed signal -> appmage-remote
// event -> AppMageCompositorService.refresh -> `compositor-state-changed`); these tests hold the applet to it.
import test from "node:test";
import assert from "node:assert/strict";
import { WorkspacesApplet } from "../src/client/components/applets/WorkspacesApplet.js";

class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attributes = {}; this.style = {}; this.className = ""; this.listeners = {}; }
  get classList() {
    const node = this;
    return { contains: name => node.className.split(/\s+/u).includes(name) };
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  replaceChildren(...nodes) { this.children = nodes; }
  append(...nodes) { this.children.push(...nodes); }
  closest(selector) { return selector === ".workspace-chip" && this.classList.contains("workspace-chip") ? this : null; }
}

globalThis.window ??= globalThis;
globalThis.document ??= {};
globalThis.document.createElement = tag => new FakeNode(tag);
globalThis.document.getElementById = () => ({});
globalThis.document.head ??= { append() {} };

class FakeSocket {
  constructor() { this.handlers = {}; }
  on(name, fn) { (this.handlers[name] ||= new Set()).add(fn); }
  off(name, fn) { this.handlers[name]?.delete(fn); }
  emit(name, data) { for (const fn of this.handlers[name] || []) fn(data); }
  count(name) { return this.handlers[name]?.size || 0; }
}

// The compositor: a 3x1 grid. Its own answer is the truth the applet is checked against.
function compositor() {
  const self = { current: 0, sequence: 0 };
  self.state = () => ({ sequence: self.sequence, targets: [0, 1, 2].map(x => ({ workspaceX: x, workspaceY: 0, output: "eDP-1", current: x === self.current })) });
  self.switchTo = x => { self.current = x; self.sequence += 1; };
  return self;
}

async function mount() {
  const wm = compositor();
  const socket = new FakeSocket();
  const calls = [];
  const applet = new WorkspacesApplet({ appClient: { socket, events: {} } });
  applet.rpc = async (method, input) => {
    calls.push({ method, input });
    if (method === "DesktopWindowRpc.getWorkspaceState") return wm.state();
    if (method === "DesktopWindowRpc.setWorkspace") { wm.switchTo(input.x); socket.emit("compositor-state-changed", { state: wm.state() }); return { ok: true }; }
    return {};
  };
  await applet.render();
  await new Promise(resolve => setImmediate(resolve));
  const shown = () => applet.element.children.findIndex(chip => chip.classList.contains("active"));
  return { wm, socket, calls, applet, shown };
}

test("each switch source the compositor reports moves the indicator to the compositor's workspace", async () => {
  const { wm, socket, shown } = await mount();
  assert.equal(shown(), wm.current);
  // Overview click, keyboard shortcut, vswitch, a window activated on another workspace, os-cfg / Assistant:
  // the compositor switches and reports it; the applet must end up where the compositor is.
  for (const x of [2, 1, 0, 2]) {
    wm.switchTo(x);
    socket.emit("compositor-state-changed", { state: wm.state() });
    assert.equal(shown(), wm.current);
  }
});

test("a state older than the one shown is ignored", async () => {
  const { wm, socket, shown } = await mount();
  wm.switchTo(1);
  const older = wm.state();
  wm.switchTo(2);
  socket.emit("compositor-state-changed", { state: wm.state() });
  socket.emit("compositor-state-changed", { state: older }); // a late answer
  assert.equal(shown(), 2);
});

test("after a server reconnect it reads the compositor again instead of keeping a missed state", async () => {
  const { wm, applet, shown } = await mount();
  wm.switchTo(2); // switched while the socket was down: no event reached the shell
  await applet.onReconnect();
  assert.equal(shown(), 2);
});

test("clicking another workspace switches the compositor; clicking the current one opens the overview", async () => {
  const { wm, calls, applet, shown } = await mount();
  const click = target => applet.element.listeners.click({ target, stopPropagation() {} });
  click(applet.element.children[2]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(c => c.method === "DesktopWindowRpc.setWorkspace").map(c => c.input), [{ x: 2, y: 0, output: "eDP-1" }]);
  assert.equal(wm.current, 2);
  assert.equal(shown(), 2);
  click(applet.element.children[2]);
  assert.equal(calls.at(-1).method, "DesktopWindowRpc.openTransientSurface");
  assert.equal(calls.at(-1).input.component, "workspaces");
});

test("destroying the applet stops it listening", async () => {
  const { socket, applet } = await mount();
  assert.equal(socket.count("compositor-state-changed"), 1);
  applet.destroy();
  assert.equal(socket.count("compositor-state-changed"), 0);
});

test("a second output's workspaces are not shown as extra chips (a workspace appeared)", async () => {
  const { socket, applet } = await mount();
  const grid = output => [0, 1].map(x => ({ workspaceX: x, workspaceY: 0, output, current: x === 0 }));
  socket.emit("compositor-state-changed", { state: { sequence: 99, activeOutput: "eDP-1", targets: [...grid("eDP-1"), ...grid("HDMI-A-1")] } });
  assert.equal(applet.element.children.length, 2, "two workspaces, not four");
  assert.equal(applet.element.children.filter(chip => chip.classList.contains("active")).length, 1, "one current");
});
