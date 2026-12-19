// sync-p1 review: the recovery-code acknowledgement and automatic Wi-Fi joining are the person's
// own, enforced in the service (not only in the RPC or the UI). The acknowledgement is one-way per
// key generation; once given, every reveal needs the person's password.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { withHomes, computer, fakePortal, fakeSettings, DEFAULTS, pair } from "./helpers/sync-harness.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

test("the general sync settings don't carry the recovery acknowledgement or automatic Wi-Fi", () => withHomes(async (home) => {
  const svc = await computer({ portal: fakePortal(), home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await svc.setSync({ on: true });
  await assert.rejects(svc.setSync({ recoverySaved: true }), { code: "SYNC_PERSON_ONLY" });
  await assert.rejects(svc.setSync({ auto: { wifi: true } }), { code: "SYNC_PERSON_ONLY" });
  await svc.setSync({ auto: { apps: true } });
  assert.equal((await svc.status()).auto.apps, true);
  assert.equal((await svc.status()).auto.wifi, false);
}));

test("only the person acknowledges the recovery code or turns on automatic Wi-Fi, joins a network or sees the code", () => withHomes(async (home) => {
  const svc = await computer({ portal: fakePortal(), home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await svc.setSync({ on: true });
  await assert.rejects(runAsAgent(() => svc.acknowledgeRecovery()), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => svc.setWifiAutoJoin({ on: true })), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => svc.joinSyncedWifi({ ssid: "Home" })), { code: "HUMAN_ONLY" });
  await assert.rejects(runAsAgent(() => svc.syncCode()), { code: "HUMAN_ONLY" });
  await svc.setWifiAutoJoin({ on: true });
  assert.equal((await svc.status()).auto.wifi, true);
}));

test("the acknowledgement is one-way per key; every later reveal needs the password; a new key asks again", () => withHomes(async (home) => {
  const { first, second } = await pair(home);
  first.passwordCheck = async (pw) => pw === "right";
  assert.equal((await first.status()).recoverySaved, false);
  await first.acknowledgeRecovery();
  assert.equal((await first.status()).recoverySaved, true);
  assert.equal(typeof first.unacknowledgeRecovery, "undefined", "no way back for this key");
  await assert.rejects(first.syncCode(), { code: "SYNC_PASSWORD_NEEDED" });
  assert.ok((await first.syncCode({ password: "right" })).code);
  await assert.rejects(first.syncCode(), { code: "SYNC_PASSWORD_NEEDED" }, "every reveal, not only the first");
  // A rotation (new key generation) needs a new acknowledgement.
  await first.removeComputer({ computerId: (await second.loadState()).device.id });
  assert.equal((await first.status()).recoverySaved, false);
}));
