// Settings › Online Accounts › Sync across your computers: "Start over" asks
// through the OS dialog (destructive), never WebKit's stock window.confirm; long actions show
// their step while they run and end with a clear result.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: undefined, document: { createElement: () => { let text = ""; return { set textContent(v) { text = String(v); }, get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); } }; } } });

const { default: AccountSyncCard } = await import("../src/client/components/panels/AccountSyncCard.js");

const ON = { ok: true, signedIn: true, allowed: true, on: true, hasKey: true, kinds: { bookmarks: true }, categories: {}, lastSync: {} };

function card(rpcImpl, answer = true) {
  const calls = [];
  const dialogs = [];
  const panel = {
    log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""),
    shell: {
      rpc: async (m, p) => { calls.push(m); return rpcImpl(m, p); },
      destructiveDialog: async (message, options) => { dialogs.push({ message, options }); return answer; },
    },
  };
  const c = new AccountSyncCard(panel);
  const paints = [];
  c.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  c.status = ON;
  const paint = c.paint.bind(c);
  c.paint = () => { paint(); paints.push({ busy: c.busy, progress: c.progress && { ...c.progress }, html: c.host.innerHTML }); };
  return { c, calls, dialogs, paints };
}

test("Start over asks through the OS dialog; cancelling asks nothing of the server", async () => {
  const confirmCalls = [];
  globalThis.window = { confirm: () => { confirmCalls.push(1); return true; } };
  const { c, calls, dialogs } = card(async () => ON, false);
  await c.act("start-over", { dataset: { act: "start-over" } });
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].message, /^Start sync over\?/);
  assert.equal(dialogs[0].options.labels.primary, "Start over");
  assert.deepEqual(calls, []);
  assert.equal(confirmCalls.length, 0);
  delete globalThis.window;
});

test("Start over, confirmed, shows each step and says it is done", async () => {
  const { c, calls, paints } = card(async (m) => {
    if (m.endsWith("status")) return ON;
    if (m.endsWith("keyRequests")) return { requests: [] };
    await new Promise((r) => setTimeout(r, 200));
    return { ok: true };
  });
  await c.act("start-over", { dataset: { act: "start-over" } });
  assert.ok(calls.includes("AccountSyncRpc.startOver") && calls.includes("AccountSyncRpc.syncNow"));
  const labels = paints.filter((p) => p.progress?.shown).map((p) => p.progress.label);
  assert.ok(labels.includes("Starting sync over…"), labels.join(" | "));
  assert.ok(labels.includes("Syncing…"));
  assert.match(paints.find((p) => p.progress?.shown).html, /data-testid="sync-progress"/);
  assert.equal(paints[0].busy, true, "busy at once");
  assert.match(paints.at(-1).html, /data-testid="sync-notice"[^]*Sync started over/);
});
