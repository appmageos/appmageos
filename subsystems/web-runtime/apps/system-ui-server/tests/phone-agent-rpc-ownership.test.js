import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const root = new URL("../../../../../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");

test("Phone and Settings derive shared Account/VoIP RPC ownership without weakening agent-media permission", async () => {
  const rpc = (await agentSource("rpc"));
  const apps = (await agentSource("apps"));
  for (const methodId of ["AccountRpc.getDefaults", "VoipRpc.getCall", "VoipRpc.dial"]) {
    const method = rpc.methods.find(item => item.id === methodId);
    assert.deepEqual(method?.ownerApps, ["org.appmage.Phone", "org.appmage.Settings"]);
    for (const appId of method.ownerApps) {
      assert.ok(apps.apps.find(app => app.id === appId)?.rpc.includes(methodId));
    }
  }
  const attach = rpc.methods.find(item => item.id === "VoipRpc.attachAgent");
  // The agent-media bridge is system-only (never grantable to an installed app).
  assert.equal(attach?.permission, "system-only");
});
