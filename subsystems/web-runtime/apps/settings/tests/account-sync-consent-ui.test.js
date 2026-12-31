// sync-p1 review: the person's own sync consents in Settings: human-only controls, the recovery
// code copied outside clipboard history, dismissed when done, and the print frame removed.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: undefined, document: { createElement: () => { let text = ""; return { set textContent(v) { text = String(v); }, get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); } }; } } });
const { default: AccountSyncCard } = await import("../src/client/components/panels/AccountSyncCard.js");
const { printRecoveryCode } = await import("../src/client/components/panels/AccountSyncChoices.js");

const KINDS = { bookmarks: true, tabs: true, history: false, settings: true, clipboard: false, apps: true, accounts: true, wifi: true };
const ON = { ok: true, signedIn: true, allowed: true, on: true, chosen: true, hasKey: true, recoverySaved: false, kinds: KINDS, categories: {}, lastSync: {}, auto: { apps: false, wifi: false }, offered: {} };

function card(calls = []) {
  const panel = { log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""),
    shell: { rpc: async (method, params) => { calls.push([method, params]); return { ok: true }; } } };
  const c = new AccountSyncCard(panel);
  c.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  c.status = ON;
  return c;
}

test("the acknowledgement and automatic Wi-Fi are human-only controls with their own calls", async () => {
  const calls = [];
  const c = card(calls);
  c.recoveryCode = "AAAA-BBBB";
  c.paint();
  assert.match(c.host.innerHTML, /data-testid="recovery-code" data-secret/, "no reading step of the Assistant gives it back");
  assert.match(c.host.innerHTML, /data-act="recovery-saved" data-human-only/);
  assert.match(c.host.innerHTML, /data-act="wifi-auto" data-human-only/);
  assert.doesNotMatch(c.host.innerHTML, /data-sync-auto="wifi"/);
  await c.run("recovery-saved", {}, () => {});
  await c.run("wifi-auto", { checked: true }, () => {});
  assert.deepEqual(calls, [["KeyringRpc.reportSecretOnScreen", { open: true, source: "sync-code" }], ["AccountSyncRpc.acknowledgeRecoveryCode", {}], ["AccountSyncRpc.setWifiAutoJoin", { on: true }]]);
  assert.equal(c.recoveryCode, "", "dismissed once saved");
});

test("Copy writes the code as a secret, so clipboard history and copied-text sync skip it", async () => {
  const calls = [];
  const c = card(calls);
  c.recoveryCode = "AAAA-BBBB";
  await c.run("copy-recovery", {}, () => {});
  assert.deepEqual(calls, [["ClipboardRpc.write", { text: "AAAA-BBBB", secret: true }]]);
});

test("a revealed code is dismissed by itself, and when Settings closes", async () => {
  const calls = [];
  const c = card(calls);
  c.panel.shell.rpc = async () => ({ ok: true, code: "CODE-1" });
  c.host.querySelector = () => ({ value: "pw" });
  const timers = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => { timers.push([fn, ms]); return 1; };
  try { await c.run("reveal-code", {}, () => {}); } finally { globalThis.setTimeout = real; }
  assert.equal(c.code, "CODE-1");
  assert.equal(timers.at(-1)[1], 120_000);
  timers.at(-1)[0]();
  assert.equal(c.code, "");
  c.code = "CODE-2"; c.recoveryCode = "R";
  c.destroy();
  assert.equal(c.code, ""); assert.equal(c.recoveryCode, "");
});

test("the print frame holds only the code and is removed after printing", () => {
  const removed = [];
  const listeners = {};
  let written = "";
  const frame = { style: {}, remove: () => removed.push(true),
    contentDocument: { open() {}, write: (h) => { written += h; }, close() {} },
    contentWindow: { addEventListener: (ev, fn) => { listeners[ev] = fn; }, focus() {}, print: () => listeners.afterprint?.() } };
  const doc = { createElement: () => frame, body: { appendChild() {} } };
  const c = card();
  printRecoveryCode(c, "AAAA-<B>", doc);
  assert.match(written, /AAAA-&lt;B&gt;/);
  assert.equal(removed.length, 1, "removed at afterprint");
});

test("an unfinished key rotation is shown until it completes", () => {
  const c = card();
  c.status = { ...ON, recoverySaved: true, rotation: { pending: true, step: "resend", removed: "laptop", error: "SYNC_OFFLINE" } };
  c.paint();
  assert.match(c.host.innerHTML, /data-testid="sync-rotation"/);
  assert.match(c.host.innerHTML, /after removing laptop didn't finish/);
  c.status = { ...c.status, rotation: null };
  c.paint();
  assert.doesNotMatch(c.host.innerHTML, /sync-rotation/);
});

test("a stale key: out-of-date notice, both ways in, and no recovery code to save for it", () => {
  const c = card();
  c.status = { ...ON, keyStale: true, recoverySaved: false, lastError: { code: "SYNC_KEY_MISMATCH", message: "This computer's sync key is out of date." } };
  c.paint();
  const html = c.host.innerHTML;
  assert.match(html, /data-testid="sync-unlock"/);
  assert.match(html, /data-testid="sync-key-stale"/);
  assert.match(html, /data-act="ask"/, "Approve on another device");
  assert.match(html, /data-act="enter-code"/, "Use your recovery code");
  assert.doesNotMatch(html, /data-testid="sync-recovery"/, "no Save your recovery code for the stale key");
  assert.doesNotMatch(html, /data-act="show-code"/);
  assert.doesNotMatch(html, /data-act="clear"/);
});

test("a key request that failed to send shows an error and Try again, not Waiting", () => {
  const c = card();
  c.status = { ...ON, hasKey: false, keyRequestError: { code: "SYNC_PORTAL_REFUSED" }, lastError: { code: "SYNC_NEEDS_CODE", message: "x" } };
  c.paint();
  const html = c.host.innerHTML;
  assert.match(html, /data-testid="sync-request-failed"/);
  assert.match(html, /data-act="ask"[^>]*>Try again</);
  assert.doesNotMatch(html, /data-testid="sync-waiting"/);
});

// Live bug 3 (2026-12-13): act() repainted (empty inputs) before run() read them, so Use code sent
// "" and Show recovery code sent no password. A host whose repaint recreates its inputs, as innerHTML does.
function domHost() {
  const inputs = new Map();
  const host = {
    activeId: null,
    set innerHTML(html) {
      this._html = html;
      inputs.clear();
      for (const id of ["sync-code-input", "sync-code-password"]) if (html.includes(`id="${id}"`)) inputs.set(id, { id, value: "", focus() { host.activeId = id; } });
    },
    get innerHTML() { return this._html; },
    querySelector(sel) { return sel.startsWith("#") ? inputs.get(sel.slice(1)) || null : null; },
    querySelectorAll: () => [],
    get ownerDocument() { return { activeElement: host.activeId ? inputs.get(host.activeId) : null }; },
  };
  return host;
}

test("Use code sends exactly the typed code (captured before the progress repaint)", async () => {
  const calls = [];
  const c = card(calls);
  c.host = domHost();
  c.status = { ...ON, hasKey: false, lastError: { code: "SYNC_NEEDS_CODE", message: "x" } };
  c.entering = true;
  c.paint();
  const code = "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789-ABCD-EFGH-JKMN-PQ";
  c.host.querySelector("#sync-code-input").value = code;
  await c.act("use-code", { dataset: {} });
  assert.deepEqual(calls.find(([m]) => m === "AccountSyncRpc.useSyncCode")?.[1], { code });
  c.destroy();
});

test("Show recovery code sends exactly the typed password, and a repaint keeps a field being typed in", async () => {
  const calls = [];
  const c = card(calls);
  c.host = domHost();
  c.status = { ...ON, recoverySaved: true };
  c.askingPassword = true;
  c.paint();
  const field = c.host.querySelector("#sync-code-password");
  field.value = "pw-typed";
  field.focus();
  c.paint(); // a background repaint while typing
  assert.equal(c.host.querySelector("#sync-code-password").value, "pw-typed", "typing isn't lost");
  await c.act("reveal-code", { dataset: {} });
  assert.deepEqual(calls.find(([m]) => m === "AccountSyncRpc.syncCode")?.[1], { password: "pw-typed" });
  assert.equal(c.host.querySelector("#sync-code-password")?.value || "", "", "the password is cleared after use");
  c.destroy();
});

// A review found: a rejected call (offline) must not leave the code or password in its field.
for (const [action, id] of [["reveal-code", "sync-code-password"], ["use-code", "sync-code-input"]]) {
  test(`${action} clears its secret field even when the call rejects`, async () => {
    const c = card();
    c.host = domHost();
    c.status = action === "use-code" ? { ...ON, hasKey: false, lastError: { code: "SYNC_NEEDS_CODE", message: "x" } } : { ...ON, recoverySaved: true };
    c.entering = action === "use-code";
    c.askingPassword = !c.entering;
    c.paint();
    c.host.querySelector(`#${id}`).value = "synthetic-input";
    c.rpc = async () => { throw new Error("offline"); };
    c.refresh = async () => c.paint();
    await c.act(action, { dataset: {} });
    assert.ok(!c.host.querySelector(`#${id}`)?.value, "field retained");
    assert.doesNotMatch(String(c.error), /synthetic-input/);
    c.destroy();
  });
}

// Live item 4 (2026-12-13): the waiting card follows status: the check code as soon as it exists,
// and synced as soon as the grant is taken, by the card or by the background tick.
test("while waiting for the key, the card shows the check code from status and switches to synced when the grant is taken elsewhere", async () => {
  const c = card();
  let status = { ...ON, hasKey: false, waitingForKey: { checkCode: null, expiresAt: Date.now() + 60_000 } };
  c.rpc = async (method) => (method === "status" ? status : method === "checkKeyGrant" ? { ok: true, received: false, checkCode: null } : { ok: true });
  c.status = status;
  c.paint();
  assert.match(c.host.innerHTML, /data-testid="sync-waiting"/);
  status = { ...status, waitingForKey: { ...status.waitingForKey, checkCode: "123 456" } };
  await c.poll();
  assert.match(c.host.innerHTML, /123 456/, "the check code appears without reopening Settings");
  status = { ...ON, hasKey: true, recoverySaved: true };
  await c.poll();
  assert.doesNotMatch(c.host.innerHTML, /data-testid="sync-waiting"/, "the background tick took the grant: no more Waiting");
  c.destroy();
});
