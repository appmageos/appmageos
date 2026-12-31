// cloud-try-compute-pool.md §14.4: a profile's generic boot switches (installer, firstBootSetup) and
// its lease (when the machine ends, that it is wiped) reach the machine policy, and the OS reads them
// back: the installer is not offered, and the desktop shows the lease. Generic: nothing here knows
// about trials; any profile can carry these.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MachineProvisioning } from "../src/server/services/provisioning/MachineProvisioning.js";
import { MACHINE_POLICY_PATH, machineBootAllowed, machineLease, machineRestrictions, MACHINE_FEATURE_WORDS } from "../src/server/helpers/machine-policy.js";

const ENDS = "2026-12-13T12:31:00.000Z";

async function withPolicy(body, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), "policy-"));
  const file = path.join(dir, "machine-policy.json");
  try {
    if (body !== undefined) await writeFile(file, JSON.stringify(body));
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("applyPolicy writes the profile's boot switches and a checked lease; nothing else from the profile", async () => {
  const written = new Map();
  const prov = new MachineProvisioning({ files: { mkdir: async () => {}, write: async (p, text) => { written.set(p, JSON.parse(text)); } } });
  await prov.applyPolicy({ name: "Trial", config: {
    features: { mailSend: false }, installer: false, firstBootSetup: false,
    lease: { label: "Trial", endsAt: ENDS, wipedAtEnd: true, extra: "dropped" }, hostname: "ignored",
  } });
  const policy = written.get(MACHINE_POLICY_PATH);
  assert.deepEqual(policy.boot, { installer: false, firstBootSetup: false });
  assert.deepEqual(policy.lease, { label: "Trial", endsAt: ENDS, wipedAtEnd: true });
  assert.equal(policy.hostname, undefined);
  // A profile without them, or with values that aren't false / a real time, sets nothing.
  await prov.applyPolicy({ name: "Office", config: { installer: "no", lease: { endsAt: "tomorrow" } } });
  assert.deepEqual(written.get(MACHINE_POLICY_PATH).boot, {});
  assert.equal(written.get(MACHINE_POLICY_PATH).lease, null);
});

test("boot switches: only an explicit false turns one off; no file allows everything", async () => {
  await withPolicy(undefined, async (file) => {
    assert.equal(await machineBootAllowed("installer", file), true);
  });
  await withPolicy({ schemaVersion: 1, features: {}, boot: { installer: false } }, async (file) => {
    assert.equal(await machineBootAllowed("installer", file), false);
    assert.equal(await machineBootAllowed("firstBootSetup", file), true);
  });
});

test("the lease and what is off, for the desktop: plain words for every switch that is off", async () => {
  await withPolicy({ schemaVersion: 1, profile: "Trial", features: { mailSend: false, voip: false, chatLinking: false, sync: false, subsystems: false }, boot: { installer: false }, lease: { label: "Trial", endsAt: ENDS, wipedAtEnd: true } }, async (file) => {
    assert.deepEqual(await machineLease(file), { label: "Trial", endsAt: ENDS, wipedAtEnd: true });
    const r = await machineRestrictions(file);
    assert.equal(r.lease.endsAt, ENDS);
    assert.deepEqual(r.off.map((o) => o.feature), ["mailSend", "voip", "chatLinking", "sync", "subsystems", "installer"]);
    for (const o of r.off) assert.equal(o.words, MACHINE_FEATURE_WORDS[o.feature]);
    assert.equal(MACHINE_FEATURE_WORDS.installer, "Installing AppMageOS is turned off on this computer.");
  });
  await withPolicy({ schemaVersion: 1, features: {}, lease: { endsAt: "garbage" } }, async (file) => {
    assert.equal(await machineLease(file), null, "a lease without a real time is no lease");
    assert.deepEqual(await machineRestrictions(file), { lease: null, off: [] });
  });
});

test("the installer is not offered when the boot switch is off, even on a live system", async () => {
  const { default: InstallerService } = await import("../../installer/src/server/services/InstallerService.js");
  await withPolicy({ schemaVersion: 1, features: {}, boot: { installer: false } }, async (file) => {
    const svc = Object.create(InstallerService.prototype);
    svc.policyPath = file;
    svc.isInstalled = async () => false;
    svc.availabilityContext = { media: "live" }; // The environment fact, not the marker
    assert.equal(await svc.isOffered(), false);
    await assert.rejects(svc.requireNotInstalled(), { code: "MACHINE_POLICY", message: "The installer is turned off on this computer. Ask the person who manages it." });
    assert.deepEqual(await svc.status(), { available: false, mode: "turned-off", portableSetupAvailable: false, reason: "machine-policy" });
  });
  await withPolicy(undefined, async (file) => {
    const svc = Object.create(InstallerService.prototype);
    svc.policyPath = file;
    svc.isInstalled = async () => false;
    svc.availabilityContext = { media: "live" };
    assert.equal(await svc.isOffered(), true, "a live system without the switch offers it");
    svc.availabilityContext = { media: "installed" };
    assert.equal(await svc.isOffered(), false, "an installed system never offers it");
    svc.availabilityContext = { media: "unknown" };
    assert.equal(await svc.isOffered(), false, "an unknown environment fails closed");
  });
});

test("the desktop auto-launch and the launcher ask the installer whether it is offered, not only whether it is installed", async () => {
  const init = await readFile(new URL("../src/server/services/OSDesktopInitService.js", import.meta.url), "utf8");
  const registry = await readFile(new URL("../src/server/services/DesktopAppRegistryService.js", import.meta.url), "utf8");
  // The auto-launch asks InstallerService.claimTryOrInstall(), which asks isOffered().
  const service = await readFile(new URL("../../installer/src/server/services/InstallerService.js", import.meta.url), "utf8");
  assert.match(init, /installer\.claimTryOrInstall\(/);
  assert.match(service.slice(service.indexOf("async claimTryOrInstall(")).split("\n").slice(0, 3).join("\n"), /this\.isOffered\(\)/);
  assert.match(registry, /installer\.isOffered\(\)/);
  assert.doesNotMatch(init + registry, /!\s*await installer\.isInstalled\(\)/);
});

test("first-boot setup honours the boot switch, after provisioning has written the policy", async () => {
  const root = new URL("../../../../../mkosi.extra/usr/lib/", import.meta.url);
  const script = await readFile(new URL("appmage/appmage-firstboot", root), "utf8");
  const unit = await readFile(new URL("systemd/system/appmage-firstboot.service", root), "utf8");
  assert.match(script, /machine-policy\.json/);
  assert.match(script, /boot\.get\("firstBootSetup"\) is False/);
  assert.match(unit, /^After=.*appmage-provisioning\.service/m);
});

test("a refusal by the machine policy is announced to the desktop (machine-policy-refused), other errors are not", async () => {
  const { ServiceRegistry } = await import("../../user-session-server/src/session/ServiceRegistry.js");
  const { RequestContext } = await import("../../user-session-server/src/session/RequestContext.js");
  const { RpcRouter } = await import("../../user-session-server/src/session/RpcRouter.js");
  const { EventTransport } = await import("../../user-session-server/src/session/EventTransport.js");
  const { BaseRpc, defineRpcMethod } = await import("../../user-session-server/src/runtime-kit/index.js");
  const { requestEnvelope } = await import("../../user-session-server/src/shared/protocol.js");
  const { assertMachineFeature } = await import("../src/server/helpers/machine-policy.js");
  await withPolicy({ schemaVersion: 1, features: { mailSend: false } }, async (file) => {
    const registry = new ServiceRegistry(), context = new RequestContext();
    class SendRpc extends BaseRpc {
      async send() { await assertMachineFeature("mailSend", file); return { sent: true }; }
      async broken() { throw new Error("disk full"); }
    }
    defineRpcMethod(SendRpc, "send", { permission: "system-only" });
    defineRpcMethod(SendRpc, "broken", { permission: "system-only" });
    registry.registerRpc(SendRpc);
    await registry.initialize({ getContextManager: () => context, getService: (n) => registry.getService(n) });
    const emitted = [];
    const transport = new EventTransport({ logger: { error() {} } });
    const router = new RpcRouter({ registry, context, transport, appServer: { io: { emit: (topic, data) => emitted.push([topic, data]) } }, logger: { error() {} } });
    const call = async (method) => {
      const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
      const state = transport.attach(ws, { userId: "unix:1000", session: {}, permissions: ["*"], appId: "user-session-server" });
      await router.handle(state, requestEnvelope("1", method, {}));
      return ws.sent[0];
    };
    const refused = await call("SendRpc.send");
    assert.equal(refused.error.code, "MACHINE_POLICY");
    assert.deepEqual(emitted, [["machine-policy-refused", { feature: "mailSend", words: "Sending mail is turned off on this computer." }]]);
    await call("SendRpc.broken");
    assert.equal(emitted.length, 1);
  });
});
