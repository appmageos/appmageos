// Forgot password on the login screen (disk-encryption-and-home-storage.md Q5, §8): only an
// administrator on an encrypted computer is offered it, and it asks for this computer's recovery
// key (there are no per-account recovery keys any more). Root1 checks the key; the page only asks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const source = fs.readFileSync(new URL("../src/client/components/login/OsLoginShell.js", import.meta.url), "utf8");

test("the forgot-password link follows canResetWithRecoveryKey, not a per-account key", () => {
  assert.match(source, /#login-forgot-btn"\)\?\.classList\.toggle\("hidden", user\.canResetWithRecoveryKey !== true\)/);
  assert.match(source, /canResetWithRecoveryKey: u\.canResetWithRecoveryKey === true/);
  assert.equal(source.includes("hasRecoveryKey"), false);
});

test("the reset dialog asks for this computer's recovery key and still goes through Root1", () => {
  assert.match(source, /title: this\.t\("Enter this computer's recovery key"\)/);
  assert.match(source, /Only administrators can reset their password with this computer's recovery key\. The key is 64 letters and numbers in 8 groups\./);
  assert.match(source, /this\.rpc\("SystemRpc\.resetPasswordWithRecoveryKey", \{ username, recoveryKey: values\.recoveryKey, newPassword: values\.newPassword \}\)/);
  assert.equal(/encrypted home|when this account was set up/.test(source), false);
});
