// Settings, the pages an administrator unlocks: Security, Firewall and Disks, changed as a person does it and put back.
// The question for the password is the system's own window. The runner answers it (`just instance auth-prompt`), or a person
// does; this script never sees a password. No drive is written to, and remote login stays as it is.
// Run: just test-app-script <instance> <uid> settings/tests/live/administrator.live.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const run = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
const shown = async (code) => (await app.person([{ action: "eval", code }]))[0];
const click = (selector) => app.person([{ action: "wait", selector, state: "visible" }, { action: "click", selector }]);
const clickPage = async (panelId) => {
  await click(`[data-tab="${panelId}"]`);
  return app.until(async () => {
    const { activePanel, loadState } = (await app.assistant("app.state.read", { id: "settings.state" })).value;
    return activePanel === panelId && loadState?.panelId === panelId && ["ready", "locked"].includes(loadState.phase) && loadState.phase;
  }, `The page ${panelId} did not open`);
};
/** Opens Settings and unlocks it the way a locked page offers. */
const unlocked = async () => {
  await app.openFromLauncher();
  assert.equal(await clickPage("firewall"), "locked", "The page Firewall opened without an administrator");
  process.stderr.write("PASSWORD MAY BE GIVEN settings.system: Settings, page firewall\n");
  await click("#btn-tab-unlock");
  await app.until(async () => (await app.assistant("app.state.read", { id: "settings.state" })).value.loadState?.phase === "ready", "Settings was not unlocked", 100_000).catch(async () => { await app.hands.do([{ key: "Escape" }]).catch(() => {}); app.notHere("Nobody gave the administrator's password, which a script never types", { rest: true }); });
};
const policy = () => app.rpc("FirewallRpc.getPolicy");
/** What boxes may reach, by meaning: the page writes its standard out in full where nothing was ever chosen. */
const standard = ({ zone, hostAccess, lanAccess, internetAccess }) => hostAccess === (zone === "container") && lanAccess === true && internetAccess === true;
const kept = ({ enabled, customRules, workloads, supernet }) => ({ enabled, customRules, workloads: workloads.every(standard) ? [] : workloads, supernet });
const before = await policy();
const PORT = 59_123, NAME = `Live ${process.pid}`;
/** What the kernel filters by now. */
const filtered = async () => (await run("nft", ["list", "ruleset"], { maxBuffer: 16 * 1024 * 1024 })).stdout.includes(String(PORT));
const mine = async () => (await policy()).customRules.find((rule) => rule.name === NAME);
const FIREWALL = '[data-testid="firewall-settings-panel"]', SECURITY = '[data-testid="security-settings-panel"]', DISKS = '[data-testid="disks-settings-panel"]';
const ruleRow = `[...document.querySelectorAll("#fw-custom-rules-container > *")].find((row) => row.textContent.includes(${JSON.stringify(NAME)}))`;

/** With the page's own buttons, while Settings is still unlocked. */
const putBack = async () => {
  if (!app.target || JSON.stringify(kept(await policy())) === JSON.stringify(kept(before))) return;
  await clickPage("firewall");
  await shown(`${ruleRow}?.querySelector(".btn-delete-custom-rule").click(); return true;`);
  await click(`#fw-master-toggle-group [data-val="${before.enabled}"]`);
  await click("#btn-workloads-mode-default");
  await app.until(async () => JSON.stringify(kept(await policy())) === JSON.stringify(kept(before)), "The firewall was not put back");
};
app.cleanup(async () => {
  assert.deepEqual(kept(await policy()), kept(before), "The firewall was not put back");
  assert.equal(await filtered(), false, "The port of the test is still filtered");
});

try {
  if (before.inForce !== true || kept(before).workloads.length || await filtered()) throw new Error("The firewall isn't on, isn't the standard one for boxes, or knows this script's port already");

  await app.test("A person unlocks Settings and sees the firewall as it is", { job: "firewall-status", way: "person" }, async () => {
    await unlocked();
    assert.equal(await shown(`return document.querySelector("#fw-master-toggle-group .fw-toggle-btn.active").dataset.val;`), "true");
  });

  // ---- Rules ----
  await app.test("A person blocks a port, and the computer filters it", { job: "firewall-rules", way: "person" }, async () => {
    await click("#btn-add-custom-rule");
    await app.person([
      { action: "type", selector: "#form-add-fw-rule [name=name]", value: NAME }, { action: "type", selector: "#form-add-fw-rule [name=port]", value: String(PORT) },
      { action: "click", selector: "#form-add-fw-rule [type=submit]" },
    ]);
    const rule = await app.until(mine, "The rule was not kept");
    assert.deepEqual([rule.port, rule.protocol, rule.direction, rule.action, rule.enabled], [PORT, "tcp", "inbound", "drop", true]);
    await app.until(filtered, "The port isn't filtered");
  });
  await app.test("A rule that names no port is refused, and the others stay", { job: "firewall-rules", way: "failure" }, async () => {
    const now = kept(await policy());
    await click("#btn-add-custom-rule");
    await app.person([{ action: "type", selector: "#form-add-fw-rule [name=name]", value: `${NAME} B` }, { action: "click", selector: "#form-add-fw-rule [type=submit]" }]);
    assert.equal(await shown('return Boolean(document.querySelector("#form-add-fw-rule"));'), true, "The question closed without a port");
    await click(".firewall-rule-modal .btn-close-modal");
    assert.deepEqual(kept(await policy()), now);
  });

  // ---- What boxes may reach ----
  await app.test("A person changes what boxes may reach, then goes back to the standard", { job: "firewall-box-access", way: "person" }, async () => {
    await click("#btn-workloads-mode-custom");
    const zone = await shown('const group = document.querySelector(".fw-zone-toggle-group"); return { zone: group.dataset.zone, field: group.dataset.field, on: group.querySelector(".active").dataset.val === "true" };');
    const now = async () => (await policy()).workloads.find((item) => item.zone === zone.zone)?.[zone.field];
    const group = `.fw-zone-toggle-group[data-zone="${zone.zone}"][data-field="${zone.field}"]`;
    await click(`${group} [data-val="${!zone.on}"]`);
    await app.until(async () => await now() === !zone.on, "The choice was not kept");
    await click("#btn-workloads-mode-default");
    await app.until(async () => await now() === zone.on, "The standard did not come back");
    assert.ok(await mine(), "The rule was lost");
  });

  // ---- Off and on ----
  await app.test("A person turns the firewall off and on again", { job: "firewall-turn-on-off", way: "person" }, async () => {
    await click('#fw-master-toggle-group [data-val="false"]');
    await app.until(async () => { const now = await policy(); return now.enabled === false && now.inForce === false; }, "The firewall stayed on");
    assert.equal(await filtered(), false);
    await click('#fw-master-toggle-group [data-val="true"]');
    await app.until(async () => { const now = await policy(); return now.enabled === true && now.inForce === true; }, "The firewall did not come back");
    await app.until(filtered, "The rule doesn't work after the firewall came back");
  });
  await app.test("The firewall isn't changed without an administrator", { job: ["firewall-rules", "firewall-turn-on-off", "firewall-box-access"], way: "failure" }, async () => {
    const now = kept(await policy());
    await assert.rejects(app.rpc("FirewallRpc.configure", { ...now, workloads: before.workloads })); // what is there already, should it be let through
    assert.deepEqual(kept(await policy()), now);
  });

  // ---- Security ----
  await app.test("A person sees whether files can be checked", { job: "security-status", way: "person" }, async () => {
    await clickPage("security");
    assert.equal(await shown(`return document.querySelector(${JSON.stringify(SECURITY)}).getClientRects().length > 0;`), true);
  });
  const scratch = await app.scratch(), folder = path.join(scratch, "check");
  await mkdir(folder);
  for (const place of [scratch, folder]) await chmod(place, 0o755); // the check runs as the person
  const check = async (target) => {
    await click("#btn-open-scan-dialog");
    await app.person([{ action: "click", selector: "#radio-custom-scan" }, { action: "type", selector: "#input-custom-scan-path", value: target }, { action: "click", selector: "#btn-start-scan" }]);
  };
  const result = async () => {
    const words = await app.until(() => shown('return document.querySelector(".scan-result-modal")?.textContent.replace(/\\s+/gu, " ").trim() || null;'), "No result is shown", 180_000);
    await click(".scan-result-modal .btn-close-modal");
    return words;
  };
  await app.test("A person checks a folder: first it is clean, then a harmful file in it is named", { job: "security-scan", way: "person" }, async () => {
    await writeFile(path.join(folder, "clean.txt"), "A text of the test.\n", { mode: 0o644 });
    await check(folder);
    const clean = await result();
    // The harmless file every virus scanner knows, in two parts so that this script isn't taken for it.
    await writeFile(path.join(folder, "known-test-file.com"), ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-", "ANTIVIRUS-TEST-FILE!$H+H*"].join(""), { mode: 0o644 });
    await check(folder);
    const found = await result();
    assert.ok(!clean.includes("known-test-file.com") && found.includes("known-test-file.com"), `The result doesn't name the file: ${found.slice(0, 200)}`);
  });
  await app.test("A folder that isn't there is named, not called clean", { job: "security-scan", way: "failure" }, async () => {
    await check(`${folder}-gone`);
    await app.until(async () => (await app.overlay([{ action: "eval", code: "return document.body.textContent;" }]))[0]?.includes(`${folder}-gone`), "The missing folder isn't named");
    await app.overlay([{ action: "click", selector: ".oud-actions .oud-btn" }]);
    assert.equal(await shown('return Boolean(document.querySelector(".scan-result-modal"));'), false);
  });
  await app.test("Without an administrator no files are checked and no signatures fetched", { job: ["security-scan", "security-update-signatures"], way: "failure" }, async () => {
    await assert.rejects(app.rpc("SecurityRpc.scanTarget", { targetPath: folder, scanType: "custom" }));
    await assert.rejects(app.rpc("SecurityRpc.updateSignatures"));
  });
  await app.test("A person refreshes the signatures", { job: "security-update-signatures", way: "person" }, async () => {
    const was = await app.rpc("SecurityRpc.getStatus");
    await click("#btn-update-signatures");
    await app.until(() => shown('return document.body.textContent.includes("Signatures updated successfully!");'), "No success was reported", 180_000);
    const now = await app.rpc("SecurityRpc.getStatus");
    assert.ok(now.signatureCount > 0 && now.lastUpdated >= was.lastUpdated && now.signaturesOutdated === false, JSON.stringify(now));
  });
  if (!await shown('return Boolean(document.querySelector("#sec-master-toggle-group")?.getClientRects().length);')) app.notRun("Protection of arriving files on and off", { job: "security-turn-on-off", way: "person" }, "Nothing checks arriving files yet, so the page offers no switch");
  else await app.test("A person turns the protection off and on again", { job: "security-turn-on-off", way: "person" }, async () => {
    const { enabled } = await app.rpc("SecurityRpc.getIngressConfig");
    for (const value of [!enabled, enabled]) {
      await click(`#sec-master-toggle-group [data-val="${value}"]`);
      await app.until(async () => (await app.rpc("SecurityRpc.getIngressConfig")).enabled === value, `The choice ${value} was not kept`);
    }
  });

  // ---- Disks: nothing here writes to a drive ----
  const systemDrive = async () => {
    const all = (await app.rpc("DiskRpc.inventory")).devices, mounted = all.find((drive) => /"mountpoints?":(?:\[[^\]]*)?"\/"/u.test(JSON.stringify(drive)));
    return all.find((drive) => drive.type === "disk" && mounted?.deviceId.startsWith(`${drive.deviceId}/`)) || mounted;
  };
  const seesDrives = async () => {
    assert.equal(await clickPage("disks"), "ready");
    const system = await systemDrive();
    assert.ok(system, "No drive holds the running system");
    await app.until(() => shown(`return document.querySelector(${JSON.stringify(DISKS)})?.textContent.includes(${JSON.stringify(system.model || system.name)});`), "The page doesn't name the drive");
    assert.equal(await shown(`return [...document.querySelectorAll(".btn-format-disk")].some((button) => button.dataset.id === ${JSON.stringify(system.deviceId)});`), false, "The running system's drive can be formatted");
  };
  await app.test("A person sees the drives, and the one the system runs from can't be formatted", { job: ["disks-list", "disks-plugged-in"], way: "person" }, seesDrives);

  // ---- Closed and opened again: one more unlock ----
  await app.test("After closing Settings it is locked again, and rules, drives and signatures are as they were", { job: ["firewall-rules", "firewall-status", "firewall-turn-on-off", "firewall-box-access", "security-status", "security-update-signatures", "disks-list", "disks-plugged-in"], way: "reopen" }, async () => {
    const { signatureCount } = await app.rpc("SecurityRpc.getStatus");
    await app.close();
    await unlocked();
    await app.until(() => shown(`return Boolean(${ruleRow});`), "The rule isn't shown");
    assert.equal(await shown(`return document.querySelector(${JSON.stringify(FIREWALL)}).querySelector("#fw-master-toggle-group .active").dataset.val;`), "true");
    await seesDrives();
    await clickPage("security");
    assert.equal((await app.rpc("SecurityRpc.getStatus")).signatureCount, signatureCount);
    // The rule goes the way a person removes it.
    await clickPage("firewall");
    await app.until(() => shown(`const button = ${ruleRow}?.querySelector(".btn-delete-custom-rule"); button?.click(); return Boolean(button);`), "The rule has no button to remove it");
    await app.until(async () => !(await mine()) && !(await filtered()), "The rule is still there");
  });

  app.notRun("Remote login on and off", { job: "firewall-remote-login", way: "person" }, "The tests reach a real computer through it; tried in a virtual machine");
  app.notRun("Files in quarantine", { job: ["security-quarantine-delete", "security-quarantine-release"], way: "person" }, "Only a restored backup puts a file there: just backup-qual tries it");
  app.notRun("The Assistant changes them", { job: ["firewall-rules", "firewall-turn-on-off", "firewall-box-access", "security-scan", "security-update-signatures"], way: "assistant" }, "The Assistant's requests are tried with its own tests");
} finally {
  await putBack().catch((error) => process.stderr.write(`The firewall was not put back: ${error.message}\n`)); // the clean-up says what is left
  await app.finish();
}
