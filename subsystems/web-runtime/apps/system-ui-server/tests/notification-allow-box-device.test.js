// "<Box> wants the microphone" → Allow. Machines' service registers under its app id
//, so the short name failed with "Service is unavailable: MachinesService".
import test from "node:test";
import assert from "node:assert/strict";
import OSNotificationService from "../src/server/services/OSNotificationService.js";

test("Allow on a Box device notice reaches Machines by its app id", async () => {
  const calls = [];
  const self = { appServer: { getService: async name => {
    if (name !== "org.appmage.Machines::MachinesService") throw new Error("Service is unavailable: " + name);
    return { boxManager: { allowBoxDevice: async (boxId, device) => { calls.push([boxId, device]); return { taskId: "t" }; } } };
  } } };
  const params = { boxId: "0123abcd-0000-4000-8000-0123456789ab", device: "microphone" };
  assert.deepEqual(await OSNotificationService.prototype._callRpc.call(self, "MachinesComponentRpc.allowBoxDevice", params, "system"), { taskId: "t" });
  assert.deepEqual(calls, [[params.boxId, "microphone"]]);
});
