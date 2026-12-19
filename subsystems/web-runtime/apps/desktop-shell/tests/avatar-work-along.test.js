// The avatar steps out while the Assistant works along in arranged windows.
import test from "node:test";
import assert from "node:assert/strict";
import { avatarStepForLayout } from "../src/client/components/avatar/avatarWorkAlong.js";

test("arranging windows sends the avatar out once; restore brings it back", () => {
  assert.equal(avatarStepForLayout({ layout: "side-by-side", placed: ["org.appmage.Office"] }), "step-out");
  assert.equal(avatarStepForLayout({ layout: "app-focus", placed: ["org.appmage.Studio"] }), "step-out");
  assert.equal(avatarStepForLayout({ layout: "split", placed: ["a", "b"] }, { steppedOut: true }), null);
  assert.equal(avatarStepForLayout({ layout: "restore", placed: [] }, { steppedOut: true }), "return");
  assert.equal(avatarStepForLayout({ layout: "restore", placed: [] }), null, "never shows an avatar the user hid");
  assert.equal(avatarStepForLayout({ layout: "side-by-side", placed: [] }), null, "nothing moved, nothing to clear");
});
