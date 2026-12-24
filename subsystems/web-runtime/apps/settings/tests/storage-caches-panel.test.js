// Settings > Storage: caches per app and per account, with "Clear cache" (decided
// 2026-12-17: the OS never trims a cache; the person clears one). Own caches clear
// without an administrator; another account's cache needs one and goes through Root1.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {} });
const { default: StorageAnalyzerPanel } = await import("../src/client/components/panels/StorageAnalyzerPanel.js");

const t = (s, r) => (r ? String(s).replace(/\{(\w+)\}/g, (_m, k) => r[k]) : `«${s}»`);
const CACHES = {
  uid: 1000,
  own: { totalBytes: 3 << 20, items: [
    { key: "appmage/browser", label: "Browser", sizeBytes: 2 << 20, clearable: true, reason: null },
    { key: "appmage/studio", label: "Studio", sizeBytes: 1 << 20, clearable: false, reason: "app-running" },
    { key: "shell", label: "Desktop", sizeBytes: 4096, clearable: false, reason: "in-use" },
  ] },
  accounts: [
    { uid: 1000, name: "ana", cacheBytes: 3 << 20, active: true },
    { uid: 1001, name: "ben", cacheBytes: 5 << 20, active: false },
    { uid: 1002, name: "cy", cacheBytes: 1 << 20, active: true },
  ],
};

function shellFor(calls) {
  return {
    t, escapeHtml: (s) => String(s), log: { warn() {} }, statuses: [],
    showStatus(text, kind) { this.statuses.push([text, kind]); },
    async runPanelOperation(_opts, op) { return op(); },
    async ensureElevated() { calls.push({ method: "ensureElevated" }); return "admin-token"; },
    async rpc(method, params, options) { calls.push({ method, params, options }); return method === "DiskRpc.getCaches" ? CACHES : { freedBytes: 2 << 20 }; },
  };
}

test("lists this account's caches per app, translated, and says why one cannot be cleared", () => {
  const panel = new StorageAnalyzerPanel();
  panel.caches = CACHES;
  const html = panel.renderCaches(shellFor([]));
  assert.match(html, /«Browser»[\s\S]*data-key="appmage\/browser"[\s\S]*«Clear cache»/u);
  assert.match(html, /«Studio»[\s\S]*«Close the app to clear it»/u);
  assert.doesNotMatch(html, /data-key="appmage\/studio"/u, "a running app's cache has no Clear button");
  assert.match(html, /«In use by the desktop»/u);
  assert.match(html, /«Your caches»/u);
  assert.match(html, /«Other people on this computer»/u);
  assert.match(html, /ben[\s\S]*data-uid="1001"/u);
  assert.match(html, /cy[\s\S]*«Signed in: they can clear it themselves»/u);
  assert.doesNotMatch(html, /data-uid="1002"|data-uid="1000"/u, "no Clear for a signed-in account or yourself");
});

test("own cache clears without administrator; another account's needs one", async () => {
  const calls = [];
  const shell = shellFor(calls);
  const panel = new StorageAnalyzerPanel();
  panel.caches = CACHES;
  const container = fakeContainer();
  container.querySelector("#storage-caches-body");
  const own = container.querySelector(".btn-clear-cache");
  own.dataset.key = "appmage/browser";
  const other = container.querySelector(".btn-clear-account-cache");
  other.dataset.uid = "1001";
  panel.bindCacheEvents(shell, container);
  await own.fire("click");
  assert.deepEqual(calls.find(c => c.method === "DiskRpc.clearCache"), { method: "DiskRpc.clearCache", params: { key: "appmage/browser" }, options: undefined });
  assert.ok(!calls.some(c => c.method === "ensureElevated"));
  calls.length = 0;
  await other.fire("click");
  assert.equal(calls[0].method, "ensureElevated");
  assert.deepEqual(calls[1], { method: "DiskRpc.clearAccountCache", params: { uid: 1001 }, options: { elevationToken: "admin-token" } });
  assert.ok(shell.statuses.some(([text, kind]) => kind === "success" && /2 MiB/u.test(text)));
});

test("a refusal is shown in words, not as a raw error", async () => {
  const calls = [];
  const shell = shellFor(calls);
  shell.rpc = async (method) => { if (method === "DiskRpc.clearCache") throw new Error("Close the app before clearing its cache"); return CACHES; };
  const panel = new StorageAnalyzerPanel();
  const container = fakeContainer();
  container.querySelector(".btn-clear-cache").dataset.key = "appmage/studio";
  panel.bindCacheEvents(shell, container);
  await container.querySelector(".btn-clear-cache").fire("click");
  assert.deepEqual(shell.statuses.find(([, k]) => k === "error"), ["«Close the app to clear it»", "error"]);
});

test("Clean Storage Now asks for the administrator instead of sending the panel's empty token", async () => {
  const calls = [];
  const shell = Object.assign(shellFor(calls), { destructiveDialog: async () => true });
  const panel = new StorageAnalyzerPanel();
  panel.render = async () => {};
  const container = fakeContainer();
  await panel.bindEvents(shell, container);
  await container.querySelector("#btn-clean-all").fire("click");
  assert.equal(calls[0].method, "ensureElevated");
  assert.deepEqual(calls[1], { method: "DiskRpc.cleanStorage", params: { targets: ["caches", "logs", "trash"] }, options: { elevationToken: "admin-token" } });
});

const KEPT = { accounts: [
  { target: "a".repeat(32) + "-" + "b".repeat(32), username: "dee", realName: "", createdAt: Date.UTC(2026, 10, 3), bytes: 7 << 20, erasing: false },
  { target: "leftover-" + "c".repeat(32), username: "", realName: "", createdAt: Date.UTC(2026, 10, 2), bytes: null, erasing: false },
  { target: "d".repeat(32) + "-" + "e".repeat(32), username: "eve", realName: "", createdAt: Date.UTC(2026, 10, 1), bytes: 1, erasing: true },
], canErase: true };

function keptShell(calls, { sure = true, data = "erased" } = {}) {
  const shell = shellFor(calls);
  shell.destructiveDialog = async (message, options) => { calls.push({ method: "dialog", message, options }); return sure; };
  shell.rpc = async (method, params, options) => {
    calls.push({ method, params, options });
    return method === "DiskRpc.listKeptAccounts" ? KEPT : method === "DiskRpc.eraseKeptAccount" ? { data } : CACHES;
  };
  return shell;
}

test("data kept from deleted accounts is listed with name, date and size, each with its erase", async () => {
  const panel = new StorageAnalyzerPanel();
  panel.caches = CACHES;
  const shell = keptShell([]);
  await panel.loadKept(shell);
  const html = panel.renderCaches(shell);
  assert.match(html, /dee \(deleted account\) · [^<]*2026[\s\S]*7 MiB[\s\S]*data-target="a{32}-b{32}"/u);
  assert.match(html, /«A deleted account»[\s\S]*«Measuring size…»[\s\S]*data-target="leftover-c{32}"/u);
  assert.match(html, /«Being erased»/u);
  assert.match(html, /btn-erase-kept" data-human-only/u, "the Assistant cannot press it");
  assert.match(html, /btn-clear-account-cache" data-human-only/u);
  assert.doesNotMatch(html, /data-target="d{32}/u, "an entry being erased has no button");
});

test("kept data: no Erase button while erasing is off; an erase that stopped says so and can be tried again", async () => {
  const html = async (answer) => {
    const panel = new StorageAnalyzerPanel();
    panel.caches = CACHES;
    const shell = keptShell([]);
    shell.rpc = async () => answer;
    await panel.loadKept(shell);
    return panel.renderCaches(shell);
  };
  const off = await html({ ...KEPT, canErase: false });
  assert.match(off, /dee \(deleted account\)/u);
  assert.doesNotMatch(off, /btn-erase-kept/u);
  const failed = await html({ canErase: true, accounts: [{ ...KEPT.accounts[0], erasing: true, failed: true }] });
  assert.match(failed, /«Erasing didn't finish»[\s\S]*btn-erase-kept[\s\S]*«Try again…»/u);
  assert.doesNotMatch(failed, /«Being erased»/u);
});

test("erasing kept data: a person confirms, an administrator approves, and success is said only when it is gone", async () => {
  const target = KEPT.accounts[0].target;
  for (const [data, kind, words] of [["erased", "success", /was erased/], ["erasing", "info", /still being erased/]]) {
    const calls = [];
    const shell = keptShell(calls, { data });
    const panel = new StorageAnalyzerPanel();
    await panel.loadKept(shell);
    await panel.eraseKept(shell, target);
    assert.deepEqual(calls.map(call => call.method), ["DiskRpc.listKeptAccounts", "dialog", "ensureElevated", "DiskRpc.eraseKeptAccount"]);
    assert.equal(calls[1].options.humanOnly, true);
    assert.deepEqual(calls[3].params, { target });
    assert.equal(calls[3].options.elevationToken, "admin-token");
    assert.equal(shell.statuses[0][1], kind);
    assert.match(shell.statuses[0][0], words);
  }
  const calls = [];
  const shell = keptShell(calls, { sure: false });
  const panel = new StorageAnalyzerPanel();
  await panel.loadKept(shell);
  await panel.eraseKept(shell, target);
  assert.ok(!calls.some(call => call.method === "DiskRpc.eraseKeptAccount"), "not confirmed: nothing is erased");
});
