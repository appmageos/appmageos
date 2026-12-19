import test from "node:test";
import assert from "node:assert/strict";
import { profileLabel } from "../src/client/components/agentControls.js";

test("the default profile is marked once", () => {
  assert.equal(profileLabel({ id: "default", name: "Default" }, "default"), "Default");
  assert.equal(profileLabel({ id: "work", name: "Work" }, "work"), "Work (default)");
  assert.equal(profileLabel({ id: "work", name: "Work" }, "default"), "Work");
});
