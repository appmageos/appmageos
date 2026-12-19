// "will the publisher name not show up in the store?" The store sends a name
// with every listing, but App Center dropped it (the catalog's `publisher: {name}` became an
// object, never shown), and nothing could change the name the store took once from the account.
import test from "node:test";
import assert from "node:assert/strict";
import { storeRecord, publisherName } from "../src/server/services/app-center/StoreSource.js";
import { storePublisher } from "../../app-center/src/client/StoreViews.js";
import AppStoreService from "../src/server/services/AppStoreService.js";

const base = { id: "com.example.notes", name: "Notes", kind: "app" };

test("a store listing carries its publisher's name as text, from the catalog or the details", () => {
  assert.equal(storeRecord({ ...base, publisher: { name: "Alex B" } }).publisher, "Alex B");
  assert.equal(storeRecord({ ...base, publisher: "Merlyne" }).publisher, "Merlyne");
  assert.equal(storeRecord(base).publisher, "");
  assert.equal(publisherName({ name: "  Studio  " }), "Studio");
});

test("App Center names the publisher of a store listing; \"Publisher\" only when it has no name", () => {
  assert.equal(storePublisher(storeRecord({ ...base, publisher: { name: "Alex B" } })), "Alex B");
  assert.equal(storePublisher(storeRecord(base), (s) => `t:${s}`), "t:Publisher");
  assert.equal(storePublisher({ provider: "flatpak", publisher: "GNOME" }), "", "only store listings have a store publisher");
});

test("setting the publisher name goes to the store's profile and returns the new status", async () => {
  const calls = [];
  const svc = Object.create(AppStoreService.prototype);
  svc.portal = () => ({ rpc: async (method, params) => { calls.push([method, params]); return {}; } });
  svc.status = async () => ({ ok: true, signedIn: true, publisher: { displayName: "Alex B" } });
  const out = await svc.setPublisherName({ displayName: "  Alex B " });
  assert.deepEqual(calls, [["StoreRpc.setProfile", { displayName: "Alex B" }]]);
  assert.equal(out.publisher.displayName, "Alex B");
  await assert.rejects(svc.setPublisherName({ displayName: "x" }), (e) => e.code === "INVALID_INPUT");
  assert.equal(calls.length, 1);
});
