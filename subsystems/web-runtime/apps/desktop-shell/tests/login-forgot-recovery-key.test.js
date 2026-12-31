// Forgot password on the login screen (disk-encryption-and-home-storage.md Q5, §8): only an
// administrator on an encrypted computer is offered it, and it asks for this computer's recovery
// key (there are no per-account recovery keys any more). Root1 checks the key; the page only asks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { passwordResetFailureText, PASSWORD_RESET_WAIT_MS } from "../src/client/LoginOutcome.js";

const source = fs.readFileSync(new URL("../src/client/components/login/OsLoginShell.js", import.meta.url), "utf8");

test("the forgot-password link follows canResetWithRecoveryKey, not a per-account key", () => {
  assert.match(source, /#login-forgot-btn"\)\?\.classList\.toggle\("hidden", user\.canResetWithRecoveryKey !== true\)/);
  assert.match(source, /canResetWithRecoveryKey: u\.canResetWithRecoveryKey === true/);
  assert.equal(source.includes("hasRecoveryKey"), false);
});

test("a reset that is not confirmed yet sends the person to try the new password, in every language", () => {
  const codes = ["CHANGE_NOT_CONFIRMED", "BadSecret", "RateLimited", "Busy", "NotAuthorized", "NotEncrypted", "InvalidArgument", "OperationFailed", undefined];
  const said = passwordResetFailureText("CHANGE_NOT_CONFIRMED", (key) => key);
  assert.match(said, /may already be set.*try to sign in with it first/);
  assert.match(source, /return \{ error: passwordResetFailureText\(error\?\.code,/);
  for (const code of ["RPC_TIMEOUT", "TRANSPORT_DISCONNECTED"]) assert.equal(passwordResetFailureText(code, (key) => key), said, code);
  assert.notEqual(passwordResetFailureText("TRANSPORT_BACKPRESSURE", (key) => key), said, "it was never sent");
  const service = fs.readFileSync(new URL("../../system-ui-server/src/server/services/HomedUserService.js", import.meta.url), "utf8");
  const server = Number(/async resetWithRecoveryKey[\s\S]*?timeoutMs: ([\d_]+)/.exec(service)[1].replaceAll("_", ""));
  assert.ok(PASSWORD_RESET_WAIT_MS > server, `the page waits ${PASSWORD_RESET_WAIT_MS} ms, the server ${server} ms`);
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(fs.readFileSync(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    for (const code of codes) {
      const key = passwordResetFailureText(code, (text) => text);
      assert.ok(words[key], `${language}: ${key}`);
      if (language !== "en") assert.notEqual(words[key], key, `${language}: ${key}`);
    }
  }
});

test("the reset dialog asks for this computer's recovery key and still goes through Root1", () => {
  assert.match(source, /title: this\.t\("Enter this computer's recovery key"\)/);
  assert.match(source, /Only administrators can reset their password with this computer's recovery key\. The key is 64 letters and numbers in 8 groups\./);
  assert.match(source, /this\.rpc\("SystemRpc\.resetPasswordWithRecoveryKey", \{ username, recoveryKey: values\.recoveryKey, newPassword: values\.newPassword \}, \{ timeoutMs: PASSWORD_RESET_WAIT_MS \}\)/);
  assert.equal(/encrypted home|when this account was set up/.test(source), false);
});
