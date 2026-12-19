import test from "node:test";
import assert from "node:assert/strict";
import { pinSharedTab, verifySharedPin, closeSharedTabs, verifySharedClose } from "../src/client/components/app-shell/SharedTabOperations.js";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";
import { menuEntryFlags } from "../src/client/components/app-shell/AppMenuState.js";
import { TerminalPanel } from "../src/client/components/terminal/TerminalPanel.js";
function fixture() {
  const owner = Object.create(OsAppShellBase.prototype);
  Object.assign(owner, { config: {}, tabs: [{ id: "a" }, { id: "b" }, { id: "p", pinned: true }, { id: "c" }], activeTabId: "a",
    uiController: { generation: 1, register() {} }, emit() {}, renderTabs() {}, closeTab: async id => { owner.tabs = owner.tabs.filter(tab => tab.id !== id); } });
  return owner;
}
test("shared explicit pin is typed/idempotent and survives derived metadata refresh", () => {
  const owner = fixture(); const result = pinSharedTab(owner, { tabId: "b", pinned: true });
  assert.equal(verifySharedPin(owner, result).passed, true);
  const order = owner.tabs.map(tab => tab.id); pinSharedTab(owner, { tabId: "b", pinned: true });
  assert.deepEqual(owner.tabs.map(tab => tab.id), order);
  owner.setTabs(owner.tabs.map(({ id }) => ({ id })), "a");
  assert.equal(owner.tabs.find(tab => tab.id === "b").pinned, true);
  owner.setTabs([{ id: "b", pinned: false }], "b"); assert.equal(owner.tabs[0].pinned, false);
  assert.throws(() => pinSharedTab(owner, { tabId: "b", pinned: "true" }), { code: "INVALID_COMMAND_INPUT" });
});
test("sequential bulk closure preserves original pinned and later-created tabs", async () => {
  const owner = fixture(); const calls = []; let inFlight = 0;
  owner.closeTab = async id => { assert.equal(inFlight++, 0); calls.push(id); await Promise.resolve(); owner.tabs = owner.tabs.filter(tab => tab.id !== id); if (id === "b") owner.tabs.push({ id: "new" }); inFlight--; };
  const result = await closeSharedTabs(owner, { tabId: "a", scope: "others" });
  assert.deepEqual(calls, ["b", "c"]); assert.equal(verifySharedClose(owner, result).passed, true);
  assert.deepEqual(owner.tabs.map(tab => tab.id), ["a", "p", "new"]);
});
test("dirty/ambiguous/stale snapshots refuse before any close", async () => {
  const owner = fixture(); let calls = 0; owner.closeTab = async () => { calls++; };
  owner.documentTabs = [{ id: "c", dirty: true }];
  await assert.rejects(closeSharedTabs(owner, { tabId: "a", scope: "others" }), { code: "CONTROL_NOT_ACTIONABLE" });
  owner.documentTabs = [];
  await assert.rejects(closeSharedTabs(owner, { tabId: "a", scope: "right", expectedTabIds: ["a"] }), { code: "STALE_TARGET" });
  owner.tabs.push({ id: "a" });
  await assert.rejects(closeSharedTabs(owner, { tabId: "a", scope: "others" }), { code: "AMBIGUOUS_TARGET" });
  assert.equal(calls, 0);
});
test("human cancellation and generation change stop before the next tab", async () => {
  const owner = fixture(); const calls = [];
  owner.closeTab = async id => { calls.push(id); };
  await assert.rejects(closeSharedTabs(owner, { tabId: "a", scope: "others" }, { interactive: true }), { code: "CANCELLED" });
  assert.deepEqual(calls, ["b"]); calls.length = 0;
  owner.closeTab = async id => { calls.push(id); owner.tabs = owner.tabs.filter(tab => tab.id !== id); owner.uiController.generation++; };
  await assert.rejects(closeSharedTabs(owner, { tabId: "a", scope: "others" }), { code: "STALE_TARGET" });
  assert.deepEqual(calls, ["b"]);
});
test("right scope never closes left tabs and document pin uses the canonical order", async () => {
  const owner = fixture(); const result = await closeSharedTabs(owner, { tabId: "b", scope: "right" });
  assert.deepEqual(result.closedIds, ["c"]); assert.ok(owner.tabs.some(tab => tab.id === "a"));
  owner.config.documentMode = true; owner.documentTabs = owner.tabs.map(tab => ({ id: tab.id })); owner.scheduleSaveTabsState = () => {};
  pinSharedTab(owner, { tabId: "b", pinned: true });
  assert.equal(owner.documentTabs.find(tab => tab.id === "b").pinned, true);
  assert.deepEqual(owner.documentTabs.map(tab => tab.id), owner.tabs.map(tab => tab.id));
});
test("competing closures cannot remove each other's anchors", async () => {
  const owner = fixture(); let release; let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  owner.closeTab = async id => { entered(); await new Promise(resolve => { release = resolve; }); owner.tabs = owner.tabs.filter(tab => tab.id !== id); };
  const pending = closeSharedTabs(owner, { tabId: "a", scope: "right" });
  await ready;
  await assert.rejects(closeSharedTabs(owner, { tabId: "b", scope: "others" }), { code: "COMMAND_BUSY" });
  // Change incarnation to stop after this owned first close, not leave another await.
  owner.uiController.generation++; release();
  await assert.rejects(pending, { code: "STALE_TARGET" });
  assert.equal(owner._sharedTabCloseToken, null);
});
test("menu predicates evaluate current values and fail closed, not function truthiness", () => {
  let disabled = false;
  const item = { disabled: () => disabled, visible: () => true, checked: () => true };
  assert.deepEqual(menuEntryFlags(item), { visible: true, disabled: false, checked: true });
  disabled = true; assert.equal(menuEntryFlags(item).disabled, true);
  assert.equal(menuEntryFlags({ visible: () => false }).visible, false);
  assert.equal(menuEntryFlags({ disabled: () => { throw new Error("unavailable"); } }).disabled, true);
});
test("tab search has its own shared method, separate from an application's Find override", () => {
  assert.equal(typeof OsAppShellBase.prototype.openTabSearch, "function");
  assert.equal(Object.hasOwn(OsAppShellBase.prototype, "openSearch"), false);
});
test("Terminal's existing tab-search entrypoint calls the dedicated shared operation, never document Find", () => {
  let calls = 0;
  TerminalPanel.prototype.openTabSearch.call({ config: { app: { openTabSearch: () => { calls++; }, openSearch: () => { throw new Error("wrong search operation"); } } } });
  assert.equal(calls, 1);
});
test("shared menu serialization and live state use the same current predicate values", async () => {
  const owner = fixture(); let disabled = false; let checked = false; let close;
  const item = { label: "Save", action() {}, disabled: () => disabled, checked: () => checked };
  const hidden = { label: "Hidden", visible: () => false, action() {} };
  Object.assign(owner, { menuModel: [{ label: "File", items: [item, hidden] }], _menuActions: new Map(),
    _agentMenuEntries: new Map([["save", { token: "save", item, path: ["File", "Save"], ancestors: [] }]]),
    menuButton: { getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }), setAttribute() {} },
    config: { appId: "org.appmage.Test" }, t: text => text, log: { warn() {} }, transients: { open: async input => {
      const save = input.props.items.find(row => row.label === "Save");
      assert.equal(save.disabled, disabled); assert.equal(save.checked, checked);
      assert.equal(input.props.items.some(row => row.label === "Hidden"), false);
      return { closed: new Promise(resolve => { close = resolve; }) };
    } } });
  const prior = globalThis.location; globalThis.location = { search: "?windowInstanceId=test" };
  try {
    assert.equal(owner.agentMenuState().entries[0].enabled, true);
    const first = owner.openMenu(); await Promise.resolve(); close({ reason: "escape" }); await first;
    disabled = true; checked = true;
    assert.equal(owner.agentMenuState().entries[0].enabled, false);
    assert.equal(owner.agentMenuState().entries[0].checked, true);
    const second = owner.openMenu(); await Promise.resolve(); close({ reason: "escape" }); await second;
  } finally { globalThis.location = prior; }
});
