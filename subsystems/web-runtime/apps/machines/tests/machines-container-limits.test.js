// "Apply Hardware" on an app container (docs/usage.md, "Hardware and allocations"): the engine is asked in the shape it reads.
// Podman 6 refuses numbers where it expects objects with 400, and the container kept its old limits.
import { test, expect } from "bun:test";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";

const MB = 1024 ** 2;
const asked = async (work) => {
  const sent = [];
  class Recorder extends PodmanProvider {
    constructor() { super({ socketPath: "/nonexistent" }); }
    async ensureImage() {}
    async _request(method, url, body) { sent.push({ method, url, body }); return {}; }
  }
  await work(new Recorder());
  return sent;
};

test("less memory and processor go to the engine as limits it can read", async () => {
  const [{ method, url, body }] = await asked((podman) => podman.updateInstanceResources("box", { cpuCores: 1, memoryBytes: 512 * MB }));
  expect([method, url]).toEqual(["POST", "/v4.0.0/libpod/containers/box/update"]);
  expect(body).toEqual({ memory: { limit: 512 * MB, swap: 1024 * MB }, cpu: { quota: 100_000, period: 100_000 } });
});

test("only what is changed is sent", async () => {
  const sent = await asked(async (podman) => {
    await podman.updateInstanceResources("box", { cpuCores: 1.5 });
    await podman.updateInstanceResources("box", { memoryBytes: 256 * MB });
  });
  expect(sent.map(({ body }) => body)).toEqual([{ cpu: { quota: 150_000, period: 100_000 } }, { memory: { limit: 256 * MB, swap: 512 * MB } }]);
});
