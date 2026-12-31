// A failed system update is told at once, and the notification gives the same translated reason as Settings.
import test from "node:test";
import assert from "node:assert/strict";
import { FAILURE_WORDS, updateFailureText } from "../src/client/components/OsUpdateFailure.js";
import OSUpdateService from "../src/server/services/OSUpdateService.js";
import { serverText } from "../src/server/desktop/serverText.js";

const UNCHANGED = "Your current system was not changed.";
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

function service(language, status) {
  const shown = [];
  const appServer = { getService: async (name) => {
    if (name === "OSConfigurationService") return { getSettings: async () => ({ language }) };
    if (name === "OSNotificationService") return { addNotification: async (n) => { shown.push(n); } };
    throw new Error(`unexpected service ${name}`);
  } };
  const updates = Object.create(OSUpdateService.prototype);
  Object.assign(updates, { appServer, log: quiet, _checkProblem: null, _lastNotifiedFor: null, _writeNotifiedState: async () => {},
    _rootctl: async () => updates.status });
  updates.status = { state: "FAILED", targetVersion: "0.3.1", ...status };
  return { updates, shown, appServer };
}

test("the notification gives Settings' reason for every code, in the person's language", async () => {
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    for (const failureCode of [...Object.keys(FAILURE_WORDS), "something-new"]) {
      const { updates, shown, appServer } = service(language, { failureCode, failureMessage: "objcopy: EROFS" });
      await updates._updateFailed();
      const t = await serverText(appServer);
      const reason = updateFailureText(t, updates.status);
      assert.equal(shown.length, 1);
      assert.equal(shown[0].text, `${reason} ${t(UNCHANGED)}`, `${language} ${failureCode}`);
      assert.doesNotMatch(JSON.stringify(shown[0]), /objcopy|EROFS/u);
      if (language !== "en") assert.ok(!shown[0].text.includes(FAILURE_WORDS[failureCode] || FAILURE_WORDS.failed) && !shown[0].text.includes(UNCHANGED), `${language} ${failureCode} is in English`);
    }
  }
});

test("too little space says how much is needed and free", async () => {
  const { updates, shown } = service("es", { failureCode: "no-space", failureNeedBytes: 4.5e9, failureFreeBytes: 2e9 });
  await updates._updateFailed();
  assert.match(shown[0].text, /necesita 4\.4 GB de espacio libre y hay 2\.0 GB/u);
});

test("the notice only opens Settings, where trying again asks an administrator", async () => {
  for (const failureCode of ["slot-too-small", "download"]) {
    const { updates, shown } = service("en", { failureCode });
    await updates._updateFailed();
    assert.deepEqual(shown[0].actions.map((a) => a.rpc), ["UpdateRpc.openSettings"], failureCode);
  }
});

test("each failure Root1 reports is told, the poll repeats none of them", async () => {
  const { updates, shown } = service("en", { failureCode: "download" });
  await updates._updateFailed();
  await updates._pollOnce();
  assert.equal(shown.length, 1, "the poll adds nothing");
  await updates._updateFailed();
  assert.equal(shown.length, 2, "a second try that fails the same way is told too");
  assert.equal(shown[0].id, shown[1].id, "and takes the place of the first notice");
  updates.status = { state: "PREPARING", targetVersion: "0.3.1" };
  await updates._updateFailed();
  assert.equal(shown.length, 2, "already trying again: no stale notice");
});

test("without the signal the poll still tells it, once", async () => {
  const { updates, shown } = service("en", { failureCode: "verify" });
  await updates._pollOnce();
  await updates._pollOnce();
  assert.equal(shown.length, 1);
});

test("a new version is told only when the person wants it, and told later once they do", async () => {
  const { updates, shown } = service("en", { state: "AVAILABLE" });
  let wants = false;
  updates.getPreferences = async () => ({ preferences: { notifyAvailable: wants } });
  await updates._pollOnce();
  assert.equal(shown.length, 0);
  updates.status = { state: "FAILED", targetVersion: "0.3.1", failureCode: "download" };
  await updates._pollOnce();
  assert.equal(shown.length, 1, "a failure is told whatever the switch says");
  wants = true;
  updates.status = { state: "AVAILABLE", targetVersion: "0.3.1" };
  await updates._pollOnce();
  assert.equal(shown.length, 2);
});
