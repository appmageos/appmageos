// A person's own password is checked by PAM (appmage-pam-auth) as that person, on stdin, with wrong answers counted.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PASSWORD_HELPER, PasswordAttempts, verifyOwnPassword } from "../src/server/helpers/own-password.js";

const appServer = { getService: async () => ({ getCurrentUser: () => ({ username: "alice" }) }) };
const quiet = { warn() {}, error() {} };

function setup(answer) {
  const calls = [];
  const clock = { now: 1_000_000 };
  const attempts = new PasswordAttempts({ now: () => clock.now });
  const state = { answer };
  const run = async (file, args, { input }) => { calls.push({ file, args, input }); return { code: state.answer }; };
  return { calls, clock, state, attempts, ask: (password, log = quiet) => verifyOwnPassword(appServer, password, { run, attempts, log }) };
}

test("PAM's helper decides, for the signed-in account only, with the password on stdin", async () => {
  const { calls, state, ask } = setup(0);
  assert.equal(await ask("s3cret pass"), true);
  assert.deepEqual(calls, [{ file: PASSWORD_HELPER, args: ["alice"], input: "s3cret pass" }]);
  assert.equal(PASSWORD_HELPER, "/usr/bin/appmage-pam-auth");
  assert.equal(await ask(""), false);
  assert.equal(await ask("a\0b"), false);
  assert.equal(calls.length, 1, "an empty or cut-off password never reaches the helper");
  state.answer = 1;
  assert.equal(await ask("bad"), false);
});

test("wrong answers are counted and then wait, and the wait ends by itself", async () => {
  const { calls, clock, state, ask } = setup(1);
  for (let i = 0; i < 5; i += 1) assert.equal(await ask("bad"), false);
  state.answer = 0;
  await assert.rejects(ask("right"), { code: "TOO_MANY_ATTEMPTS", retryAfterSeconds: 15 });
  assert.equal(calls.length, 5, "nothing is checked during the wait");
  clock.now += 15_000;
  assert.equal(await ask("right"), true);
  state.answer = 1;
  assert.equal(await ask("bad"), false, "a right answer clears the count");
  assert.equal(await ask("bad"), false);
});

test("many at once are checked one after another, so none slips past the count", async () => {
  const { calls, ask } = setup(1);
  const answers = await Promise.allSettled(Array.from({ length: 20 }, () => ask("bad")));
  assert.equal(calls.length, 5);
  assert.equal(answers.filter((a) => a.reason?.code === "TOO_MANY_ATTEMPTS").length, 15);
});

test("a check that could not run is neither right, wrong nor counted, and logs no detail", async () => {
  const { state, ask } = setup(124);
  const lines = [];
  const log = { warn: (...a) => lines.push(JSON.stringify(a)), error: (...a) => lines.push(JSON.stringify(a)) };
  for (let i = 0; i < 8; i += 1) await assert.rejects(ask("pw-typed", log), { code: "PASSWORD_CHECK_UNAVAILABLE" });
  state.answer = 0;
  assert.equal(await ask("pw-typed", log), true);
  assert.equal(lines.length, 8);
  for (const line of lines) assert.doesNotMatch(line, /pw-typed|alice/);
});

test("the lock screen asks the same check, and the gateway checks no password", async () => {
  const read = (file) => readFile(new URL(file, import.meta.url), "utf8");
  assert.match(await read("../src/server/rpc/AuthRpc.js"), /async unlock\(\{ password \}\) \{[\s\S]{0,120}return verifyOwnPassword\(this\.appServer, password\);/);
  assert.doesNotMatch(await read("../../user-session-server/src/gateway/GatewayServer.js"), /password/iu);
});
