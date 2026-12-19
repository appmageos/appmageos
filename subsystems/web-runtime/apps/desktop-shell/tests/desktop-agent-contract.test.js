import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { AgentTriggerOverlay, eligibleAgentPhoneAccounts } from "../src/client/components/overlays/AgentTriggerOverlay.js";
import { AgentAvatarLayer } from "../src/client/components/avatar/AgentAvatarLayer.js";

test("first avatar enable leaves the active native popup mapping and keyboard mode untouched", async () => {
  const previous = { window: globalThis.window, localStorage: globalThis.localStorage };
  const native = [], events = [];
  globalThis.window = { webkit: { messageHandlers: { desktop: { postMessage: value => native.push(JSON.parse(value)) } } }, dispatchEvent: event => events.push(event.type) };
  globalThis.localStorage = { getItem: () => "agent" };
  const owner = new AgentAvatarLayer({ mountRoot: {}, rpc: async () => ({}), log: {} });
  owner._mountDom = () => ({ canvas: {}, layer: { style: {} } });
  owner.controller = { enable: async () => false };
  try {
    await owner._applyEnabled(true);
    assert.deepEqual(native, [], "Avatar must not map/hide/reset keyboard mode of the shared popup surface");
    assert.deepEqual(events, ["ai-avatar-ready"]);
  } finally { globalThis.window = previous.window; globalThis.localStorage = previous.localStorage; }
});

const target = { requestId: "owned-agent", generation: 1 };
const phone = id => ({ id, providerId: "sip-voip", agentAccess: { enabled: true, services: ["voip"] }, config: { agentIncomingPolicy: "human", unrelated: "preserve" } });
test("real Agent component owns its contract, preserves config and cleans its event subscriptions", async () => {
  const previous = { window: globalThis.window, document: globalThis.document };
  const socketHandlers = new Map(), windowHandlers = new Map();
  const socket = { on: (name, handler) => socketHandlers.set(name, handler), off: (name, handler) => { assert.equal(socketHandlers.get(name), handler); socketHandlers.delete(name); } };
  globalThis.window = { addEventListener: (name, handler) => windowHandlers.set(name, handler), removeEventListener: name => windowHandlers.delete(name) };
  globalThis.document = { getElementById: () => ({}) };
  const appClient = { socket, isLoggedIn: () => false };
  const contract = new ApplicationContract();
  let owner;
  try {
    owner = new AgentTriggerOverlay({ appClient, applicationContract: contract, readTransientTarget: () => target });
    await owner.initialize(); owner._bindEvents();
    assert.equal(owner.config.applicationContract, contract);
    assert.deepEqual(owner.config.readTransientTarget(), target);
    assert.notEqual(owner.applicationContract, contract);
    assert.equal(owner.applicationContract.describe().commands.length, 5);
    assert.equal(contract.describe().commands.length, 0);
    assert.equal(socketHandlers.size, 4);
    owner.destroy(); owner = null;
    assert.equal(socketHandlers.size, 0); assert.equal(windowHandlers.size, 0);
    assert.notEqual(contract.destroyed, true, "Popover must not destroy its parent's contract");
  } finally { owner?.destroy(); contract.destroy(); globalThis.window = previous.window; globalThis.document = previous.document; }
});
function fixture() {
  const owner = new AgentTriggerOverlay({});
  let currentTarget = target;
  owner.active = true; owner.element = { isConnected: true }; owner._settingsEpoch = 0;
  owner.config = { readTransientTarget: () => currentTarget };
  owner._renderContent = () => {};
  let settings = { enabled: true, avatar: { enabled: true, modelId: "preserve" }, systemPrompt: "private", routing: { chat: "preserve" } };
  let wake = { success: true, config: { enabled: false } }, accounts = [phone("a"), phone("b")];
  const calls = [];
  owner.rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "AiAgentRpc.getAgentSettings") return structuredClone(settings);
    if (method === "WakeWordRpc.getState") return structuredClone(wake);
    if (method === "AccountRpc.listAccounts") return structuredClone(accounts);
    if (method === "AiAgentRpc.saveAgentSettings") {
      settings = { ...settings, ...params.settings, avatar: { ...settings.avatar, ...params.settings.avatar } }; return structuredClone(settings);
    }
    if (method === "WakeWordRpc.setEnabled") { wake.config.enabled = params.enabled; return { success: true, enabled: params.enabled }; }
    if (method === "AccountRpc.updateAccount") {
      const account = accounts.find(item => item.id === params.accountId); Object.assign(account.config, params.config); return structuredClone(account);
    }
    throw new Error(`Unexpected RPC ${method}`);
  };
  owner.publishAgentSettings({ settings, wake, accounts });
  const contract = owner.initializeCapabilities();
  return { owner, contract, calls, settings: () => settings, accounts: () => accounts,
    replaceTarget: next => { currentTarget = next; }, replaceAccounts: next => { accounts = next; } };
}

test("Agent preferences use leaf patches and canonical readback, not full config round trips", async () => {
  const f = fixture();
  try {
    for (const [command, enabled] of [["desktop.agent.enabled.set", false], ["desktop.agent.avatar.set", false], ["desktop.agent.wakeword.set", true]]) {
      const result = await f.contract.execute(command, { target, enabled });
      assert.equal(result.verification.passed, true);
    }
    assert.equal(f.owner.agentEnabled, false); assert.equal(f.owner.avatarEnabled, false); assert.equal(f.owner.wakeWordEnabled, true);
    assert.deepEqual(f.calls.filter(item => item.method.endsWith("saveAgentSettings")).map(item => item.params), [
      { settings: { enabled: false }, scope: "user" }, { settings: { avatar: { enabled: false } }, scope: "user" }
    ]);
    assert.equal(f.settings().avatar.modelId, "preserve"); assert.equal(f.settings().systemPrompt, "private");
    assert.equal(JSON.stringify(f.contract.read("desktop.agent.state")).includes("private"), false);
    assert.equal(JSON.stringify(f.contract.read("desktop.agent.state")).includes("preserve"), false);
  } finally { f.contract.destroy(); }
});

test("false acknowledgements and stale post-save state fail rather than optimistic success", async () => {
  for (const response of [{ success: false }, { enabled: false }]) {
    const f = fixture(), original = f.owner.rpc;
    f.owner.rpc = async (method, params) => method.endsWith("saveAgentSettings") ? response : original(method, params);
    try {
      await assert.rejects(f.contract.execute("desktop.agent.enabled.set", { target, enabled: false }), { code: "VERIFICATION_FAILED" });
      assert.equal(f.owner.agentEnabled, true); assert.equal(f.owner.commandBusy, false);
    } finally { f.contract.destroy(); }
  }
});

test("stale, unavailable and cancelled targets cause no preference effects", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.contract.execute("desktop.agent.enabled.set", { target: { ...target, generation: 2 }, enabled: false }), { code: "STALE_TARGET" });
    const cancel = new AbortController(); cancel.abort();
    await assert.rejects(f.contract.execute("desktop.agent.enabled.set", { target, enabled: false }, { signal: cancel.signal }), { code: "CANCELLED" });
    f.owner.settingsReady = false;
    await assert.rejects(f.contract.execute("desktop.agent.enabled.set", { target, enabled: false }), { code: "CONTROL_NOT_ACTIONABLE" });
    assert.equal(f.calls.length, 0);
  } finally { f.contract.destroy(); }
});

test("canonical read failure invalidates readiness rather than projecting guessed defaults", async () => {
  const f = fixture(), original = f.owner.rpc;
  f.owner.rpc = async (method, params) => method === "WakeWordRpc.getState" ? { success: false } : original(method, params);
  try {
    await assert.rejects(f.contract.execute("desktop.agent.avatar.set", { target, enabled: false }), { code: "READBACK_FAILED" });
    assert.equal(f.contract.read("desktop.agent.state").value.ready, false);
    assert.equal(f.contract.read("desktop.agent.state").value.enabled, null);
    assert.equal(f.calls.some(item => item.method.endsWith("saveAgentSettings")), false);
  } finally { f.contract.destroy(); }
});

test("phone policy targets only previously opted-in snapshot and preserves other fields", async () => {
  const f = fixture();
  const excluded = { ...phone("excluded"), agentAccess: { enabled: false, services: ["voip"] } };
  f.replaceAccounts([...f.accounts(), excluded]);
  try {
    await assert.rejects(f.contract.execute("desktop.agent.calls.set", { target, enabled: true, accountIds: ["a", "a"] }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(f.contract.execute("desktop.agent.calls.set", { target, enabled: true, accountIds: ["a"] }), { code: "STALE_TARGET" });
    const result = await f.contract.execute("desktop.agent.calls.set", { target, enabled: true, accountIds: ["b", "a"] });
    assert.equal(result.verification.passed, true);
    assert.equal(f.owner.agentReceiveCalls, true); assert.equal(f.owner.agentReceiveCallsMixed, false);
    assert.equal(excluded.config.agentIncomingPolicy, "human");
    assert.ok(f.accounts().every(item => item.config.unrelated === "preserve"));
    assert.ok(f.calls.filter(item => item.method === "AccountRpc.updateAccount").every(item => Object.keys(item.params.config).length === 2));
    assert.throws(() => eligibleAgentPhoneAccounts([phone("same"), phone("same")]), { code: "READBACK_FAILED" });
    assert.deepEqual(eligibleAgentPhoneAccounts([{ ...phone("bad-services"), agentAccess: { enabled: true, services: "not-voip" } }]), []);
    assert.throws(() => eligibleAgentPhoneAccounts(Array.from({ length: 101 }, (_, id) => phone(String(id)))), { code: "READBACK_FAILED" });
  } finally { f.contract.destroy(); }
});

test("partial phone update remains failed and shows fresh mixed policy", async () => {
  const f = fixture(), original = f.owner.rpc;
  f.owner.rpc = async (method, params) => {
    if (method === "AccountRpc.updateAccount" && params.accountId === "b") throw new Error("owned simulated write failure");
    return original(method, params);
  };
  try {
    await assert.rejects(f.contract.execute("desktop.agent.calls.set", { target, enabled: true, accountIds: ["a", "b"] }), /owned simulated write failure/);
    assert.equal(f.owner.agentReceiveCallsMixed, true); assert.equal(f.owner.agentReceiveCalls, false);
  } finally { f.contract.destroy(); }
});

test("late settings replies cannot revive hidden/replaced Agent popovers", async () => {
  const f = fixture(); let resolve;
  f.owner.readAgentSettings = () => new Promise(done => { resolve = done; });
  try {
    const loading = f.owner._loadSettings(); f.owner.deactivate();
    resolve({ settings: { enabled: false, avatar: { enabled: false } }, wake: { config: { enabled: false } }, accounts: [] });
    await loading;
    assert.equal(f.owner.settingsReady, false); assert.equal(f.owner.agentEnabled, true);
    f.owner.active = true; f.owner.settingsReady = true;
    const work = f.contract.execute("desktop.agent.enabled.set", { target, enabled: false });
    await new Promise(done => setImmediate(done));
    f.replaceTarget({ requestId: "replacement", generation: 2 });
    resolve({ settings: { enabled: false, avatar: { enabled: false } }, wake: { config: { enabled: false } }, accounts: [] });
    await assert.rejects(work, { code: "STALE_TARGET" });
    assert.equal(f.owner.agentEnabled, true);
  } finally { f.contract.destroy(); }
});

test("launch observes canonical native identity before exact close and rejects false/stale results", async () => {
  const f = fixture(); let closed = 0, launched;
  const win = { appId: "org.appmage.Settings", windowInstanceId: "settings-owned", id: 1, nativeIncarnation: "native-owned" };
  f.owner.config.requestClose = async expected => { assert.equal(expected.requestId, target.requestId); closed++; f.owner.active = false; };
  f.owner.rpc = async (method, params) => {
    if (method.endsWith("launchApp")) { launched = params; return { success: true, windowInstanceId: win.windowInstanceId }; }
    return [win];
  };
  try {
    const outcome = await f.contract.execute("desktop.agent.application.open", { target, destination: "avatar" });
    assert.equal(outcome.verification.passed, true); assert.equal(closed, 1);
    assert.deepEqual(launched, { id: "org.appmage.Settings", tab: "avatar" });
    const command = f.contract.commands.get("desktop.agent.application.open");
    f.owner.rpc = async () => [{ ...win, nativeIncarnation: "new" }];
    await assert.rejects(command.verify({}, outcome.result), { code: "STALE_TARGET" });
    f.owner.active = true; f.owner.rpc = async () => ({ success: false });
    await assert.rejects(f.contract.execute(command.id, { target, destination: "chat" }), { code: "VERIFICATION_FAILED" });
    assert.equal(closed, 1);
    f.owner.rpc = async () => { f.replaceTarget({ requestId: "new", generation: 2 }); return { success: true, windowInstanceId: "ignored" }; };
    await assert.rejects(f.contract.execute(command.id, { target, destination: "chat" }), { code: "STALE_TARGET" });
    assert.equal(closed, 1);
  } finally { f.contract.destroy(); }
});

test("production Agent renderer binds seven controls through shared executor without rerender leaks", async () => {
  const f = fixture();
  const element = () => ({ isConnected: true, dataset: {}, disabled: false, checked: true, listeners: new Map(),
    setAttribute() {}, getAttribute() { return null; }, addEventListener(name, handler) { this.listeners.set(name, handler); }, removeEventListener(name) { this.listeners.delete(name); } });
  let controls = new Map();
  const root = { isConnected: true, contains: child => [...controls.values()].includes(child),
    set innerHTML(_html) { controls = new Map(["agent-toggle", "avatar-toggle", "wakeword-toggle", "calls-toggle", "open-chat", "open-settings", "open-avatar-settings"].map(role => [role, element()])); },
    querySelector: selector => controls.get(selector.match(/data-role="([^"]+)"/)[1]) };
  f.owner.element = root; f.owner.t = key => key;
  delete f.owner._renderContent;
  try {
    for (let i = 0; i < 100; i++) f.owner._renderContent();
    assert.equal(f.owner._commandBindings.size, 7);
    const master = controls.get("agent-toggle");
    assert.equal(master.dataset.command, "desktop.agent.enabled.set");
    master.checked = false; master.listeners.get("change")({ preventDefault() {} });
    await new Promise(done => setImmediate(done));
    assert.equal(f.owner.agentEnabled, false);
    assert.equal(f.owner._commandBindings.size, 7);
    assert.equal(master.listeners.has("change"), false);
  } finally { f.owner.releaseCommandBindings(root); f.contract.destroy(); }
});
