import test from "node:test";
import assert from "node:assert/strict";
import { runSystemControlCommand } from "../src/server/helpers/system-control-command.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { childEnvironment } from "../../user-session-server/src/runtime-kit/index.js";

const source = await readFile(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
const body = /async setSystemControl\(\{ type, value, category \}\) \{([\s\S]*?)\n  \}\n\n  @rpcMethod/u.exec(source)?.[1];
assert.ok(body, "exercise the current production method body, not copied domain logic");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
// Anchored on the decorator's shape, not its description wording (which the Assistant work rewords).
const expression = /description: "(?:[^"\\]|\\.)*",\s*schema: ((?:(?!@rpcMethod)[\s\S])*?)\n  \}\)\n  async setSystemControl/u.exec(source)?.[1];
assert.ok(expression, "setSystemControl's @rpcMethod schema");
const schema = new Function("z", `return (${expression});`)(z);

test("owning RPC schema validates every system-control kind before side effects", () => {
  for (const type of ["volume", "micVolume", "brightness"]) {
    assert.ok(schema.safeParse({ type, value: 50 }).success);
    for (const value of [NaN, Infinity, -1, 151, "50", "50; owned-marker", {}, null]) assert.equal(schema.safeParse({ type, value }).success, false);
  }
  assert.equal(schema.safeParse({ type: "brightness", value: 101 }).success, false);
  for (const type of ["mute", "micMute", "wifi", "bluetooth", "airplane", "nightLight"]) {
    for (const value of [true, false]) assert.ok(schema.safeParse({ type, value }).success);
    for (const value of ["false", 0, null, {}]) assert.equal(schema.safeParse({ type, value }).success, false);
  }
  for (const value of ["balanced", "power-saver", "performance"]) assert.ok(schema.safeParse({ type: "powerMode", value }).success);
  assert.equal(schema.safeParse({ type: "powerMode", value: "unknown" }).success, false);
  for (const category of ["media", "notification", "communication", "voice"]) {
    assert.ok(schema.safeParse({ type: "categoryVolume", category, value: 40 }).success);
    assert.ok(schema.safeParse({ type: "categoryVolume", value: { category, value: 40 } }).success);
  }
  for (const payload of [{ value: 40 }, { category: "invalid", value: 40 }, { category: "media", value: 101 }]) assert.equal(schema.safeParse({ type: "categoryVolume", ...payload }).success, false);
});

test("actual system-control path does not publish or mutate audio cache on command failure", async () => {
  const audio = { categoryVolumes: { media: 70 }, mediaVolume: 0.7, getCategoryVolumes() { return this.categoryVolumes; } };
  const events = [];
  const services = { OSConfigurationService: { getSettings: async () => ({}) },
    OSProcessService: { buildUserCommand: ([file, ...args]) => ({ file, args, env: {} }) }, AudioEngineService: audio };
  const owner = { log: { info() {} }, appServer: { getService: async name => services[name],
    io: { emit: (...args) => events.push(args) }, eventManager: { emit: (...args) => events.push(args) } } };
  const invoke = new AsyncFunction("childEnvironment", "runSystemControlCommand", "payload", `let systemControlsCache; const { type, value, category } = payload; ${body}`);
  const failed = (command, options, publish) => runSystemControlCommand(command, options, publish, (_file, _args, _opts, done) => done(new Error("owned failure")));
  assert.equal(await invoke.call(owner, childEnvironment, failed, { type: "volume", value: 25 }), false);
  assert.equal(audio.categoryVolumes.media, 70);
  assert.equal(audio.mediaVolume, 0.7);
  assert.equal(events.length, 0);
  const succeeded = (command, options, publish) => runSystemControlCommand(command, options, publish, (_file, _args, _opts, done) => done(null));
  assert.equal(await invoke.call(owner, childEnvironment, succeeded, { type: "volume", value: 25 }), true);
  assert.equal(audio.categoryVolumes.media, 25);
  assert.equal(audio.mediaVolume, 0.25);
  assert.equal(events.length, 3);
});

test("failed system commands do not publish success or optimistic model changes", async () => {
  let published = 0;
  const execute = (_file, _args, _options, done) => done(new Error("owned failure"));
  assert.equal(await runSystemControlCommand(["owned"], {}, () => published++, execute), false);
  assert.equal(published, 0);
});
test("successful command acknowledgement waits for publication and propagates publication errors", async () => {
  const execute = (_file, _args, _options, done) => done(null);
  let published = false;
  assert.equal(await runSystemControlCommand(["owned"], {}, async () => { await Promise.resolve(); published = true; }, execute), true);
  assert.equal(published, true);
  await assert.rejects(runSystemControlCommand(["owned"], {}, () => { throw new Error("publish failed"); }, execute), /publish failed/);
});
