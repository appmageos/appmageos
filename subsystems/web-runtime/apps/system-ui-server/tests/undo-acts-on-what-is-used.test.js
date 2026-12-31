// "Undo" puts back the value that is in use, for every group that Recent changes lists, and says so only after reading it back.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import { SETTINGS_THAT_LOOSEN, UserAiSettingsStore } from "../src/server/ai/UserAiSettingsStore.js";
import { recordableGroup } from "../src/server/helpers/settings-history.js";
import { SETTINGS_OWNERS } from "../src/server/helpers/settings-owners.js";

const user = { username: "u", uid: 1000 }, quiet = { info() {}, warn() {}, error() {}, debug() {} };
const root = path.resolve(import.meta.dirname, "..");

async function computer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "undo-")), configDir = path.join(dir, "config");
  await mkdir(configDir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const services = {}, appServer = { io: { emit() {} }, getService: async (name) => services[name] };
  const identity = { requireCurrentUser: () => user, getCurrentUser: () => user };
  const config = Object.assign(Object.create(OSConfigurationService.prototype), { appServer, systemConfigDir: path.join(root, "src/server/defaults"), settingsCache: new Map(), log: quiet, identity,
    getCurrentUserConfigDir: () => configDir, chownToUser() {}, watchSettingsFile() {}, announceSettings() {}, ownRevisions: new Map(), applySettings: async () => ({ outcome: {}, finished: Promise.resolve({}) }),
    getGreeterSettings: async () => null, saveGreeterSettings: async () => {} });
  const settingsStore = new UserAiSettingsStore(appServer, config, identity);
  settingsStore.deviceSettingsFile = path.join(dir, "device.json");
  services.AIAgentService = Object.assign(Object.create(AIAgentService.prototype), { appServer, osConfig: config, identity, settingsStore, log: quiet });
  return { config, agent: services.AIAgentService, read: async () => JSON.parse(JSON.stringify(await settingsStore.read(user))) };
}
/** Two quick saves of the same setting are one change; another one between them keeps them apart. */
let count = 0;
const between = (agent) => agent.saveAgentSettings({ systemPrompt: `Text ${count += 1}` }, { user });
const latest = async (config) => (await config.listSettingsChanges({ limit: 1 }, user)).changes[0];

test("every group is put back where it is used", async (t) => {
  const { config, agent, read } = await computer(t);
  const groups = (await readdir(config.systemConfigDir)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).filter(recordableGroup);
  assert.ok(groups.length > 10, String(groups));
  for (const group of groups.filter((name) => !SETTINGS_OWNERS[name])) {
    const before = await config.getSettings(group, user);
    await config.saveSettings(group, { ...before, undoProbe: "one" }, user);
    await config.saveSettings(group, { ...await config.getSettings(group, user), undoProbe: "two", ofTheSecond: true }, user);
    const undone = await config.undoSettingsChange({ id: (await latest(config)).id }, user);
    assert.deepEqual([undone.ok, undone.verified], [true, true], group);
    const { undoProbe, ofTheSecond } = await config.getSettings(group, user);
    assert.deepEqual([undoProbe, ofTheSecond], ["one", undefined], group);
  }

  for (const [key, first, second] of [["name", "Spark", "Nova"], ["crossConversationMemory", true, false], ["routing", { chat: { mode: "auto" } }, { chat: { mode: "fixed", provider: "anthropic", model: "m" } }], ["avatar", { enabled: true, size: "small" }, { enabled: false, size: "small" }]]) {
    await agent.saveAgentSettings({ [key]: first }, { user });
    const wanted = (await read())[key];
    await between(agent);
    await agent.saveAgentSettings({ [key]: second }, { user });
    assert.notDeepEqual((await read())[key], wanted);
    const { id } = await latest(config);
    const undone = await config.undoSettingsChange({ id }, user);
    assert.deepEqual([undone.ok, undone.verified], [true, true], `${key} ${JSON.stringify(undone)}`);
    assert.deepEqual((await read())[key], wanted, `the Assistant uses it: ${key}`);
    assert.equal((await config.undoSettingsChange({ id }, user)).code, "ALREADY_UNDONE", key);
  }
});

test("what an owner did not take is not called done", async (t) => {
  const { config, agent, read } = await computer(t);
  await agent.saveAgentSettings({ name: "Spark" }, { user });
  await between(agent);
  await agent.saveAgentSettings({ name: "Nova" }, { user });
  const { id } = await latest(config);
  agent.saveAgentSettings = async () => ({});
  assert.equal((await config.undoSettingsChange({ id }, user)).ok, false);
  assert.equal((await read()).name, "Nova");
});

test("an undo never loosens what the Assistant may do without asking", async (t) => {
  const loose = { autoReviewer: { provider: "anthropic", model: "m" }, creationReview: false, privileged: { askEveryTime: false } }, strict = { autoReviewer: null, creationReview: true, privileged: { askEveryTime: true } };
  assert.deepEqual(Object.keys(loose), Object.keys(SETTINGS_THAT_LOOSEN));
  for (const key of Object.keys(loose)) {
    const { config, agent, read } = await computer(t);
    await agent.saveAgentSettings({ [key]: loose[key] }, { user });
    await between(agent);
    await agent.saveAgentSettings({ [key]: strict[key], name: "Nova" }, { user });
    const now = (await read())[key];
    const { id } = await latest(config);
    const undone = await config.undoSettingsChange({ id }, user);
    assert.deepEqual((await read())[key], now, key);
    assert.equal(undone.ok, true, "the name goes back");
    assert.ok(undone.skipped.some((one) => one.key === key), key);
    await agent.saveAgentSettings({ [key]: loose[key] }, { user });
    await between(agent);
    await agent.saveAgentSettings({ [key]: strict[key] }, { user });
    const alone = await config.undoSettingsChange({ id: (await latest(config)).id }, user);
    assert.deepEqual([alone.ok, alone.code], [false, "PERSON_ONLY"], key);
    assert.deepEqual((await read())[key], now, key);
  }
});

test("a service that keeps settings in a file of its own and mirrors them into a group is named as the owner", () => {
  const files = execFileSync("git", ["ls-files", "src/server"], { cwd: root, encoding: "utf8" }).split("\n").filter((name) => name.endsWith(".js"));
  assert.ok(files.length > 100);
  return Promise.all(files.map(async (name) => {
    const text = await readFile(path.join(root, name), "utf8").catch(() => "");
    if (!/settingsStore\??\.write\(/u.test(text)) return;
    for (const [, group] of text.matchAll(/saveSettings(?:\?\.)?\("([a-z-]+)"/gu)) assert.ok(SETTINGS_OWNERS[group], `${name}: "${group}" is kept by a store of its own; name it in SETTINGS_OWNERS`);
  }));
});
