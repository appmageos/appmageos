import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import BrowserControllerService from "../src/server/services/BrowserControllerService.js";

function fixture() {
  const io = new EventEmitter(), local = new EventEmitter();
  const service = new BrowserControllerService({ io, getEventManager: () => ({ local }) });
  service.verifyWindow = async id => ({ owner: id });
  service.windowAlive = async () => true;
  const socket = id => { const value = new EventEmitter(); value.id = id; value.data = { userId: "unix:1000", appId: "user-session-server" }; io.emit("connection", value); return value; };
  return { service, io, local, socket };
}

test("Browser private controller refuses policy-disabled work and ambiguous/missing tab identities", async () => {
  const { service, socket, io } = fixture();
  try {
    assert.throws(() => service.listTabs(), /disabled/);
    const a = socket("a"), b = socket("b");
    service._automationEnabled = true;
    a.emit("browser-controller:register", { windowInstanceId: "first", tabs: [{ id: "same" }] });
    b.emit("browser-controller:register", { windowInstanceId: "second", tabs: [{ id: "same" }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.throws(() => service.findTab("same"), { code: "AMBIGUOUS_TARGET" });
    assert.throws(() => service.findTab("missing"), { code: "TARGET_NOT_FOUND" });
  } finally { await service.destroy(); }
  assert.equal(io.listenerCount("connection"), 0);
});

test("Only the resolved Browser socket can complete its pending request", async () => {
  const { service, socket } = fixture();
  service._automationEnabled = true;
  const a = socket("a"), b = socket("b");
  let request;
  a.on("browser-controller:command", value => { request = value; });
  a.emit("browser-controller:register", { windowInstanceId: "first", tabs: [{ id: "owned" }] });
  try {
    await new Promise(resolve => setImmediate(resolve));
    let settled = false;
    const pending = service.command("owned", "navigate", { url: "https://owned.example" }).then(value => { settled = true; return value; });
    await new Promise(resolve => setImmediate(resolve));
    b.emit("browser-controller:result", { requestId: request.requestId, ok: true, result: "forged" });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    a.emit("browser-controller:result", { requestId: request.requestId, ok: true, result: "owned" });
    assert.equal((await pending).result, "owned"); assert.equal(service.pending.size, 0);
  } finally { await service.destroy(); }
});

test("Disconnect and destroy reject pending work and release all owned listeners", async () => {
  const { service, socket, io, local } = fixture();
  await service.initialize(); service._automationEnabled = true;
  const a = socket("a");
  a.emit("browser-controller:register", { windowInstanceId: "first", tabs: [{ id: "owned" }] });
    await new Promise(resolve => setImmediate(resolve));
  const first = service.command("owned", "navigate", {});
  const firstRejection = assert.rejects(first, /disconnected/);
  a.emit("disconnect"); await firstRejection;
  assert.equal(service.pending.size, 0); assert.equal(a.eventNames().length, 0);
  const b = socket("b"); b.emit("browser-controller:register", { windowInstanceId: "second", tabs: [{ id: "other" }] });
    await new Promise(resolve => setImmediate(resolve));
  const second = assert.rejects(service.command("other", "navigate", {}), /closed/);
  await service.destroy(); await second;
  assert.equal(service.clients.size, 0); assert.equal(service.pending.size, 0);
  assert.equal(b.eventNames().length, 0); assert.equal(io.listenerCount("connection"), 0); assert.equal(local.listenerCount("memory-pressure"), 0);
});

test("a password action follows the focused native Browser, not the tab id supplied by the model", async () => {
  const { service, socket } = fixture();
  service._automationEnabled = true;
  const native = [{ nativeAppId: "org.appmage.Browser", windowInstanceId: "front", active: true, minimized: false }];
  service.appServer.getService = async name => {
    assert.equal(name, "DesktopWindowService");
    return { listCompositorWindows: async () => native };
  };
  const front = socket("front");
  const tab = { id: "one", secure: true, url: "https://example.test/login" };
  const target = { windowInstanceId: "front", profileId: "qa", origin: "https://example.test" };
  const register = (props = {}) => front.emit("browser-controller:register",
    { windowInstanceId: "front", profileId: "qa", activeTabId: "one", tabs: [tab], ...props });
  register();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.listTabs()[0].profileId, "qa");
    assert.equal((await service.focusedWebsiteTab()).id, "one");
    let calls = 0;
    front.on("browser-controller:command", req => {
      calls++;
      front.emit("browser-controller:result", { requestId: req.requestId, ok: true, result: true });
    });
    const run = () => service.command("one", "evaluate_js", { websiteTarget: target, script: "true" });
    assert.equal((await run()).result, true);
    native[0].active = false;
    await assert.rejects(run);
    native[0].active = true;
    for (const update of [{ profileId: "other" }, { incognito: true }, { activeTabId: "two" },
      ...[{ secure: false }, { sourceUrl: tab.url }, { discarded: true }, { isLoading: true },
        { url: "https://example.test:444/login" }].map(change => ({ tabs: [{ ...tab, ...change }] }))]) {
      register(update);
      await assert.rejects(run);
    }
    assert.equal(calls, 1);
  } finally { await service.destroy(); }
});

test("raw Browser evaluation is unavailable to agents and outside development images", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/server/rpc/OsBrowserRpc.js", import.meta.url), "utf8");
  const method = source.split("@rpcMethod(").find(part => part.includes("async evaluateJs("));
  assert.match(method, /agent: false/);
  assert.match(method, /context\?\.actor/);
  assert.match(method, /service\.assertEnabled\(\)/);
  const { service } = fixture();
  service._automationEnabled = false;
  await assert.rejects(service.command("t", "evaluate_js", {}), /disabled/);
  await service.destroy();
});

test("when Assistant is in front only an unambiguous recently focused normal Browser is eligible", async () => {
  const { service, socket } = fixture();
  service._automationEnabled = true;
  const native = ["a", "b", "private"].map(windowInstanceId => ({ nativeAppId: "org.appmage.Browser", windowInstanceId }));
  const times = { a: 10, b: 11, private: 12 };
  service.appServer.getService = async () => ({ listCompositorWindows: async () => native, browserFocusTime: w => times[w.windowInstanceId] });
  try {
    for (const { windowInstanceId: id } of native) socket(id).emit("browser-controller:register",
      { windowInstanceId: id, profileId: "qa", activeTabId: id, incognito: id === "private",
        tabs: [{ id, lastActivatedAt: id === "a" ? Number.MAX_VALUE : 0 }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await service.focusedWebsiteTab())?.id, "b");
    times.b = 10;
    assert.equal(await service.focusedWebsiteTab(), null);
    native[0].active = true;
    assert.equal((await service.focusedWebsiteTab())?.id, "a");
    native[1].active = true;
    assert.equal(await service.focusedWebsiteTab(), null);
  } finally { await service.destroy(); }
});

test("raw evaluation checks the image independently of enabled automation", async () => {
  const { default: OsBrowserRpc } = await import("../src/server/rpc/OsBrowserRpc.js");
  const { service } = fixture();
  service._automationEnabled = true;
  let dispatched = false;
  service.command = async () => { dispatched = true; return {}; };
  const rpc = { appServer: { getService: async () => service } };
  try {
    service.isDevelopmentImage = async () => false;
    await assert.rejects(OsBrowserRpc.prototype.evaluateJs.call(rpc, {}), /development image/i);
    assert.equal(dispatched, false);
    service.isDevelopmentImage = async () => true;
    await OsBrowserRpc.prototype.evaluateJs.call(rpc, {});
    assert.equal(dispatched, true);
  } finally { await service.destroy(); }
});

test("untrusted registrations and unsolicited updates cannot claim a Browser window", async () => {
  const { service, socket } = fixture();
  const snapshot = { windowInstanceId: "w", tabs: [{ id: "t" }] };
  const rogue = socket("rogue");
  rogue.data = { appId: "other.app", userId: "unix:1000", trust: "store" };
  rogue.emit("browser-controller:register", snapshot);
  const unbound = socket("unbound");
  unbound.emit("browser-controller:update", snapshot);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(service.clients.size, 0);
  await service.destroy();
});

test("native Browser capability is scoped to the host executable, service and window", async () => {
  const { nativeBrowserWindow } = await import("../src/server/BrowserWindowIdentity.js");
  const { createHash, randomUUID } = await import("node:crypto");
  const proof = randomUUID();
  const marker = "browser-" + createHash("sha256").update("window:" + proof).digest("hex");
  for (const [name, unit] of [["org.appmage.Browser", "appmage-browser.service"], ["com.appmage.shell.desktop", "appmage-desktop-shell.service"]]) {
    const query = async (owner, path, iface, method, type, arg) => {
      if (method === "GetNameOwner") return arg === name ? ":1.42" : null;
      if (method === "GetConnectionUnixProcessID") return arg === ":1.42" ? 777 : null;
      return owner === ":1.42" && path === "/" + name.replaceAll(".", "/") && iface === "org.gtk.Actions" && method === "List" ? [marker] : [];
    };
    const verify = (id, token, exe = "/usr/bin/shell", group = unit) =>
      nativeBrowserWindow(id, token, query, async () => exe, async () => "0::/app.slice/" + group + "\n");
    assert.equal((await verify("window", proof)).marker, marker);
    assert.equal(await verify("other", proof), null);
    assert.equal(await verify("window", randomUUID()), null);
    assert.equal(await verify("window", proof, "/tmp/shell"), null);
    assert.equal(await verify("window", proof, "/usr/bin/shell", "other.service"), null);
  }
});

test("disconnect, duplicate registration and native window loss cannot redirect a fill", async () => {
  const { service, socket } = fixture();
  const snapshot = { windowInstanceId: "w", activeTabId: "t", tabs: [{ id: "t" }] };
  const first = socket("first"), second = socket("second");
  service._automationEnabled = true;
  try {
    first.emit("browser-controller:register", snapshot);
    second.emit("browser-controller:register", snapshot);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.clients.size, 1);
    assert.equal(await service.ownsWindow(first, "w"), true);
    assert.equal(await service.ownsWindow(second, "w"), false);
    first.emit("browser-controller:update", { ...snapshot, windowInstanceId: "other" });
    assert.equal(service.findTab("t").windowInstanceId, "w");
    service.focusedWebsiteTab = async () => ({ id: "t", profileId: "qa", windowInstanceId: "w", url: "https://example.test", secure: true });
    service.windowAlive = async () => false;
    await assert.rejects(service.command("t", "evaluate_js", { websiteTarget: { windowInstanceId: "w", profileId: "qa", origin: "https://example.test" } }), /ownership/);
    first.emit("disconnect");
    second.emit("browser-controller:register", snapshot);
    second.emit("disconnect");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.clients.size, 0);
  } finally { await service.destroy(); }
});

for (const development of [false, true]) test("controller and raw scripting gates on " + (development ? "development" : "production"), async () => {
  const { service, socket } = fixture();
  service.isDevelopmentImage = async () => development;
  await service.initialize();
  try {
    const host = socket("native");
    const tab = { id: "t", secure: true, url: "https://example.test/" };
    host.emit("browser-controller:register", { windowInstanceId: "w", activeTabId: "t", profileId: "qa", tabs: [tab] });
    host.on("browser-controller:command", req => host.emit("browser-controller:result", { requestId: req.requestId, ok: true, result: req.action }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.listTabs()[0].id, "t");
    assert.equal((await service.command("t", "navigate", { url: tab.url })).result, "navigate");
    service.appServer.getService = async () => ({ listCompositorWindows: async () => [
      { nativeAppId: "org.appmage.Browser", windowInstanceId: "w", active: true }
    ] });
    const websiteTarget = { windowInstanceId: "w", profileId: "qa", origin: "https://example.test" };
    assert.equal((await service.command("t", "evaluate_js", { script: "location.href", websiteTarget })).ok, true);
    const raw = () => service.command("t", "evaluate_js", { script: "true" });
    if (development) assert.equal((await raw()).ok, true);
    else await assert.rejects(raw(), /development image/i);
  } finally { await service.destroy(); }
});

test("profile labels for saved login context exclude private windows", async () => {
  const { service, socket } = fixture();
  service._automationEnabled = true;
  try {
    for (const id of ["normal", "private"]) socket(id).emit("browser-controller:register", {
      windowInstanceId: id, profileId: id, profileName: "Profile " + id, incognito: id === "private", tabs: []
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...service.profileNames()], [["normal", "Profile normal"]]);
  } finally { await service.destroy(); }
});
