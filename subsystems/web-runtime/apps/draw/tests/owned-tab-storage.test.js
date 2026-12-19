import test from "node:test";
import assert from "node:assert/strict";
import { restoreOwnedTabStorage } from "../../../../../scripts/test/owned-tab-storage.mjs";

function store(value) {
  const data = new Map([["tabs", value], ["other", "untouched"]]);
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
}
test("owned tab cleanup preserves exact original bytes, absence, other keys and repeat calls", () => {
  const before = ' { "tabs" : [{"path":"/home/user/private.txt"}] } ';
  const storage = store("owned");
  assert.equal(restoreOwnedTabStorage(storage, { key: "tabs", before, ownedValue: "owned" }).restored, true);
  assert.equal(storage.getItem("tabs"), before);
  assert.equal(restoreOwnedTabStorage(storage, { key: "tabs", before, ownedValue: "owned" }).unchanged, true);
  assert.equal(storage.getItem("other"), "untouched");
  const missing = store("owned");
  restoreOwnedTabStorage(missing, { key: "tabs", before: null, ownedValue: "owned" });
  assert.equal(missing.data.has("tabs"), false);
});
test("owned tab cleanup refuses concurrent/invalid changes without overwriting them", () => {
  const storage = store("another actor");
  assert.throws(() => restoreOwnedTabStorage(storage, { key: "tabs", before: "original", ownedValue: "owned" }), /OWNED_STATE_CHANGED/);
  assert.equal(storage.getItem("tabs"), "another actor");
  assert.throws(() => restoreOwnedTabStorage(storage, { key: "tabs", before: {}, ownedValue: "owned" }), /INVALID_STORAGE_FIXTURE/);
});
