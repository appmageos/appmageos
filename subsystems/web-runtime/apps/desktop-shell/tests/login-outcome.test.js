// The login screen never says "Incorrect password" unless PAM said so.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { LoginAttempt, loginFailureReason, loginFailureText, firstBootFailure, firstBootFailureText, LOGIN_SLOW_AFTER_MS } from "../src/client/LoginOutcome.js";

const shellSource = fs.readFileSync(new URL("../src/client/components/login/OsLoginShell.js", import.meta.url), "utf8");
const loginRs = fs.readFileSync(new URL("../../../shell/src/login.rs", import.meta.url), "utf8");
const greetdRs = fs.readFileSync(new URL("../../../shell/src/greetd.rs", import.meta.url), "utf8");
const t = (key) => key;

function fakeTimers() {
  const timers = new Map(); let next = 1, now = 0;
  return {
    setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: (id) => timers.delete(id),
    advance(ms) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } },
  };
}

test("the login screen defines the hook the native greeter calls and has no timed 'Incorrect password'", () => {
  assert.match(loginRs, /window\.__appmageLoginFailed && window\.__appmageLoginFailed\(\{escaped\}\)/);
  assert.match(shellSource, /window\.__appmageLoginFailed = \(message\) =>/);
  const submit = shellSource.slice(shellSource.indexOf("// Authentication Form Submit"), shellSource.indexOf("const socket = this.appClient.socket"));
  assert.doesNotMatch(submit, /Incorrect password/, "the submit handler never decides the password was wrong");
  assert.doesNotMatch(submit, /setTimeout\(\(\) => \{\s*loginMsg/, "no timer turns waiting into a failure");
  assert.match(submit, /loginAttempt\.start\(\)/);
});

test("greetd.rs failure strings map to reasons; only PAM's authentication failure is a wrong password", () => {
  // The prefixes the greeter really sends (greetd.rs).
  for (const prefix of ["Auth failed: {} - {}", "Session creation failed: {} - {}", "Failed to start session: {} - {}", "Failed to connect to greetd socket: {}"]) {
    assert.ok(greetdRs.includes(prefix), prefix);
  }
  assert.deepEqual(loginFailureReason("Auth failed: auth_error - Authentication failure"), { code: "wrong-password", wrongPassword: true });
  // pam_systemd_home's own refusal, then it asks again; a second question without it is not a wrong password.
  assert.deepEqual(loginFailureReason("Auth failed: auth_error - Password incorrect or not sufficient for authentication of this account."), { code: "wrong-password", wrongPassword: true });
  assert.ok(greetdRs.includes("asked for more than the password"));
  assert.deepEqual(loginFailureReason("Auth failed: error - asked for more than the password"), { code: "account-unavailable", wrongPassword: false });
  assert.equal(loginFailureReason("Auth failed: auth_error - Have exhausted maximum number of retries for service").code, "too-many-attempts");
  assert.equal(loginFailureReason("Auth failed: auth_error - User account has expired").code, "account-expired");
  assert.equal(loginFailureReason("Auth failed: auth_error - Permission denied").code, "account-unavailable");
  assert.equal(loginFailureReason("Auth failed: error - pam_open_session: SESSION_ERR").code, "account-unavailable");
  assert.equal(loginFailureReason("Session creation failed: error - a session is already being configured").code, "busy");
  assert.equal(loginFailureReason("Failed to start session: error - exec failed").code, "session-start-failed");
  assert.equal(loginFailureReason("Failed to connect to greetd socket: No such file or directory (os error 2)").code, "service-unavailable");
  assert.equal(loginFailureReason("early eof").code, "service-unavailable");
  for (const raw of ["Session creation failed: error - x", "Failed to start session: error - y", "early eof", "Auth failed: error - z"]) {
    assert.equal(loginFailureReason(raw).wrongPassword, false, raw);
    assert.notEqual(loginFailureText(loginFailureReason(raw).code, t), "Incorrect password. Please try again.", raw);
  }
  assert.equal(loginFailureText("wrong-password", t), "Incorrect password. Please try again.");
});

test("a slow first sign-in says it is still setting up, never that the password was wrong", () => {
  const timers = fakeTimers(); const events = [];
  const attempt = new LoginAttempt({ ...timers, onSlow: () => events.push("slow"), onFailed: (r) => events.push(r.code) });
  attempt.start();
  timers.advance(3000);
  assert.deepEqual(events, [], "nothing is reported after 3 s");
  timers.advance(LOGIN_SLOW_AFTER_MS);
  assert.deepEqual(events, ["slow"]);
  assert.equal(attempt.pending, true, "a late answer from the greeter is still shown");
  attempt.fail("Auth failed: auth_error - Authentication failure");
  assert.deepEqual(events, ["slow", "wrong-password"]);
  assert.equal(attempt.fail("Auth failed: auth_error - Authentication failure"), null, "no attempt pending, nothing shown");
  attempt.start(); attempt.fail("Failed to start session: error - x"); timers.advance(LOGIN_SLOW_AFTER_MS * 2);
  assert.deepEqual(events.slice(2), ["session-start-failed"], "a reported failure cancels the slow notice");
});

test("a failed first-boot setup is shown with a plain reason", () => {
  assert.equal(firstBootFailure({ state: "ok" }), null);
  assert.equal(firstBootFailure(null), null);
  const install = firstBootFailure({ state: "failed", source: "firstboot", code: "install-incomplete" });
  assert.match(firstBootFailureText(install, t), /installation did not finish/);
  assert.match(firstBootFailureText(firstBootFailure({ state: "failed", source: "firstboot", code: "storage-timeout" }), t), /storage could not be prepared/);
  assert.match(firstBootFailureText(firstBootFailure({ state: "failed", source: "firstboot", code: "hostname-failed" }), t), /did not finish/);
  assert.match(firstBootFailureText(firstBootFailure({ state: "failed", source: "provisioning", code: "x" }), t), /organization/);
  for (const text of [firstBootFailureText(install, t)]) assert.doesNotMatch(text, /install-incomplete|\/var|json/);
  assert.match(shellSource, /OSConfigurationRpc\.getFirstBootStatus/);
  assert.match(shellSource, /id="login-firstboot-retry"/);
});

test("the default timers never run window.setTimeout with a LoginAttempt as this (WebKit throws)", () => {
  // WebKit's window.setTimeout/clearTimeout refuse any other receiver; Node's do not, so model it.
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const strict = (real) => function (...args) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Can only call Window.setTimeout on instances of Window");
    return real(...args);
  };
  globalThis.setTimeout = strict(realSet); globalThis.clearTimeout = strict(realClear);
  try {
    const attempt = new LoginAttempt({ onSlow() {}, onFailed() {} });
    assert.doesNotThrow(() => attempt.start());
    assert.equal(attempt.pending, true);
    assert.doesNotThrow(() => attempt.cancel());
  } finally {
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear;
  }
});
