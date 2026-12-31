// sync-p1: the person picks what syncs at sign-in; what came from their other
// computers waits here (apps, Wi-Fi, one-tap sign-ins); setup asks them to save the recovery code.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: undefined, document: { createElement: () => { let text = ""; return { set textContent(v) { text = String(v); }, get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); } }; } } });
const { default: AccountSyncCard } = await import("../src/client/components/panels/AccountSyncCard.js");
const { chosenInput } = await import("../src/client/components/panels/AccountSyncChoices.js");

const KINDS = { bookmarks: true, tabs: true, history: false, settings: true, clipboard: false, apps: true, accounts: true, wifi: true };
const NEW = { ok: true, signedIn: true, allowed: true, on: false, chosen: false, hasKey: false, kinds: KINDS, categories: { appearance: true, keyboard: true }, lastSync: {}, guideUrl: "https://portal.test/docs/user/apps/settings/panels/sync-safety" };

function render(status) {
  const panel = { log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""), shell: { rpc: async () => status } };
  const c = new AccountSyncCard(panel);
  c.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  c.status = status;
  c.paint();
  return c.host.innerHTML;
}

test("after sign-in: one switch per category with sensible defaults, and the safety guide", () => {
  const html = render(NEW);
  assert.match(html, /data-testid="sync-choices"/);
  assert.match(html, /data-sync-choice="kind:clipboard"(?![^>]*checked)/, "copied text off");
  assert.match(html, /data-sync-choice="kind:history"(?![^>]*checked)/, "history off");
  assert.match(html, /data-sync-choice="kind:wifi" checked/);
  assert.match(html, /data-sync-choice="category:keyboard" checked/);
  assert.match(html, /data-act="start-sync"/);
  assert.match(html, /How sync keeps your data safe/);
  assert.doesNotMatch(render({ ...NEW, chosen: true }), /sync-choices/, "not again once chosen");
});

test("Start syncing sends the choices (bookmarks also carries open tabs)", () => {
  const el = (v, checked) => ({ dataset: { syncChoice: v }, checked });
  const root = { querySelectorAll: () => [el("kind:bookmarks", true), el("kind:wifi", false), el("category:keyboard", false)] };
  assert.deepEqual(chosenInput(root), { on: true, chosen: true, kinds: { bookmarks: true, tabs: true, wifi: false }, categories: { keyboard: false } });
});

test("waiting here: apps to install, Wi-Fi to join (the person's own), one-tap sign-ins, the recovery code and usage", () => {
  const html = render({ ...NEW, on: true, chosen: true, hasKey: true, recoverySaved: false, usage: { bytes: 3 * 1024 * 1024, quotaBytes: 1024 * 1024 * 1024 },
    offered: { apps: [{ appId: "org.example.Notes", name: "Notes" }], wifi: [{ ssid: "Home <5G>", type: "psk" }], accounts: { signIn: [{ providerId: "google", label: "Google", username: "me@gmail.example" }], failed: [] } } });
  assert.match(html, /Apps from your other computers: Notes/);
  assert.match(html, /data-testid="sync-wifi" data-human-only/, "joining with a synced password is the person's consent");
  assert.match(html, /Home &lt;5G&gt;/, "network names are text, never markup");
  assert.match(html, /Tap to finish signing in/);
  assert.match(html, /data-testid="sync-recovery"/);
  assert.match(html, /Save your recovery code/);
  assert.match(html, /3\.0 MB of your 1024\.0 MB cloud storage/);
  assert.match(html, /data-act="clear" data-human-only/);
  assert.doesNotMatch(render({ ...NEW, on: true, chosen: true, hasKey: true, recoverySaved: true }), /sync-recovery/);
});

test("a new computer: two clear ways to unlock (another device, incl. the phone app; or the recovery code)", () => {
  const html = render({ ...NEW, on: true, chosen: true, lastError: { code: "SYNC_NEEDS_CODE", message: "x" } });
  assert.match(html, /data-testid="sync-unlock"/);
  assert.match(html, /Approve on another device/);
  assert.match(html, /AppMage Link app on your phone/);
  assert.match(html, /data-act="ask" data-human-only/);
  assert.match(html, /Use your recovery code/);
  assert.doesNotMatch(html, /sync-code-input/, "the code field opens only when chosen");
  const waiting = render({ ...NEW, on: true, chosen: true, lastError: { code: "SYNC_NEEDS_CODE", message: "x" }, waitingForKey: { checkCode: "123 456", approver: "phone" } });
  assert.match(waiting, /Waiting for your phone/);
  assert.doesNotMatch(waiting, /data-act="ask"/);
});

test("first sync shows the recovery code once with Copy and Print; later it needs the password", () => {
  const panel = { log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""), shell: {} };
  const c = new AccountSyncCard(panel);
  c.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  c.status = { ...NEW, on: true, chosen: true, hasKey: true, recoverySaved: false };
  c.recoveryCode = "ABCD-EFGH-IJKL";
  c.paint();
  assert.match(c.host.innerHTML, /data-testid="recovery-code"[^>]*>ABCD-EFGH-IJKL/);
  assert.match(c.host.innerHTML, /data-act="copy-recovery"/);
  assert.match(c.host.innerHTML, /data-act="print-recovery"/);
  assert.match(c.host.innerHTML, /can't be recovered/);
  c.status = { ...c.status, recoverySaved: true };
  c.recoveryCode = "";
  c.paint();
  assert.doesNotMatch(c.host.innerHTML, /ABCD/);
  assert.match(c.host.innerHTML, /data-act="show-code" data-human-only/);
  c.askingPassword = true;
  c.paint();
  assert.match(c.host.innerHTML, /type="password" id="sync-code-password"/);
  assert.match(c.host.innerHTML, /data-act="reveal-code" data-human-only/);
});

test("Computers I sync to: each listed, this one marked, Remove is the person's (not on this computer)", () => {
  const panel = { log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""), shell: {} };
  const c = new AccountSyncCard(panel);
  c.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  c.status = { ...NEW, on: true, chosen: true, hasKey: true, recoverySaved: true };
  c.computers = [{ id: "a-1", name: "desk", kind: "computer", lastSeen: Date.now(), here: true }, { id: "p-1", name: "Pixel <x>", kind: "phone", lastSeen: Date.now() }];
  c.paint();
  const html = c.host.innerHTML;
  assert.equal((html.match(/data-testid="sync-computer"/g) || []).length, 2);
  assert.match(html, /desk<\/span> <span[^>]*>\(this computer\)/);
  assert.match(html, /bi-phone/);
  assert.match(html, /Pixel &lt;x&gt;/);
  assert.equal((html.match(/data-act="remove-computer" data-human-only data-computer="p-1"/g) || []).length, 1);
  assert.doesNotMatch(html, /data-computer="a-1"/);
});

test("signed in with another account: the page says why sync is off, and turning it on asks what to sync", () => {
  const html = render({ ...NEW, offReason: "account" });
  assert.match(html, /data-testid="sync-off-for-account"/);
  assert.match(html, /You signed in with another AppMage Account\. Sync is off/);
  assert.match(html, /data-testid="sync-choices"/);
  assert.doesNotMatch(render(NEW), /sync-off-for-account/);
});
