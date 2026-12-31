// A fact that decides a page (a Wi-Fi adapter) changes while Settings is open: Settings is told at once,
// also without any network, when the internet state can't change first.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import AvailabilityService from "../src/server/services/AvailabilityService.js";
import PlatformCapabilityService from "../src/server/services/PlatformCapabilityService.js";

const state = (generation, adapter) => ({
  schemaVersion: 1, generation, observedAt: generation, static: { capabilities: {} },
  operational: { "network.wifiAdapter": { state: adapter } },
  connectivity: { state: "unavailable", reason: "no-link", since: 1, generation: 1 },
});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("an open Settings hears that a Wi-Fi adapter was plugged in and taken out", async () => {
  const local = new EventEmitter(), sent = [];
  const events = { local, emit: (name, data) => { sent.push([name, data]); local.emit(name, data); } };
  const app = { eventManager: events, getEventManager: () => events, io: { emit: (name) => sent.push([name]) } };
  const platform = new PlatformCapabilityService(app, {});
  platform._watch = () => {};
  platform.invoke = async () => state(1, "unavailable");
  await platform.initialize();
  app.getService = async () => platform;
  const availability = new AvailabilityService(app, {});
  await availability.initialize();
  platform._acceptState(state(1, "unavailable"));
  assert.ok((await availability.list()).unavailable.some((one) => one.id === "network.wifiAdapter" && one.action.panel === "network"));

  await pause(200); // the first state's own events are over
  const answers = () => sent.filter(([name]) => name === "availability-changed").map(([, data]) => data);
  const heard = async (generation, adapter, { expected = 1 } = {}) => {
    sent.length = 0;
    platform._acceptState(state(generation, adapter));
    for (let i = 0; answers().length < expected && i < 100; i++) await pause(50);
    await pause(200); // one too many would come now
    return answers();
  };
  const [plugged, ...more] = await heard(2, "available");
  assert.ok(plugged, "nothing was sent");
  assert.equal(more.length, 0);
  assert.ok(!plugged.unavailable.some((one) => one.id === "network.wifiAdapter"));
  assert.equal((await heard(3, "available", { expected: 0 })).length, 0, "the same answer is not sent again");
  assert.equal((await heard(4, "unavailable")).length, 1);
  await availability.destroy();
  assert.equal(local.listenerCount("platform-leaves-changed") + local.listenerCount("connectivity-changed"), 0);
});
