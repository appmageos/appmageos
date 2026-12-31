// Deleting an account: the data is kept unless `erase` is exactly true, and only a person can ask
// for it to be erased (user-home-persistence.md, "When an account is deleted").
import test from "node:test";
import assert from "node:assert/strict";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function setUp({ elevated = true, answer = { data: "kept" } } = {}) {
  const { default: SystemRpc } = await import("../src/server/rpc/SystemRpc.js.transpiled.mjs");
  const { default: DiskRpc } = await import("../src/server/rpc/DiskRpc.js.transpiled.mjs");
  const { default: HomedUserService } = await import("../src/server/services/HomedUserService.js");
  const { default: DiskService } = await import("../src/server/services/DiskService.js");
  const root = [];
  const services = {
    OSElevationService: { verifyElevationToken: token => elevated && token === "token" },
    Root1ClientService: { async run(args, options) { root.push({ args, options }); return answer; } },
  };
  const appServer = { getService: async name => { if (!services[name]) throw new Error(`no ${name}`); return services[name]; } };
  const make = (Type) => Object.assign(Object.create(Type.prototype), { appServer, appId: "org.appmage.Settings" });
  for (const [name, Type] of [["HomedUserService", HomedUserService], ["DiskService", DiskService]]) {
    services[name] = make(Type);
    Object.defineProperty(services[name], "log", { value: quiet });
  }
  return { system: make(SystemRpc), disk: make(DiskRpc), homed: services.HomedUserService, root, SystemRpc, DiskRpc };
}

const sent = ({ root }) => root.map(call => [...call.args.slice(0, 3), JSON.parse(call.args[3])]);

test("missing means keep; only true erases", async () => {
  const env = await setUp();
  await env.system.deleteUser({ username: "dee" }, { elevationToken: "token" });
  await env.system.deleteUser({ username: "dee", erase: false }, { elevationToken: "token" });
  await env.system.deleteUser({ username: "dee", erase: "true" }, { elevationToken: "token" });
  await env.system.deleteUser({ username: "dee", erase: true }, { elevationToken: "token" });
  assert.deepEqual(sent(env).map(call => call[3]), [{ erase: false }, { erase: false }, { erase: false }, { erase: true }]);
  assert.deepEqual(sent(env)[0].slice(0, 3), ["user-manage", "remove", "dee"]);
  assert.ok(env.root[0].options.timeout > 180_000, "stopping programs and drives may take longer than other calls");
});

test("the Assistant and automations cannot erase, whatever token they hold", async () => {
  const env = await setUp();
  const erase = { username: "dee", erase: true };
  await assert.rejects(runAsAgent(() => env.system.deleteUser(erase, { elevationToken: "token" })), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => env.system.deleteUser(erase, { elevationToken: "token" }), "automation"), { code: "HUMAN_ONLY" });
  await assert.rejects(env.system.deleteUser(erase, { elevationToken: "token", actor: "assistant" }), { code: "HUMAN_ONLY" });
  assert.equal(env.root.length, 0);
});

test("root's refusal to lose the last administrator arrives with its code and in plain words, on every way", async () => {
  const env = await setUp(), refused = (reason) => Object.assign(new Error("User operation failed: Root1's text"), { type: `org.appmage.Root1.Error.${reason}` });
  env.homed.appServer = { getService: async () => ({ run: async () => { throw refused("LastAdministrator"); } }) };
  for (const change of [() => env.homed.updatePrivileges("dee", false), () => env.homed.updateMembership("dee", "wheel", false), () => env.homed.remove("dee", {})]) {
    await assert.rejects(change(), { code: "LAST_ADMINISTRATOR", message: /at least one administrator who can sign in\. Make another person/ });
  }
  env.homed.appServer = { getService: async () => ({ run: async () => { throw refused("ChangeNotConfirmed"); } }) };
  await assert.rejects(env.homed.updatePassword("dee", "new one"), { code: "CHANGE_NOT_CONFIRMED", message: /not confirmed yet/ });
  env.homed.appServer = { getService: async () => ({ run: async () => { throw new Error("User operation failed: something else"); } }) };
  await assert.rejects(env.homed.updatePrivileges("dee", false), /something else/);
});

test("the disk use homed reports for this computer reaches the list of people", async (t) => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const bin = await mkdtemp(`${tmpdir()}/homed-`), path = process.env.PATH;
  t.after(async () => { process.env.PATH = path; await rm(bin, { recursive: true, force: true }); });
  const record = { userName: "dee", memberOf: ["users"], storage: "subvolume", status: { "0123456789abcdef0123456789abcdef": { state: "active", diskUsage: 5368709120 } } };
  await writeFile(`${bin}/getent`, "#!/bin/sh\necho 'dee:x:60100:60100:Dee:/home/dee:/bin/bash'\n", { mode: 0o755 });
  await writeFile(`${bin}/homectl`, `#!/bin/sh\necho '${JSON.stringify(record)}'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  const [dee] = await (await setUp()).homed.list();
  assert.deepEqual([dee.diskUsage, dee.state], [5368709120, "active"]);
});

test("deleting and erasing need the administrator window", async () => {
  const env = await setUp({ elevated: false });
  await assert.rejects(env.system.deleteUser({ username: "dee", erase: true }, { elevationToken: "token" }), /elevation is required/);
  await assert.rejects(env.disk.eraseKeptAccount({ target: `leftover-${"a".repeat(32)}` }, { elevationToken: "token" }), /elevation/);
  assert.equal(env.root.length, 0);
});

test("kept data: newest first, erased by its exact name", async () => {
  const env = await setUp({ answer: { accounts: [{ target: "a", createdAt: 1 }, { target: "b", createdAt: 2 }] } });
  assert.deepEqual((await env.disk.listKeptAccounts()).accounts.map(entry => entry.target), ["b", "a"]);
  const target = `${"a".repeat(32)}-${"b".repeat(32)}`;
  await env.disk.eraseKeptAccount({ target }, { elevationToken: "token" });
  assert.deepEqual(env.root.map(call => call.args), [["removed-accounts"], ["removed-account-erase", target]]);
});

test("virtual machines are counted, and an Incus that fails is unknown, not zero", async () => {
  const { homed } = await setUp();
  const incus = list => ({ listInstancesStrict: async () => { if (!list) throw new Error("off"); return list; } });
  assert.equal(await homed.virtualMachines(incus([{ type: "virtual-machine" }, { type: "container" }])), 1);
  assert.equal(await homed.virtualMachines(incus([])), 0);
  assert.equal(await homed.virtualMachines(incus(null)), null);
});

test("erasing is offered only when Root1 says it is available", async () => {
  for (const [answer, can] of [[{ accounts: [], canErase: true }, true], [{ accounts: [], canErase: false }, false], [{ accounts: [] }, false]]) {
    const env = await setUp({ answer });
    assert.equal((await env.disk.listKeptAccounts()).canErase, can);
    env.homed.virtualMachines = async () => 0;
    assert.equal((await env.homed.removalNotes("root")).canErase, can);
  }
});
