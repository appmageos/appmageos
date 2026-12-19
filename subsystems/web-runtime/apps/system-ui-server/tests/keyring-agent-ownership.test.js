import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";


test("shared Keyring RPC derives Browser and Wallet ownership without duplicating the registry", async () => {
  const rpc = (await agentSource("rpc"));
  const apps = (await agentSource("apps"));
  const method = rpc.methods.find(entry => entry.id === "KeyringRpc.getSecrets");
  assert.ok(method);
  assert.deepEqual(method.ownerApps, ["org.appmage.Browser", "org.appmage.Wallet"]);
  for (const appId of method.ownerApps) {
    const app = apps.apps.find(entry => entry.id === appId);
    assert.ok(app, `generated built-in registry must contain ${appId}`);
    assert.ok(app.rpc.includes("KeyringRpc.getSecrets"), `${appId} must reference the shared method`);
  }
});
