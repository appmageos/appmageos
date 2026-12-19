// First-Run spec §2, §4: offline, the sync card says "Offline, will sync when connected"
// in the person's language, never the library's "fetch failed" or "The portal refused sync".
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: undefined, document: { createElement: () => { let text = ""; return { set textContent(v) { text = String(v); }, get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); } }; } } });

const { default: AccountSyncCard } = await import("../src/client/components/panels/AccountSyncCard.js");

const ON = { ok: true, signedIn: true, allowed: true, on: true, hasKey: true, kinds: { bookmarks: true }, categories: {}, lastSync: {} };

function paint(status) {
  const translated = [];
  const c = new AccountSyncCard({ log: { warn() {} }, t: (s) => { translated.push(s); return `«${s}»`; }, shell: { rpc: async () => status } });
  c.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  c.status = status;
  c.paint();
  return { html: c.host.innerHTML, translated };
}

test("offline: the translated offline sentence, not the raw error", () => {
  const { html } = paint({ ...ON, offline: true, lastError: { code: "SYNC_FAILED", message: "fetch failed" } });
  assert.match(html, /«Offline, will sync when connected»/u);
  assert.doesNotMatch(html, /fetch failed/u);
  assert.match(paint({ ...ON, lastError: { code: "SYNC_OFFLINE", message: "Offline, will sync when connected." } }).html, /«Offline, will sync when connected»/u);
});

test("a network sign-in page or an unreachable service has its own translated sentence", () => {
  const { html } = paint({ ...ON, lastError: { code: "SYNC_UNREACHABLE", message: "Couldn't reach the sync service. Sync tries again shortly." } });
  assert.match(html, /«Couldn't reach the sync service\. Sync tries again shortly\.»/u);
});
