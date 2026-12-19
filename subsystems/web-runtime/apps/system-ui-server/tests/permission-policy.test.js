import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { PermissionPolicyStore } from "../src/server/ai/permissions/PermissionPolicyStore.js";
import { ThreadPermissionStore } from "../src/server/ai/permissions/ThreadPermissionStore.js";
import { GLOBAL_POLICY_DEFAULTS, PERMISSION_CATEGORIES } from "../src/server/ai/permissions/PermissionCategories.js";

async function tmpDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), "appmage-permtest-"));
}

test("PermissionPolicyStore.read returns the hard-coded defaults when no file exists yet", async () => {
  const store = new PermissionPolicyStore(await tmpDir());
  assert.deepEqual(await store.read(), GLOBAL_POLICY_DEFAULTS);
});

test("PermissionPolicyStore.write persists and merges with previous values", async () => {
  const store = new PermissionPolicyStore(await tmpDir());
  await store.write({ shell: "auto" });
  const after = await store.read();
  assert.equal(after.shell, "auto");
  assert.equal(after.fileWrite, "approval"); // untouched category keeps its default
});

test("PermissionPolicyStore ignores invalid values instead of corrupting state", async () => {
  const store = new PermissionPolicyStore(await tmpDir());
  await store.write({ shell: "not-a-real-value" });
  const current = await store.read();
  assert.equal(current.shell, "approval"); // unchanged
});

test("PermissionPolicyStore.read survives a corrupt/unparseable file by falling back to defaults", async () => {
  const dir = await tmpDir();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "permission-policy.json"), "{ not valid json");
  const store = new PermissionPolicyStore(dir);
  assert.deepEqual(await store.read(), GLOBAL_POLICY_DEFAULTS);
});

test("ThreadPermissionStore.getOverrides returns {} for a thread with no overrides yet", async () => {
  const store = new ThreadPermissionStore(await tmpDir());
  assert.deepEqual(await store.getOverrides("thread-1"), {});
});

test("ThreadPermissionStore.setOverride persists just that category, others stay unset", async () => {
  const store = new ThreadPermissionStore(await tmpDir());
  await store.setOverride("thread-1", "shell", "auto");
  assert.deepEqual(await store.getOverrides("thread-1"), { shell: "auto" });
});

test("ThreadPermissionStore.setOverride with null clears a previously-set override", async () => {
  const store = new ThreadPermissionStore(await tmpDir());
  await store.setOverride("thread-1", "shell", "auto");
  await store.setOverride("thread-1", "shell", null);
  assert.deepEqual(await store.getOverrides("thread-1"), {});
});

test("ThreadPermissionStore keeps different threads' overrides fully isolated", async () => {
  const store = new ThreadPermissionStore(await tmpDir());
  await store.setOverride("thread-a", "shell", "auto");
  await store.setOverride("thread-b", "fileDelete", "auto");
  assert.deepEqual(await store.getOverrides("thread-a"), { shell: "auto" });
  assert.deepEqual(await store.getOverrides("thread-b"), { fileDelete: "auto" });
});

test("ThreadPermissionStore.setOverride rejects an unknown category", async () => {
  const store = new ThreadPermissionStore(await tmpDir());
  await assert.rejects(async () => await store.setOverride("thread-1", "notACategory", "auto"));
});

test("ThreadPermissionStore.setOverride rejects an invalid value", async () => {
  const store = new ThreadPermissionStore(await tmpDir());
  await assert.rejects(async () => await store.setOverride("thread-1", "shell", "sometimes"));
});

test("global default + thread override merge exactly the way AIAgentService.resolvePermissionPolicy does", async () => {
  const globalStore = new PermissionPolicyStore(await tmpDir());
  const threadStore = new ThreadPermissionStore(await tmpDir());
  await threadStore.setOverride("t1", "fileDelete", "auto");
  const globalPolicy = await globalStore.read();
  const threadOverrides = await threadStore.getOverrides("t1");
  const resolved = { ...globalPolicy, ...threadOverrides };
  for (const category of PERMISSION_CATEGORIES) {
    if (category === "fileDelete") assert.equal(resolved[category], "auto");
    else assert.equal(resolved[category], GLOBAL_POLICY_DEFAULTS[category]);
  }
});

// Corpus run 1 (2026-12-05): "minimize the files window", "switch to dark mode" and
// "pause the video" each asked for approval, so 13 of 26 requests weren't done.
test("an everyday control runs without asking; other local writes still ask; a denying profile still refuses", async () => {
  const { decidePermission } = await import("../src/server/ai/permissions/PermissionEngine.js");
  const { BUILT_IN_PROFILES } = await import("../src/server/ai/permissions/PermissionProfiles.js");
  const profile = (id) => BUILT_IN_PROFILES.find((p) => p.id === id);
  const decide = (operationRisk, id = "default") => decidePermission({ toolName: "os_rpc_call", args: { method: "DesktopWindowRpc.windowAction" },
    operationRisk, policy: { mode: "assisted", profile: profile(id) }, categoryOf: { os_rpc_call: "osCfg" } }).decision;
  assert.equal(decide({ risk: "local-write", everyday: true }), "allow");
  assert.equal(decide({ risk: "local-write" }), "ask");
  assert.equal(decide({ risk: "local-write", everyday: true }, "read-only"), "deny");
  assert.equal(decide({ risk: "outward", everyday: true }), "ask", "everyday never covers sending");
});
