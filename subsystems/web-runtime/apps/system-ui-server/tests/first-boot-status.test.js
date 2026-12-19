// The login screen learns a failed first-boot setup as a code, never file contents.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readFirstBootStatus } from "../src/server/helpers/first-boot-status.js";
import publicRole from "../src/server/roles/public.js";

test("first-boot status reads appmage-firstboot's record, then provisioning's, and only returns safe codes", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "firstboot-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const firstbootPath = path.join(dir, "firstboot-status.json"), planFailedPath = path.join(dir, "plan-failed.json");
  const read = () => readFirstBootStatus({ firstbootPath, planFailedPath });
  assert.deepEqual(await read(), { state: "ok" });
  await writeFile(planFailedPath, JSON.stringify({ failedAt: "2026-12-16T00:00:00Z", code: "plan-apply-failed" }));
  assert.deepEqual(await read(), { state: "failed", source: "provisioning", code: "plan-apply-failed" });
  await writeFile(firstbootPath, JSON.stringify({ state: "failed", code: "storage-timeout", at: 1 }));
  assert.deepEqual(await read(), { state: "failed", source: "firstboot", code: "storage-timeout" });
  await writeFile(firstbootPath, JSON.stringify({ state: "failed", code: "/dev/sda1: <b>boom</b>", at: 1 }));
  assert.deepEqual(await read(), { state: "failed", source: "firstboot", code: "unknown" });
  await writeFile(firstbootPath, "not json");
  assert.equal((await read()).source, "provisioning");
});

test("the login screen (public role) may ask for the first-boot status", () => {
  assert.ok(publicRole.permissions.rpc.includes("OSConfigurationRpc.getFirstBootStatus"));
});
