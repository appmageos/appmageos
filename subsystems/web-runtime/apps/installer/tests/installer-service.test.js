import test from "node:test";
import assert from "node:assert/strict";
import InstallerService from "../src/server/services/InstallerService.js";
import { readFile } from "node:fs/promises";
import { installerErrorSentence } from "../src/client/components/installerErrors.js";

test("installed Installer status is unavailable while every privileged operation awaits denial", async () => {
  const service = new InstallerService(null);
  service.isInstalled = async () => { await Promise.resolve(); return true; };
  assert.deepEqual(await service.status(), { available: false, mode: "installed", portableSetupAvailable: false, reason: "installed-system" });
  for (const invoke of [() => service.listDisks(), () => service.createErasePlan("synthetic", {}),
    () => service.createPortablePlan({}), () => service.createCoexistPlan("synthetic", {}, {}),
    () => service.createReinstallPlan("synthetic", "retain", {}), () => service.executePlan("synthetic")])
    await assert.rejects(invoke(), { code: "INSTALLED_SYSTEM" });
});

test("Installer availability I/O failures deny instead of being confused with a live root", async () => {
  const service = new InstallerService(null);
  service.isInstalled = async () => { throw Object.assign(new Error("Synthetic inaccessible marker"), { code: "EACCES" }); };
  await assert.rejects(service.status(), { code: "EACCES" });
  await assert.rejects(service.executePlan("synthetic"), { code: "EACCES" });
  const source = await readFile(new URL("../src/server/services/InstallerService.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /existsSync|statSync|execSync|spawnSync/);
  assert.match(source, /error\.code === "ENOENT"/);
});

// Installerctl's stderr is one JSON line {code, detail}; the page gets the code only.
test("A daemon refusal becomes an error code, with its detail only in the log", async () => {
  const service = new InstallerService(null);
  service.isInstalled = async () => false; service.policyPath = "/nonexistent/machine-policy.json";
  const logged = [];
  service.log = { warn: (event, fields) => logged.push({ event, ...fields }), info() {}, error() {}, debug() {} };
  service.execInstallerctl = async () => {
    throw Object.assign(new Error("Command failed: appmage-installerctl plan-erase disk-1"), {
      stderr: `${JSON.stringify({ code: "TARGET_TOO_SMALL", detail: "/dev/sda: 16 GiB < 21.25 GiB slots" })}\n`
    });
  };
  await assert.rejects(service.createErasePlan("disk-1", { password: "synthetic-secret" }), error => {
    assert.equal(error.code, "TARGET_TOO_SMALL");
    assert.doesNotMatch(error.message, /dev|GiB|slots|installerctl/);
    return true;
  });
  // This bare service has no AppMage Account service: that warning is expected and is not the refusal.
  const refusals = logged.filter(entry => entry.event !== "installer.account.unavailable");
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0].code, "TARGET_TOO_SMALL"); assert.match(refusals[0].detail, /\/dev\/sda/);
  assert.doesNotMatch(JSON.stringify(logged), /synthetic-secret/);
  service.execInstallerctl = async () => { throw Object.assign(new Error("killed"), { killed: true, stderr: "" }); };
  await assert.rejects(service.listDisks(), { code: "INSTALLER_TIMEOUT" });
  await assert.rejects(service.checkPartitionChoices("d", {}), { code: "DRIVE_CHECK_TOO_SLOW" });
  service.execInstallerctl = async () => { throw Object.assign(new Error("x"), { stderr: "Traceback (most recent call last): /usr/lib/appmage" }); };
  await assert.rejects(service.listDisks(), error => error.code === "INSTALLER_FAILED" && !/Traceback/.test(error.message));
});

test("progress stays readable after a portable install marks the running system installed", async () => {
  // A portable install marks the stick installed as its last step; the window's next progress poll
  // must still read "complete", not INSTALLED_SYSTEM (a manual USB test, 2026-12-17).
  const service = new InstallerService(null);
  service.isInstalled = async () => true;
  service.settleAccountHandOver = async () => {};
  service.execInstallerctl = async args => ({ stdout: JSON.stringify({ complete: true, success: true, args }) });
  const progress = await service.getExecutionProgress();
  assert.equal(progress.complete, true);
  await assert.rejects(service.run(["execute", "p1"]), { code: "INSTALLED_SYSTEM" });
});

/** A service whose installerctl gives ANSWERS (by command: a value, or a refusal's code). */
function answering(answers, language = "en") {
  const service = new InstallerService({ getService: async name => {
    if (name !== "OSConfigurationService") throw new Error("not here");
    return { getSettings: async () => ({ language }) };
  } });
  service.isInstalled = async () => false; service.policyPath = "/nonexistent/machine-policy.json";
  service.log = { warn() {}, info() {}, error() {}, debug() {} };
  service.asked = [];
  service.execInstallerctl = async args => {
    service.asked.push(args.slice(0, 2));
    const answer = answers[args[0]];
    if (typeof answer === "string") throw Object.assign(new Error("x"), { stderr: JSON.stringify({ code: answer, detail: "/dev/vda3 exit status 1" }) });
    return { stdout: JSON.stringify(answer ?? null) };
  };
  return service;
}
const WINDOWS = () => ({ stableId: "W", detectedOperatingSystems: [{ name: "Windows 11", partition: "/dev/vda3" }], children: [{ path: "/dev/vda3", fstype: "ntfs" }] });

test("the drives come at once, and each drive's check is a call of its own with the window's sentence", async () => {
  const service = answering({ disks: [WINDOWS(), { stableId: "EMPTY", detectedOperatingSystems: [], children: [] }], "check-alongside": { refused: "WINDOWS_NEEDS_REPAIR" } });
  const [windows, empty] = await service.listDisks();
  assert.deepEqual([windows.alongside, empty.alongside], [{ checking: true }, undefined]);
  assert.deepEqual(service.asked.map(([command]) => command), ["disks"], "nothing is checked before it is asked for");
  const answer = await service.checkAlongside("W");
  assert.deepEqual(answer, { refused: "WINDOWS_NEEDS_REPAIR", reason: installerErrorSentence("WINDOWS_NEEDS_REPAIR", { disk: WINDOWS() }) });
  assert.match(answer.reason, /Start Windows 11, let it check the disk/);
  assert.deepEqual(service.asked[1], ["check-alongside", "W"]);
  assert.deepEqual(await answering({ "check-alongside": { refused: null } }).checkAlongside("W"), { refused: null });
  const space = { partition: "/dev/vda3", roomBytes: 80e9, stepBytes: 1024 ** 3, choices: [{ bytes: 40e9, toBytes: null }] };
  assert.deepEqual(await answering({ "check-alongside": { refused: null, space } }).checkAlongside("W"), { refused: null, space }, "with the sizes to offer");
  // What could not be asked is refused, never offered.
  assert.equal((await answering({ "check-alongside": "INSTALLER_TIMEOUT" }).checkAlongside("W")).refused, "DRIVE_CHECK_TOO_SLOW");
  await assert.rejects(answering({ "check-alongside": "INSTALL_RUNNING" }).checkAlongside("W"), { code: "INSTALL_RUNNING", message: installerErrorSentence("INSTALL_RUNNING") });
});

test("a refused plan carries its code and the window's sentence, in the person's language", async () => {
  const answers = { "plan-coexist": "WINDOWS_NEEDS_REPAIR", disks: [WINDOWS()], status: {} };
  const service = answering(answers);
  await service.listDisks();
  await assert.rejects(service.createCoexistPlan("W", {}, {}), { code: "WINDOWS_NEEDS_REPAIR", message: installerErrorSentence("WINDOWS_NEEDS_REPAIR", { disk: WINDOWS() }) });
  await assert.rejects(answering({ "plan-coexist": "SPACE_TOO_SMALL" }).createCoexistPlan("W", {}, {}), { code: "SPACE_TOO_SMALL", message: installerErrorSentence("SPACE_TOO_SMALL") });
  const spanish = JSON.parse(await readFile(new URL("../../system-ui-server/src/client/i18n/es.json", import.meta.url), "utf8"));
  await assert.rejects(answering({ "plan-coexist": "SPACE_TOO_SMALL" }, "es").createCoexistPlan("W", {}, {}), { message: spanish[installerErrorSentence("SPACE_TOO_SMALL")] });
});

test("a failed installation says why in the progress too", async () => {
  const service = answering({ "get-progress": { complete: true, success: false, error: "DISK_BUSY" } });
  service.settleAccountHandOver = async () => {};
  assert.equal((await service.getExecutionProgress()).reason, installerErrorSentence("DISK_BUSY"));
});
