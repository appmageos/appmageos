// First-Run Experience spec §5a: one availability resolver. Environment media, machine
// policy and the Root1 leaves (network.internet) decide what applies here, with one answer shape;
// the live session's rules are one declared list; assertMachineFeature is a call into it; settings
// declare requires and setSetting refuses with the same words; every word is translated.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  available, assertAvailable, availabilitySummary, environmentMedia, resetAvailabilityCache,
  LIVE_RULES, FEATURES, availabilityWords, setAvailabilitySource, machineEnvironment, systemDrive,
} from "../src/server/helpers/availability.js";
import { MACHINE_ENGINE, MACHINE_PARTS } from "../src/server/helpers/machine-parts.js";
import { assertMachineFeature } from "../src/server/helpers/machine-policy.js";
import { settingParent, settingConditions, settingWaitsFor, loadSettingsSchema } from "../src/server/helpers/os-config/SettingsSchema.js";

const NO_POLICY = "/nonexistent/machine-policy.json";

async function tempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "availability-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("environment.media is read from the boot snapshot once and cached; a missing fact is unknown", async () => {
  await tempDir(async (dir) => {
    resetAvailabilityCache();
    const snapshotPath = path.join(dir, "platform-capabilities.json");
    assert.equal(await environmentMedia({ snapshotPath }), "unknown");
    await writeFile(snapshotPath, JSON.stringify({ schemaVersion: 1, environment: { kind: "vm", technology: "qemu" } }));
    assert.equal(await environmentMedia({ snapshotPath }), "unknown", "an older snapshot without media is unknown");
    await writeFile(snapshotPath, JSON.stringify({ schemaVersion: 1, environment: { kind: "vm", technology: "qemu", media: "live" } }));
    assert.equal(await environmentMedia({ snapshotPath }), "live");
    await writeFile(snapshotPath, JSON.stringify({ schemaVersion: 1, environment: { media: "installed" } }));
    assert.equal(await environmentMedia({ snapshotPath }), "live", "a boot-time fact: cached for the boot");
    resetAvailabilityCache();
  });
});

test("the live rules turn their features off on the install drive, with their words and the install action", async () => {
  assert.ok(LIVE_RULES.length >= 8);
  for (const rule of LIVE_RULES) {
    assert.ok(FEATURES[rule.feature], `${rule.feature} is a declared feature`);
    const live = await available(`feature:${rule.feature}`, { media: "live", policyPath: NO_POLICY });
    assert.equal(live.available, false, rule.feature);
    assert.equal(live.reason, "live-session");
    assert.equal(live.words, rule.words);
    assert.equal(live.action?.kind, "install");
    assert.equal(live.action?.rpc, "DesktopAppRegistryRpc.launchApp");
    for (const media of ["installed", "portable", "unknown"]) {
      const kept = await available(rule.feature, { media, policyPath: NO_POLICY, connectivity: null });
      assert.equal(kept.available, true, `${rule.feature} on ${media}`);
    }
  }
  const names = LIVE_RULES.map((rule) => rule.feature);
  for (const expected of ["sync", "fileSync", "backupSchedule", "accountSecurity", "storePublish", "systemUpdates"]) assert.ok(names.includes(expected), expected);
});

test("the install action is offered only where installing is: not when the profile switched the installer off", async () => {
  await tempDir(async (dir) => {
    const policyPath = path.join(dir, "machine-policy.json");
    await writeFile(policyPath, JSON.stringify({ schemaVersion: 1, features: {}, boot: { installer: false } }));
    const answer = await available("feature:sync", { media: "live", policyPath });
    assert.equal(answer.reason, "live-session");
    assert.equal(answer.action, null);
  });
});

test("the installer applies only on the install drive, fails closed when unknown, and follows the boot switch", async () => {
  assert.equal((await available("feature:installer", { media: "live", policyPath: NO_POLICY })).available, true);
  const installed = await available("feature:installer", { media: "installed", policyPath: NO_POLICY });
  assert.equal(installed.available, false);
  assert.equal(installed.words, "AppMageOS is already installed here.");
  assert.equal((await available("feature:installer", { media: "portable", policyPath: NO_POLICY })).available, false);
  assert.equal((await available("feature:installer", { media: "unknown", policyPath: NO_POLICY })).available, false);
  assert.equal((await available("media:kept", { media: "unknown" })).available, true, "unknown is never treated as the install drive");
  assert.equal((await available("feature:welcomeTour", { media: "live" })).available, false);
  assert.equal((await available("feature:welcomeTour", { media: "installed" })).available, true);
});

test("machine policy refuses first, with its own words and code; assertMachineFeature keeps its API and also follows the live rules", async () => {
  await tempDir(async (dir) => {
    const policyPath = path.join(dir, "machine-policy.json");
    await writeFile(policyPath, JSON.stringify({ schemaVersion: 1, features: { sync: false, mailSend: false } }));
    const answer = await available("sync", { media: "live", policyPath });
    assert.equal(answer.reason, "machine-policy");
    assert.equal(answer.words, "Sync is turned off on this computer.");
    await assert.rejects(assertMachineFeature("mailSend", policyPath), { code: "MACHINE_POLICY", feature: "mailSend", message: "Sending mail is turned off on this computer." });
    await assert.rejects(assertMachineFeature(["voip", "sync"], policyPath), { code: "MACHINE_POLICY", feature: "sync" });
    await assertMachineFeature("voip", policyPath);
  });
  // The live session: assertMachineFeature("sync") (AccountSyncService) refuses with the live words.
  await tempDir(async (dir) => {
    resetAvailabilityCache();
    const snapshot = path.join(dir, "platform-capabilities.json");
    await writeFile(snapshot, JSON.stringify({ schemaVersion: 1, environment: { media: "live" } }));
    const original = (await import("../src/server/helpers/availability.js")).PLATFORM_SNAPSHOT_PATH;
    assert.equal(original, "/run/appmage/platform-capabilities.json");
    await assert.rejects(assertAvailable("feature:sync", { snapshotPath: snapshot, policyPath: NO_POLICY }),
      (error) => error.code === "NOT_AVAILABLE_HERE" && error.reason === "live-session" && error.feature === "sync" && error.action?.kind === "install");
    resetAvailabilityCache();
  });
});

test("network.internet comes from the one connectivity signal: offline and network sign-in refuse with their action, unknown and degraded do not", async () => {
  const ctx = (state, extra = {}) => ({ media: "installed", policyPath: NO_POLICY, connectivity: { state, captivePortalUrl: null, ...extra } });
  const offline = await available("feature:storePublish", ctx("unavailable"));
  assert.deepEqual([offline.available, offline.reason, offline.words, offline.action?.panel], [false, "offline", "You're offline. This needs the internet.", "wifi"]);
  const portal = await available("network.internet", ctx("blocked", { captivePortalUrl: "http://portal.example/login" }));
  assert.deepEqual([portal.reason, portal.action?.kind, portal.action?.rpc], ["network-sign-in", "network-sign-in", "PlatformRpc.openNetworkSignIn"]);
  for (const state of ["available", "degraded", "unknown"]) assert.equal((await available("network.internet", ctx(state))).available, true, state);
  assert.equal((await available("network.internet", { connectivity: null })).available, true, "no signal yet is not offline");
});

test("Root1 leaves are read from the registered source: operational first, then static capabilities", async () => {
  setAvailabilitySource({
    connectivity: async () => ({ state: "unavailable" }),
    state: async () => ({ operational: { "disk.varSpace": { state: "degraded" }, "storage.sync": { state: "blocked" } }, static: { capabilities: { "workloads.kvm": { state: "unavailable" } } } }),
  });
  try {
    assert.equal((await available("disk.varSpace")).available, true);
    const blocked = await available("storage.sync");
    assert.deepEqual([blocked.available, blocked.reason], [false, "storage.sync-blocked"]);
    assert.equal((await available("workloads.kvm")).available, false);
    assert.equal((await available("network.internet")).reason, "offline");
  } finally { setAvailabilitySource(null); }
});

test("settings declare requires: the sibling form keeps working, the condition form reaches the resolver", async () => {
  assert.equal(settingParent({ requires: "magnifier" }), "magnifier");
  assert.equal(settingParent({ requires: ["magnifier", "media:kept"] }), "magnifier");
  assert.deepEqual(settingConditions({ requires: ["magnifier", "media:kept", "network.internet", "feature:sync"] }), ["media:kept", "network.internet", "feature:sync"]);
  assert.deepEqual(settingConditions({ requires: "magnifier" }), []);
  assert.equal(settingWaitsFor({ requires: ["feature:reopenApps"] }, "desktop-behavior", {}, null), null, "a condition is not a sibling setting to turn on");
  const schema = await loadSettingsSchema();
  assert.deepEqual(schema.groups["desktop-behavior"].settings.reopenAppsOnLogin.requires, ["feature:reopenApps"]);
  const live = await available("setting:desktop-behavior.reopenAppsOnLogin", { media: "live", policyPath: NO_POLICY });
  assert.deepEqual([live.available, live.reason], [false, "live-session"]);
  assert.equal((await available("setting:desktop-behavior.reopenAppsOnLogin", { media: "installed" })).available, true);
  assert.equal((await available("setting:appearance.accent", { media: "live" })).available, true, "undeclared settings apply everywhere");
});

test("the summary lists what is off, for Settings, the Assistant and os-cfg", async () => {
  const summary = await availabilitySummary({ media: "live", policyPath: NO_POLICY, connectivity: null, root: "/no-such-image" });
  assert.equal(summary.media, "live");
  const ids = summary.unavailable.map((a) => a.id);
  for (const rule of LIVE_RULES) assert.ok(ids.includes(`feature:${rule.feature}`), rule.feature);
  assert.ok(ids.includes("setting:desktop-behavior.reopenAppsOnLogin"));
  assert.ok(!ids.includes("feature:installer"), "the installer applies on the install drive");
  const installed = await availabilitySummary({ media: "installed", policyPath: NO_POLICY, connectivity: null, root: "/no-such-image" });
  assert.deepEqual(installed.unavailable.map((a) => a.id), ["feature:installer"]);
});

test("a list answers its first refusal; nothing throws on a bad id", async () => {
  const answer = await available(["media:kept", "feature:sync"], { media: "live", policyPath: NO_POLICY });
  assert.equal(answer.id, "media:kept");
  assert.equal((await available("nonsense:thing")).available, false);
  assert.equal((await available("")).available, true);
});

test("every word and action label the resolver can answer with is in all five dictionaries", async () => {
  const dir = new URL("../src/client/i18n/", import.meta.url);
  for (const lang of ["en", "es", "ar", "ta", "hi"]) {
    const dict = JSON.parse(await readFile(new URL(`${lang}.json`, dir), "utf8"));
    for (const words of availabilityWords()) {
      assert.ok(typeof dict[words] === "string" && dict[words].length, `${lang}: ${words}`);
      if (lang !== "en") assert.notEqual(dict[words], words, `${lang} translates: ${words}`);
    }
  }
});

test("services enforce through the resolver: the declared enforcement points call it", async () => {
  const read = (p) => readFile(new URL(p, import.meta.url), "utf8");
  assert.match(await read("../src/server/rpc/StorageRpc.js"), /async createBackup\(payload,context\)\{await assertAvailable\("feature:backupSchedule"\)/);
  assert.match(await read("../src/server/rpc/StorageRpc.js"), /async createSyncPolicies\(\{policies\},context\)\{await assertAvailable\("feature:fileSync"\)/);
  const system = await read("../src/server/rpc/SystemRpc.js");
  assert.match(system, /async changeMyPassword[^\n]*\n\s*await assertAvailable\("feature:accountSecurity"\)/);
  assert.match(system, /async createUser[^\n]*\n\s*await assertAvailable\("feature:users"\)/);
  assert.match(await read("../src/server/rpc/UpdateRpc.js"), /async startUpdate\(_, context\) \{ await assertAvailable\('feature:systemUpdates'\)/);
  assert.match(await read("../src/server/services/AppStoreService.js"), /async publish\([^)]*\) \{\n\s*await assertMachineFeature\("storePublish"\)/);
  assert.match(await read("../src/server/services/OSConfigurationService.js"), /available\(`setting:\$\{group\}\.\$\{key\}`/);
  assert.doesNotMatch(await read("../src/server/rpc/DesktopWindowRpc.js"), /installer\.isOffered\(\)/, "the welcome tour asks the resolver, not the installer");
});

test("what the computer is and which drive it runs from come from the boot snapshot; a missing fact is unknown", async () => {
  await tempDir(async (dir) => {
    const snapshotPath = path.join(dir, "platform-capabilities.json");
    assert.deepEqual(await machineEnvironment({ snapshotPath }), { kind: "unknown", technology: "none" });
    assert.equal(await systemDrive({ snapshotPath }), "unknown");
    const write = (state, reason) => writeFile(snapshotPath, JSON.stringify({ schemaVersion: 1, environment: { kind: "vm", technology: "qemu", media: "portable" },
      capabilities: { "storage.systemDrive": { state, reason } } }));
    await write("available", "virtual");
    assert.deepEqual(await machineEnvironment({ snapshotPath }), { kind: "vm", technology: "qemu" });
    assert.equal(await systemDrive({ snapshotPath }), "virtual");
    await write("unknown", "no-block-device");
    assert.equal(await systemDrive({ snapshotPath }), "unknown");
  });
});

test("without a Wi-Fi adapter the Wi-Fi page is off and offline leads to the wired page", async () => {
  const state = (adapter) => ({ operational: { "network.wifiAdapter": { state: adapter } } });
  const missing = await available("network.wifiAdapter", { state: state("unavailable") });
  assert.equal(missing.available, false);
  assert.equal(missing.words, "No wireless adapter detected");
  assert.equal(missing.action.panel, "network");
  for (const present of [state("available"), {}, null]) {
    assert.equal((await available("network.wifiAdapter", { state: present })).available, true, "a missing fact hides nothing");
    assert.equal((await available("network.internet", { state: present, connectivity: { state: "unavailable" } })).action.panel, "wifi");
  }
  const offline = await available("network.internet", { state: state("unavailable"), connectivity: { state: "unavailable" } });
  assert.equal(offline.reason, "offline");
  assert.equal(offline.action.panel, "network");
  const blocked = { state: "blocked", captivePortalUrl: "http://portal.test/" };
  assert.equal((await available("network.internet", { state: state("unavailable"), connectivity: blocked })).action.kind, "network-sign-in");
});

test("a device of a virtual machine is off when its part is not in this image, and never when that can't be told", async () => {
  await tempDir(async (root) => {
    const put = async (file) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), ""); };
    assert.equal((await available("feature:machineTpm", { root })).available, true, "no engine here: nothing can be said about its parts");
    await put(MACHINE_ENGINE);
    for (const [name, part] of Object.entries(MACHINE_PARTS)) {
      const answer = await available(`feature:${name}`, { root });
      assert.deepEqual([answer.available, answer.reason, answer.words], [false, "part-missing", part.words]);
      await assert.rejects(assertAvailable(`feature:${name}`, { root }), { code: "NOT_AVAILABLE_HERE", message: part.words });
      assert.ok((await availabilitySummary({ root, media: "installed" })).unavailable.some((item) => item.id === `feature:${name}`), "the Assistant is told");
      await put(part.file);
      assert.equal((await available(`feature:${name}`, { root })).available, true);
    }
  });
});
