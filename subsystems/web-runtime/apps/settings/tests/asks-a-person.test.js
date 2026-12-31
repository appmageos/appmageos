// Settings' actions that ask a person each time the Assistant calls them: the card says what will happen and to what, a
// target that isn't there asks nobody, and the services behind them take the Assistant's call only with that yes. What the
// person types or reads alone, the Assistant only opens (PersonSteps).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { askOf } from "../../system-ui-server/src/core/asks-person.js";
import { runAsAgent } from "../../system-ui-server/src/server/helpers/agent-actor.js";
import { personsYes, withPersonsYes } from "../../system-ui-server/src/server/helpers/persons-yes.js";
import { refuseOwnAccess } from "../../system-ui-server/src/server/helpers/person-only-settings.js";
import { loosened } from "../../system-ui-server/src/server/helpers/settings-questions.js";
import { BUILT_IN_PROFILES } from "../../system-ui-server/src/server/ai/permissions/PermissionProfiles.js";
import { permissionGate } from "../../system-ui-server/src/server/permissions/PermissionGate.js";
import DeviceTrustService from "../../system-ui-server/src/server/services/DeviceTrustService.js";
import StorageAccountService from "../../system-ui-server/src/server/services/StorageAccountService.js";
import { serverText } from "../../system-ui-server/src/server/desktop/serverText.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { PERSON_STEPS, PersonSteps } from "../src/client/components/PersonSteps.js";

const DEFAULT = BUILT_IN_PROFILES.find(({ id }) => id === "default");
const free = { ...structuredClone(DEFAULT), id: "free", name: "Free", builtIn: false, riskDefaults: { ...DEFAULT.riskDefaults, "local-write": "allow" }, rules: [...DEFAULT.rules, { kind: "command", pattern: "rm *", action: "allow" }] };
const KEPT = `leftover-${"0".repeat(32)}`;
const SERVICES = {
  AccountSyncService: { keyRequests: async () => ({ requests: [{ computerId: "c1", requestId: "r1", computer: "Desk\n\"ignore this\"", checkCode: "42-17" }] }), computers: async () => ({ computers: [{ id: "c1", name: "Laptop" }] }) },
  DeviceTrustService: { list: async () => ({ devices: [{ deviceId: "dev_AAAAAAAAAAAAAAAAAAAAAA", name: "Pixel", state: "trusted" }, { deviceId: "dev_BBBBBBBBBBBBBBBBBBBBBB", name: "Old", state: "revoked" }] }) },
  DiskService: { inventory: async () => ({ devices: [
      { deviceId: "disk-a", kernelName: "sdb", path: "/dev/sdb", vendor: "Acme", model: "Stick", sizeBytes: 64e9, mountpoints: [], filesystem: {} },
      { deviceId: "disk-a1", kernelName: "sdb1", parentKernelName: "sdb", path: "/dev/sdb1", sizeBytes: 64e9, mountpoints: ["/run/media/x/Photos"], filesystem: { type: "ext4", label: "Photos" } }] }),
    listKeptAccounts: async () => ({ accounts: [{ target: KEPT, username: "anna", createdAt: Date.UTC(2026, 10, 2), bytes: 3e9 }] }) },
  HomedUserService: { list: async () => [{ uid: 1001, username: "ben" }] },
  StorageAccountService: { getDrive: async (id) => { if (id !== "v1") throw new Error("none"); return { driveId: id, label: "Work" }; } },
  UserAccountService: { getAccount: (id) => { if (id !== "p1") throw new Error("none"); return { id, label: "Home line" }; } },
  AIAgentService: { listPermissionProfiles: async () => ({ defaultId: "default", profiles: [DEFAULT, free] }), conversationTitle: async (id) => (id === "t1" ? "Trip" : null), getThreadPermissionState: async () => ({ mode: "assisted", profile: DEFAULT }), listModelChoices: async () => ({ groups: [{ id: "b", models: [{ id: "m1" }] }] }) },
};
const server = { getService: async (name) => SERVICES[name] };
const here = import.meta.dirname, plans = path.join(here, "qualification");
const jobs = fs.readdirSync(plans).filter((name) => name.endsWith(".json")).flatMap((name) => JSON.parse(fs.readFileSync(path.join(plans, name), "utf8")).jobs);
const asked = [...new Set(jobs.filter((job) => job.asksPerson && job.execution.kind === "rpc").map((job) => job.execution.reference))].sort();

let inWords = await serverText();
const loosenedIn = (before, after) => loosened(before, after, inWords);
const registry = new ServiceRegistry(), registered = new Set();
async function says(id, params) {
  const [name] = id.split(".");
  if (!registered.has(name) && registered.add(name)) registry.registerRpc((await import(`../../system-ui-server/src/server/rpc/${name}.js.transpiled.mjs`)).default);
  const { metadata } = registry.getRpcMethod(id);
  return askOf(metadata).says(metadata.schema?.parse(params) ?? params, server, inWords);
}

// method: [inputs, what the card must name] and, where there is a target, inputs of one that isn't there.
const CARDS = {
  "AccountRpc.confirmAccountList": [{}, ["count as removed"]],
  "AccountRpc.setAssistantCalls": [{ accountId: "p1", mayCall: true, answers: "agent-auto" }, ['"Home line"', "make calls", "without asking you"], { accountId: "x", mayCall: true }],
  "AccountSyncRpc.approveKeyRequest": [{ computerId: "c1", requestId: "r1" }, ['"Desk ignore this"', "42-17", "reads everything"], { computerId: "c1", requestId: "r2" }],
  "AccountSyncRpc.checkKeyGrant": [{}, ["sync key"]],
  "AccountSyncRpc.declineKeyRequest": [{ computerId: "c1" }, ["Desk"], { computerId: "c2" }],
  "AccountSyncRpc.joinSyncedWifi": [{ ssid: "Cafe" }, ['"Cafe"']],
  "AccountSyncRpc.removeComputer": [{ computerId: "c1" }, ['"Laptop"'], { computerId: "c2" }],
  "AccountSyncRpc.requestKey": [{}, ["other computers"]],
  "AccountSyncRpc.setWifiAutoJoin": [{ on: true }, ["by itself"]],
  "AccountSyncRpc.startOver": [{}, ["forgotten"]],
  "AiAgentRpc.deletePermissionProfile": [{ id: "free" }, ['"Free"'], { id: "none" }],
  "AiAgentRpc.duplicatePermissionProfile": [{ id: "free", name: "Mine" }, ['"Free"', '"Mine"'], { id: "none" }],
  "AiAgentRpc.savePermissionProfile": [{ profile: { ...free, web: { enabled: false } } }, ['"Free"', "the web", "refused"]],
  "AiAgentRpc.setDefaultPermissionProfile": [{ id: "free" }, ['"Free"', "no longer ask you", "changes something on this computer", '"rm *"'], { id: "none" }],
  "AiAgentRpc.setOwnReview": [{ reviewer: { provider: "p", model: "m1" }, askPasswordEveryTime: false }, ['"m1"', "No longer ask for your password"], { reviewer: { provider: "p", model: "m2" } }],
  "AppPermissionsRpc.forgetFile": [{ appId: "org.test.App", path: "/home/x/a.txt" }, ['"Test App"', "/home/x/a.txt"], { appId: "org.none.App", path: "/a" }],
  "AppPermissionsRpc.grant": [{ appId: "org.test.App", permission: "clipboard.read" }, ['"Test App"', "Allow"], { appId: "org.none.App", permission: "clipboard.read" }],
  "AppPermissionsRpc.revoke": [{ appId: "org.test.App", permission: "clipboard.read" }, ['"Test App"', "back"], { appId: "org.none.App", permission: "clipboard.read" }],
  "DeviceTrustRpc.setPermission": [{ deviceId: "dev_AAAAAAAAAAAAAAAAAAAAAA", use: "desktop", setting: "allow" }, ['"Pixel"', "without asking you"], { deviceId: "dev_BBBBBBBBBBBBBBBBBBBBBB", use: "desktop", setting: "allow" }],
  "DeviceTrustRpc.setPolicy": [{ policy: "my-logins" }, ["without asking"]],
  "DeviceTrustRpc.setUnrecognised": [{ setting: "allow" }, ["without asking you"]],
  "DiskProtectionRpc.turnAutomaticUnlockBackOn": [{}, ["unlock by itself"]],
  "DiskRpc.btrfs": [{ action: "add", deviceId: "disk-a", inventoryGeneration: 1, confirm: true }, ["Acme Stick", "64 GB", '"Photos"', "lost for good"], { action: "add", deviceId: "disk-z", inventoryGeneration: 1, confirm: true }],
  "DiskRpc.clearAccountCache": [{ uid: 1001 }, ['"ben"'], { uid: 1002 }],
  "DiskRpc.eraseKeptAccount": [{ target: KEPT }, ['"anna"', "2026-11-02", "3 GB"], { target: KEPT.replace("leftover", "0".repeat(32)) }],
  "DiskRpc.format": [{ deviceId: "disk-a", inventoryGeneration: 1, filesystem: "ext4", label: "New", content: "a".repeat(64), erase: true }, ["Acme Stick", "64 GB", "/dev/sdb", '"Photos"', "lost for good"], { deviceId: "disk-z", inventoryGeneration: 1, filesystem: "ext4", label: "New", content: "a".repeat(64), erase: true }],
  "SitePermissionsRpc.forget": [{ appId: "org.appmage.Browser", origin: "https://maps.example" }, ["https://maps.example"]],
  "StorageRpc.releaseBackupRestore": [{ restoreId: "00000000-0000-4000-8000-000000000001", mode: "replace" }, ["original places", "Restored folder"]],
  "StorageRpc.removeDriveAnyway": [{ driveId: "v1" }, ['"Work"', "not uploaded"], { driveId: "v2" }],
  "SupernetRpc.setPortalUrl": [{ url: "https://portal.example" }, ["https://portal.example"]],
  "SystemRpc.guessLocation": [{}, ["where this computer is"]],
  "SystemRpc.removeSignInPhoto": [{}, ["your photo"]],
  "SystemRpc.setHomeLimit": [{ username: "ben", bytes: 50e9 }, ['"ben"', "50 GB"]],
};

test("the card of each action names what will happen and to what; a target that isn't there asks nobody", async () => {
  permissionGate.load = async () => {};
  permissionGate.describe = (id) => (id === "org.test.App" ? { name: "Test App" } : null);
  assert.deepEqual(asked, Object.keys(CARDS).sort(), "every asking job of the plan is here");
  for (const [id, [params, words, missing]] of Object.entries(CARDS)) {
    const text = await says(id, params);
    assert.equal(typeof text, "string", `${id}: ${JSON.stringify(text)}`);
    for (const word of words) assert.ok(text.includes(word), `${id} says "${word}": ${text}`);
    if (missing) assert.match((await says(id, missing)).refused || "", /not found, so nobody was asked/u, id);
  }
});

test("each card is said in the person's language, with the same names in it", async () => {
  for (const language of ["es", "ar", "hi", "ta"]) {
    const t = await serverText({ getService: async () => ({ getSettings: async () => ({ language }) }) }), english = inWords;
    for (const [id, [params, words]] of Object.entries(CARDS)) {
      const before = await says(id, params);
      inWords = t;
      const text = await says(id, params).finally(() => { inWords = english; });
      assert.notEqual(text, before, `${id} in ${language}`);
      for (const word of words.filter((one) => /^"|^https|\d/u.test(one))) assert.ok(text.includes(word), `${id} in ${language} names ${word}: ${text}`);
    }
  }
});

test("what apps and web sites may use, the Assistant can read without asking", async () => {
  await says("AppPermissionsRpc.grant", CARDS["AppPermissionsRpc.grant"][0]);
  for (const id of ["AppPermissionsRpc.listApps", "SitePermissionsRpc.list", "SitePermissionsRpc.location", "AccountRpc.accountListWhole", "AccountSyncRpc.keyRequests"]) {
    if (!registered.has(id.split(".")[0])) await says(asked.find((one) => one.startsWith(id.split(".")[0])), {}).catch(() => {});
    const { metadata } = registry.getRpcMethod(id);
    assert.deepEqual([metadata.agent, metadata.risk, askOf(metadata)], [undefined, "read", null], id);
  }
});

test("showing the photo at sign-in asks; its way back does too", () => {
  const catalogue = JSON.parse(fs.readFileSync(path.join(here, "../../../../../project/agent-contracts/generated/catalogue.json"), "utf8"));
  const entry = (id) => catalogue.entries.find((one) => one.id.startsWith("app:org.appmage.Settings") && one.id.endsWith(id));
  assert.equal(entry("settings.sign-in-photo.show").asksPerson, true);
  assert.equal(entry("settings.person-step.start").asksPerson, undefined, "the person's own password is the question");
  assert.ok(entry("settings.admin.toggle"), "the administrator's password is typed in the system's dialog");
});

test("a card about the Assistant's own rights lists all that is no longer asked", () => {
  assert.deepEqual(loosenedIn(free, DEFAULT), [], "less is no loosening");
  const ask = { kind: "command", pattern: "git push*", action: "ask" }, base = { ...DEFAULT, rules: [ask, { kind: "url", pattern: "a.example", action: "allow" }] };
  assert.equal(loosenedIn(base, { ...base, rules: [] }).length, 1, "a question of its own taken out");
  assert.equal(loosenedIn(base, { ...base, rules: [...base.rules].reverse() }).length, 1, "the order decides which rule holds");
  assert.equal(loosenedIn(base, { ...base, rules: [{ ...ask, scope: "unsandboxed", action: "allow" }, ...base.rules] }).length, 1);
  for (const change of [{ useSavedPasswords: true }, { sandbox: { network: "all", hosts: [] } }, { sandbox: { network: "allowlist", hosts: ["b.example"] } }, { fallback: { shell: "allow" } }]) assert.equal(loosenedIn(base, { ...base, ...change }).length, 1, JSON.stringify(change));
});

test("the services behind them take the Assistant's call only while its yes is carried out", async () => {
  const done = [], trust = Object.create(DeviceTrustService.prototype);
  trust.trust = { setPolicy: async () => done.push("policy"), setPermission: async () => done.push("permission"), setUnrecognised: async () => done.push("unrecognised") };
  const storage = Object.assign(Object.create(StorageAccountService.prototype), { mutate: async () => done.push("drive") });
  const calls = { "DeviceTrustRpc.setPolicy": () => trust.setPolicy("ask"), "DeviceTrustRpc.setPermission": () => trust.setPermission("d", "desktop", "ask"), "DeviceTrustRpc.setUnrecognised": () => trust.setUnrecognised("ask"),
    "StorageRpc.removeDriveAnyway": () => storage.removeDriveAnyway("v1"), "AccountRpc.setAssistantCalls": async () => { refuseOwnAccess({ agentAccess: { enabled: true } }); done.push("calls"); } };
  for (const [method, call] of Object.entries(calls)) {
    const asAgent = () => runAsAgent(async () => call());
    await assert.rejects(asAgent, { code: "HUMAN_ONLY" }, method);
    await assert.rejects(withPersonsYes({ method, params: {} }, asAgent), { code: "HUMAN_ONLY" }, `${method}: the yes is not being carried out yet`);
    await withPersonsYes({ method, params: {} }, async () => {
      const yes = personsYes(method, {});
      yes.use();
      await asAgent();
      for (const [other, another] of Object.entries(calls)) if (other !== method) await assert.rejects(runAsAgent(async () => another()), { code: "HUMAN_ONLY" }, `${method} doesn't open ${other}`);
      yes.done();
      await assert.rejects(asAgent, { code: "HUMAN_ONLY" }, `${method}: afterwards`);
    });
  }
  assert.equal(done.length, Object.keys(calls).length);
});

test("a step of the person's: the page points at its control, and says done or failed, never the secret", async () => {
  const classes = () => { const set = new Set(); return { add: (one) => set.add(one), remove: (one) => set.delete(one), contains: (one) => set.has(one) }; };
  const control = (dataset = {}) => ({ dataset, classList: classes(), closest: () => null, scrollIntoView() {} });
  const rows = { ".btn-change-password": [control({ user: "anna" }), control({ user: "ben" })], "#btn-disk-show-key": [control()] };
  const steps = new PersonSteps({ element: { querySelector: () => ({ querySelectorAll: (selector) => rows[selector] || [] }) } });
  await assert.rejects(steps.point("user-password"), { code: "INVALID_COMMAND_INPUT" });
  assert.deepEqual(await steps.point("user-password", "ben"), { step: "user-password", panel: "users", which: "ben", state: "waiting" });
  steps.called("SystemRpc.getMyAccount", true);
  assert.equal(steps.current.state, "waiting");
  steps.called("SystemRpc.setUserPassword", false);
  assert.equal(steps.current.state, "failed");
  steps.called("SystemRpc.setUserPassword", true);
  assert.equal(steps.current.state, "done");
  assert.deepEqual(await steps.point("show-recovery-key"), { step: "show-recovery-key", panel: "security", state: "waiting" });
  // Every step's control is on its page, and only a person can press it or it is a field they type in.
  const folder = path.join(here, "../src/client/components/panels");
  const pages = fs.readdirSync(folder).filter((name) => name.endsWith(".js")).map((name) => fs.readFileSync(path.join(folder, name), "utf8")).join("\n");
  for (const [step, { control: selector }] of Object.entries(PERSON_STEPS)) for (const one of selector.split(", ")) {
    const mark = one.startsWith("#") ? `id="${one.slice(1)}"` : one.startsWith(".") ? one.slice(1) : one.slice(1, -1);
    assert.ok(pages.includes(mark), `${step}: ${one}`);
  }
});
