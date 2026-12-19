import test from "node:test";
import assert from "node:assert/strict";
import { withReleasedBrowserProfile } from "../src/server/BrowserProfileRemoval.js";

const id = "4cdfdbe6-6164-4a48-89dd-b503e792ac7e";
function fixture(releaseAt) {
  let elapsed = 0;
  const removals = [];
  const options = {
    now: () => elapsed,
    sleep: async ms => { elapsed += ms; },
    isBusy: async target => { assert.equal(target, id); return elapsed < releaseAt; },
    remove: async target => { removals.push([target, elapsed]); }
  };
  return { options, removals, elapsed: () => elapsed };
}

test("a delayed WebKit release defers removal beyond the old ten-second cutoff", async () => {
  const { options, removals } = fixture(75000);
  await withReleasedBrowserProfile(id, options);
  assert.deepEqual(removals, [[id, 75000]]);
});

test("a busy profile times out explicitly without invoking removal", async () => {
  const { options, removals, elapsed } = fixture(Infinity);
  await assert.rejects(withReleasedBrowserProfile(id, { ...options, timeoutMs: 1120 }), { code: "PROFILE_BUSY" });
  assert.equal(elapsed(), 1120);
  assert.deepEqual(removals, []);
});

test("unknown occupancy, invalid ids and Default never permit removal", async () => {
  const { options, removals } = fixture(0);
  for (const invalid of ["default", "../", null]) await assert.rejects(withReleasedBrowserProfile(invalid, options));
  await assert.rejects(withReleasedBrowserProfile(id, { ...options, isBusy: async () => undefined }));
  await assert.rejects(withReleasedBrowserProfile(id, { ...options, isBusy: async () => { throw Error("unknown"); } }));
  assert.deepEqual(removals, []);
});

test("a stalled native probe cannot stall deletion forever or authorize a late removal", async () => {
  const { options, removals } = fixture(0);
  let finish;
  const probe = new Promise(resolve => { finish = resolve; });
  await assert.rejects(withReleasedBrowserProfile(id, { ...options, isBusy: () => probe, timeoutMs: 20 }), { code: "PROFILE_BUSY" });
  finish(false);
  await Promise.resolve();
  assert.deepEqual(removals, []);
});
