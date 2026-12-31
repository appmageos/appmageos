// The microphone test of Settings > Sound (settings/docs/panels/audio.md): it ends with the window that started it, a new
// one is not killed by the end of the last one, and one that can't run is not reported as running.
import { afterEach, expect, test } from "bun:test";
import Audio from "../src/server/helpers/os-config/Audio.js";

const running = [];
afterEach(() => { for (const audio of running.splice(0)) audio.micProcess?.kill("SIGKILL"); });

function helper(argv = ["sleep", "30"]) {
  const audio = Object.create(Audio.prototype), events = [];
  audio.service = { log: { debug() {}, warn() {}, error() {} }, appServer: { io: { emit: (...event) => events.push(event) } } };
  audio._refreshMicPrivacy = () => {};
  audio.runCmd = () => [argv[0], argv.slice(1)];
  running.push(audio);
  return { audio, events };
}
const alive = (proc) => proc.exitCode === null && proc.signalCode === null;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a test started again is not killed by the end of the one before", async () => {
  const { audio } = helper();
  await audio.startMicMonitoring({}, "a");
  const first = audio.micProcess;
  await audio.startMicMonitoring({}, "a");
  await wait(250);
  expect([alive(first), alive(audio.micProcess)]).toEqual([false, true]);
});

test("a window that closes ends its own test, not another window's", async () => {
  const { audio } = helper();
  await audio.startMicMonitoring({}, "a");
  const proc = audio.micProcess;
  audio.stopMicMonitoring("b");
  expect(audio.micProcess).toBe(proc);
  audio.stopMicMonitoring("a");
  await wait(200);
  expect([audio.micProcess, alive(proc)]).toEqual([null, false]);
});

test("a recorder that can't start is an error, and one that ends by itself is told", async () => {
  await expect(helper(["/nonexistent/recorder"]).audio.startMicMonitoring({}, "a")).rejects.toMatchObject({ code: "MIC_TEST_FAILED" });
  const { audio, events } = helper(["false"]);
  await audio.startMicMonitoring({}, "a");
  await wait(150);
  expect(events).toEqual([["MIC_LEVEL", { level: 0, ended: true }]]);
  expect(audio.micProcess).toBeNull();
});

test("the method ends the test when the connection that asked is gone", async () => {
  const { default: OSConfigurationRpc } = await import("../src/server/rpc/OSConfigurationRpc.js");
  const stopped = [], gone = [];
  const service = { startMicMonitoring: async () => ({ ok: true }), stopMicMonitoring: async (owner) => { stopped.push(owner); } };
  const rpc = Object.create(OSConfigurationRpc.prototype);
  Object.defineProperties(rpc, { appServer: { value: { getService: async () => service } }, socket: { value: { id: "s1", on: (event, run) => gone.push([event, run]) } } });
  expect(await rpc.startMicMonitoring()).toEqual({ ok: true });
  await rpc.startMicMonitoring(); // watched once per connection
  expect(gone.map(([event]) => event)).toEqual(["disconnect"]);
  gone[0][1]();
  expect(stopped).toEqual(["s1"]);
});
