// The Store's publisher name could not be changed anywhere (StoreRpc.setProfile
// had no caller). Settings › Online Accounts now shows it under the AppMage Account and saves it.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: undefined, document: { createElement: () => { let text = ""; return { set textContent(v) { text = String(v); }, get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); } }; } } });

const { default: StorePublisherNameCard } = await import("../src/client/components/panels/StorePublisherNameCard.js");

function card(status, rpcImpl = async () => status) {
  const calls = [];
  const panel = {
    log: { warn() {} }, t: (s, r) => String(s).replace(/\{(\w+)\}/g, (_, k) => r?.[k] ?? ""),
    shell: { rpc: async (m, p) => { calls.push([m, p]); return rpcImpl(m, p); } },
  };
  const c = new StorePublisherNameCard(panel);
  const host = { innerHTML: "", querySelector: () => null };
  return { c, host, calls };
}

test("signed out of the store: no card", async () => {
  const { c, host } = card({ ok: true, signedIn: false });
  await c.mount(host);
  assert.equal(host.innerHTML, "");
});

test("the placeholder name is shown as unset; saving sends the new name to the store", async () => {
  let status = { ok: true, signedIn: true, publisher: { publisherId: "u1", displayName: "Publisher" } };
  const { c, host, calls } = card(status, async (m, p) => {
    if (m === "AppStoreRpc.setPublisherName") status = { ...status, publisher: { ...status.publisher, displayName: p.displayName } };
    return status;
  });
  await c.mount(host);
  assert.match(host.innerHTML, /Your name in the Store/);
  assert.match(host.innerHTML, /until you set a name/);
  assert.match(host.innerHTML, /value=""/);
  assert.equal(await c.save("  Alex B "), true);
  assert.deepEqual(calls.at(-1), ["AppStoreRpc.setPublisherName", { displayName: "Alex B" }]);
  assert.match(host.innerHTML, /value="Alex B"/);
  assert.match(host.innerHTML, /Saved\. The Store shows Alex B on your apps\./);
});

test("a name too short is refused here, without a call", async () => {
  const { c, host, calls } = card({ ok: true, signedIn: true, publisher: { publisherId: "u1", displayName: "Alex" } });
  await c.mount(host);
  const n = calls.length;
  assert.equal(await c.save("x"), false);
  assert.equal(calls.length, n);
  assert.match(host.innerHTML, /2 to 60 characters/);
});
