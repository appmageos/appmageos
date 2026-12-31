// Machines creates system containers and virtual machines through one method. Incus refuses a container
// that carries a firmware setting ("Unknown configuration key: security.secureboot"), and the stored
// record of every component has those fields.
import test from "node:test";
import assert from "node:assert/strict";
import { IncusProvider } from "../src/server/services/machines/providers/IncusProvider.js";

async function created(runtimeType, security) {
  const provider = new IncusProvider();
  let payload;
  provider._request = async (method, path, body) => { if (method === "POST") payload = body; return {}; };
  provider.resolveImageSource = async () => ({ type: "image", alias: "test" });
  provider.ownContainerImage = async () => null;
  provider.getInstance = async () => ({});
  provider.graphicsConfigurator = { configureVmGraphics: async (config, devices) => ({ config, devices }) };
  await provider.createInstance({ name: "one", runtimeType, source: { type: "local", alias: "test" }, security });
  return payload;
}

test("a system container gets no firmware setting and no TPM; nesting stays", async () => {
  for (const secureboot of [false, true]) {
    const { type, config, devices } = await created("incus-container", { secureboot, tpm: true, nesting: true });
    assert.equal(type, "container");
    assert.deepEqual(config, { "security.nesting": "true" });
    assert.deepEqual(devices, {});
  }
});

test("a virtual machine keeps them", async () => {
  const { type, config, devices } = await created("incus-vm", { secureboot: true, tpm: true });
  assert.equal(type, "virtual-machine");
  assert.equal(config["security.secureboot"], "true");
  assert.deepEqual(devices.vtpm, { type: "tpm" });
});
