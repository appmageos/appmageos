// The Assistant can guide an install, but making a plan (it carries the
// new account's password) and running one (it erases or writes a disk) stay the person's own clicks.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/server/rpc/InstallerRpc.js", import.meta.url), "utf8");

function decoratorFor(method) {
  const at = source.indexOf(`async ${method}(`);
  assert.ok(at > 0, `${method} exists`);
  const start = source.lastIndexOf("@rpcMethod(", at);
  return source.slice(start, at);
}

test("plans and their execution are never reachable by the Assistant", () => {
  for (const method of ["createErasePlan", "createPortablePlan", "createCoexistPlan", "createManualPlan", "createReinstallPlan", "executePlan", "executePortablePlan"]) {
    assert.match(decoratorFor(method), /agent: false/u, `${method} must be agent: false`);
  }
});

test("the Assistant can still read what it needs to guide the person", () => {
  for (const method of ["getStatus", "listDisks", "checkPartitionChoices", "getExecutionProgress"]) {
    assert.doesNotMatch(decoratorFor(method), /agent: false/u, `${method} stays readable`);
  }
});

const { OsInstallerApp } = await import("../src/client/components/OsInstallerApp.js");
const { renderInstallOptions, installOptions } = await import("../src/client/components/InstallOptions.js");
const { renderStrategyForm } = await import("../src/client/components/CoexistencePanel.js");
const { renderManualPanel } = await import("../src/client/components/ManualPartitionsPanel.js");
const { renderEncryptionChoice } = await import("../src/client/components/EncryptionChoice.js");
const { renderComesWithYou } = await import("../src/client/components/ComesWithYou.js");

/** Whether the control sits on or inside an element only the person may press. */
function personOnly(html, control) {
  const open = [];
  for (const tag of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>/gu)) {
    if (tag[1]) { while (open.length && open.pop().name !== tag[2]); continue; }
    const marked = /\bdata-human-only\b/u.test(tag[3]) || open.some(item => item.marked);
    if (tag[0].includes(control)) return marked;
    if (!["input", "img", "br"].includes(tag[2])) open.push({ name: tag[2], marked });
  }
  throw new Error(`${control} is not on the page`);
}

test("the way to install, space, partitions, encryption and the account can't be pressed or typed by the Assistant", () => {
  const esp = { type: "part", path: "/dev/sda1", parttype: "c12a7328-f81f-11d2-ba4b-00a0c93ec93b", size: 5e8 };
  const disk = { stableId: "d", model: "Test", size: 512e9, eligible: true, estimatedFreeBytes: 60e9, children: [esp], detectedOperatingSystems: [{ name: "Windows 11", partition: "/dev/sda3" }] };
  assert.ok(personOnly(renderInstallOptions(installOptions([disk], {}), null), 'value="erase:d"'));
  assert.ok(personOnly(renderStrategyForm(disk, { useFreeSpaceBytes: 5e10, shrink: null }), 'id="coexist-space-range"'));
  const answer = { rows: [{ id: "p1", kind: "part", number: 1, sizeBytes: 9e9, choices: ["keep", "use"] }], problems: [], notices: [], space: { markedBytes: 0 } };
  assert.ok(personOnly(renderManualPanel({ answer }), 'data-partition-choice="p1"'));
  assert.ok(personOnly(renderEncryptionChoice({ encryption: { available: true, enabled: false } }), 'id="installer-encrypt"'));
  const carry = renderComesWithYou({ summary: {}, account: "a@example.com", open: true });
  for (const name of ["settings", "keepSignedIn"]) assert.ok(personOnly(carry, `data-carry="${name}"`), name);
  const page = Object.assign(Object.create(OsInstallerApp.prototype), { t: key => key, selectedOption: () => ({ kind: "erase" }), canLeaveHow: () => true, isShowingInstallProgress: () => false, profile: { timezone: "UTC" } });
  const navigation = (view, returnView = null) => Object.assign(page, { view, returnView }).renderNavigation();
  assert.ok(personOnly(navigation("how"), 'id="installer-how-continue"'));
  assert.ok(personOnly(navigation("who"), 'form="installer-profile-form"'));
  assert.ok(personOnly(navigation("review"), 'id="installer-install-now"'));
  assert.ok(personOnly(navigation("language", "review"), 'form="installer-language-form"'), "going back to Review can make a new plan");
  assert.ok(personOnly(navigation("language", "review"), 'data-installer-view="review"'));
  assert.equal(personOnly(navigation("language"), 'form="installer-language-form"'), false);
});

test("a plan that changed while the person was being asked is never installed", async () => {
  const ran = [];
  const app = Object.assign(Object.create(OsInstallerApp.prototype), { plan: { id: "confirmed" }, selectedOption: () => ({ kind: "erase" }), planExpired: () => false,
    installConfirmation: () => ({}), render() {}, executePlanNow: async id => { ran.push(id); } });
  app.confirmInstall = async () => { assert.equal(app._confirming, true); app.plan = { id: "another" }; return true; };
  await app.installNow();
  assert.deepEqual(ran, []);
  app.plan = { id: "confirmed" }; app.confirmInstall = async () => true;
  await app.installNow();
  assert.deepEqual(ran, ["confirmed"]);
  assert.equal(app._confirming, false);
});
