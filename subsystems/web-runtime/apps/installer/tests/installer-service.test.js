import test from "node:test";
import assert from "node:assert/strict";
import InstallerService from "../src/server/services/InstallerService.js";
import { readFile } from "node:fs/promises";

test("installed Installer status is unavailable while every privileged operation awaits denial", async () => {
  const service = new InstallerService(null);
  service.isInstalled = async () => { await Promise.resolve(); return true; };
  assert.deepEqual(await service.status(), { available: false, mode: "installed", portableSetupAvailable: false, reason: "installed-system" });
  for (const invoke of [() => service.listDisks(), () => service.createErasePlan("synthetic", {}),
    () => service.createPortablePlan({}), () => service.createCoexistPlan("synthetic", {}, {}),
    () => service.createReinstallPlan("synthetic", "retain", {}), () => service.executePlan("synthetic")])
    await assert.rejects(invoke(), /unavailable on an installed system/);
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
