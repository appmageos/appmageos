// A Box with a network starts only after its network program was seen running with a group number that the firewall's
// rules for Boxes cover (firewall-and-supernet-routing-policy.md, "Guests of this computer").
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkRunning, NOT_STARTED, NOT_USED, startGuarded } from "../src/server/services/machines/boxes/BoxNetwork.js";
import { BoxManager } from "../src/server/services/machines/boxes/BoxManager.js";
import { LinuxBox } from "../src/server/services/machines/boxes/LinuxBox.js";

const NETWORK = "/run/user/1000/netns/netns-1";
const four = group => `${group}\t${group}\t${group}\t${group}`;

async function computer(t, { group = four(100000), rules = "65536\n", namespace = NETWORK, state = "created", fails, wrapper = 0o755 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "box-network-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [pid, args, groups] of [["12", ["sleep", "1"], four(1000)], ["34", ["/usr/bin/pasta", "--config-net", "--netns", namespace, "-t", "none"], group]]) {
    await mkdir(path.join(root, "proc", pid), { recursive: true });
    await writeFile(path.join(root, "proc", pid, "cmdline"), args.join("\0") + "\0");
    await writeFile(path.join(root, "proc", pid, "status"), `Name:\tpasta\nUid:\t${four(1000)}\nGid:\t${groups}\n`);
  }
  if (wrapper) await writeFile(path.join(root, "pasta"), "", { mode: wrapper });
  if (rules !== null) await writeFile(path.join(root, "from"), rules);
  const calls = [];
  const run = async args => {
    calls.push(args[0]);
    if (args[0] === fails) throw new Error(fails + " failed");
    if (args[0] !== "container") return { stdout: "" };
    return { stdout: (args[3].includes("SandboxKey") ? NETWORK : state) + "\n" };
  };
  const places = { proc: path.join(root, "proc"), rules: path.join(root, "from") };
  return { calls, start: (online = true) => startGuarded(run, "a", { online, ...places, folder: root }), check: (online = true) => checkRunning(run, "a", { online, ...places }) };
}

test("a Box starts after its network program was checked", async t => {
  const { calls, start } = await computer(t);
  await start();
  assert.deepEqual(calls, ["container", "init", "container", "start"]);
});

test("a Box without a network needs none of it", async t => {
  const { calls, start } = await computer(t, { rules: null, wrapper: 0 });
  await start(false);
  assert.deepEqual(calls, ["start"]);
});

test("a start that was cut off half way is cleared first", async t => {
  const { calls, start } = await computer(t, { state: "initialized" });
  await start();
  assert.deepEqual(calls, ["container", "stop", "init", "container", "start"]);
});

for (const [name, options] of Object.entries({
  "runs with the person's own group": { group: four(1000) },
  "kept the person's group somewhere": { group: "100000\t100000\t1000\t100000" },
  "is not there": { namespace: "/run/user/1000/netns/netns-10" },
  "has no rules in the firewall": { rules: null },
  "has an empty answer from the firewall": { rules: "\n" },
})) {
  test(`nothing of a Box runs when its network program ${name}`, async t => {
    const { calls, start } = await computer(t, options);
    await assert.rejects(start());
    assert.ok(!calls.includes("start"));
    assert.equal(calls.at(-1), "stop", "what init made is cleared");
  });
}

test("a Box that runs already is used only when its network program is covered, and is never ended for it", async t => {
  await (await computer(t)).check();
  await (await computer(t, { group: four(1000), rules: null })).check(false);
  for (const options of [{ group: four(1000) }, { namespace: "/run/user/1000/netns/other" }, { rules: null }]) {
    const { calls, check } = await computer(t, options);
    await assert.rejects(check(), { code: "BOX_NETWORK_UNGUARDED" });
    assert.deepEqual(calls, ["container"]);
  }
  const engine = new LinuxBox({ guard: { rules: "/nonexistent" }, run: async () => ({ stdout: NETWORK }) });
  engine.desktopService = async () => assert.fail("nothing of it is used");
  const box = { id: "11111111-1111-4111-8111-111111111111", profile: "ubuntu", network: true };
  await assert.rejects(engine.startContainer(box, { id: "c".repeat(64), running: true }, async () => {}), { code: "BOX_NETWORK_UNGUARDED" });
});

test("a person reads what to do in the language of the desktop, and the log keeps the reason", async t => {
  const folder = new URL("../../system-ui-server/src/client/i18n/", import.meta.url);
  const words = {};
  for (const name of (await readdir(folder)).filter(file => /^[a-z]{2}\.json$/u.test(file))) words[name.slice(0, 2)] = JSON.parse(await readFile(new URL(name, folder), "utf8"));
  assert.deepEqual(Object.keys(words).sort(), ["ar", "en", "es", "hi", "ta"]);
  for (const [language, texts] of Object.entries(words)) for (const text of [NOT_STARTED, NOT_USED]) {
    assert.ok(texts[text], `${language}: ${text}`);
    assert.equal(texts[text] === text, language === "en", `${language}: ${text}`);
  }
  await assert.rejects((await computer(t, { group: four(1000) })).start(), { message: NOT_STARTED });
  await assert.rejects((await computer(t, { wrapper: 0 })).start(), { message: NOT_STARTED });
  await assert.rejects((await computer(t, { group: "100000\t100000\t1000\t100000" })).check(), { message: NOT_USED });

  const updates = [], logged = [];
  const manager = Object.assign(Object.create(BoxManager.prototype), { admissions: new Map(),
    machines: { log: { warn: (...line) => logged.push(line), error: assert.fail }, appServer: { getService: async () => ({ getSettings: async () => ({ language: "es" }) }) },
      taskRunner: { createTask: () => ({ id: "1", status: "running" }), updateTask: (_task, update) => updates.push(update), broadcastTasks() {} } },
    action: async () => { throw Object.assign(new Error(NOT_USED, { cause: "why" }), { code: "BOX_NETWORK_UNGUARDED" }); } });
  await manager.queue("start", { name: "ubuntu" });
  for (let i = 0; i < 100 && !updates.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates[0].error, words.es[NOT_USED]);
  assert.equal(updates[0].message, words.es[NOT_USED]);
  assert.equal(logged[0][1].cause, "why");
});

test("a missing program and a failed init start nothing", async t => {
  const missing = await computer(t, { wrapper: 0 });
  await assert.rejects(missing.start(), { code: "BOX_NETWORK_UNGUARDED" });
  assert.deepEqual(missing.calls, []);
  const failed = await computer(t, { fails: "init" });
  await assert.rejects(failed.start(), /init failed/);
  assert.deepEqual(failed.calls, ["container", "init", "stop"]);
});

test("Boxes and the worker that installs their programs both start this way", async t => {
  const id = "c".repeat(64);
  for (const online of [true, false]) {
    const calls = [];
    const engine = new LinuxBox({ guard: { folder: "/nonexistent" }, run: async args => { calls.push(args[0]); return { stdout: id }; } });
    engine.clearInstaller = async () => {};
    engine.inspect = async () => ({ running: calls.includes("start") });
    const box = { id: "11111111-1111-4111-8111-111111111111", profile: "ubuntu", network: online };
    const container = () => engine.startContainer(box, { id, running: false }, async () => {});
    const installer = () => engine.withInstaller(box, online ? engine.networkArgs(box) : ["--network=none"], async () => "done");
    for (const start of [container, installer]) {
      if (online) await assert.rejects(start(), { code: "BOX_NETWORK_UNGUARDED" });
      else await start();
      assert.equal(calls.includes("start"), !online);
    }
  }
});
