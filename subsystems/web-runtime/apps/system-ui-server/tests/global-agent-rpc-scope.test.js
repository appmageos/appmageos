import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const root = new URL("../../../../../", import.meta.url);
const read = relative => readFile(new URL(relative, root), "utf8");

test("core OS/Experience discovery has explicit global scope without inventing built-in apps", async () => {
  const rpc = (await agentSource("rpc"));
  const apps = (await agentSource("apps"));
  for (const id of [
    "ProjectsRpc.capabilities", "UiControllerRpc.surfaces",
    "ExperienceRuntimeRpc.getCapabilities", "UpdateRpc.getStatus",
    "OSConfigurationRpc.getSettings"
  ]) {
    const method = rpc.methods.find(item => item.id === id);
    assert.equal(method?.agentScope, "global", `${id} needs explicit OS scope`);
  }
  const experience = rpc.methods.find(item => item.id === "ExperienceRuntimeRpc.getCapabilities");
  assert.deepEqual(experience.ownerApps, []);
  assert.equal(apps.apps.some(app => app.id.startsWith("experience.")), false);
  for (const id of ["UpdateRpc.getStatus", "OSConfigurationRpc.getSettings"]) {
    assert.deepEqual(rpc.methods.find(item => item.id === id).ownerApps, ["org.appmage.Settings"]);
    assert.ok(apps.apps.find(app => app.id === "org.appmage.Settings")?.rpc.includes(id));
  }
});
