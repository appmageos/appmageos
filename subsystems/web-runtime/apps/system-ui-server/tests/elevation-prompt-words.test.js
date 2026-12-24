// What the administrator password dialog says, and which requests share one prompt
// (privilege-elevation-and-root-execution.md, "Authentication and grant lifetime").
import test from "node:test";
import assert from "node:assert/strict";
import { DesktopComponentBase } from "../src/client/components/DesktopComponentBase.js";

function prompt(answer = {}) {
  const seen = { rpc: [], dialogs: [] };
  const base = Object.assign(Object.create(DesktopComponentBase.prototype), {
    t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]),
    rpc: async (_method, payload) => { seen.rpc.push(payload); return payload.password ? answer : { requiresPassword: true, user: { username: "ravi" }, ...answer }; },
    promptDialog: async (message, options) => { const dialog = { message, options }; seen.dialogs.push(dialog); await new Promise((done) => { dialog.done = done; }); return `token-${seen.dialogs.length}`; },
  });
  return { base, seen };
}
const settle = () => new Promise((done) => setTimeout(done, 5));
globalThis.window ||= globalThis;

test("the dialog says when the approval covers more than the command it names", async () => {
  for (const series of [true, false]) {
    const { base, seen } = prompt(series ? { series } : {});
    base.requestElevationForApp({ id: `app-${series}` }, ["agent.run-privileged"], { reason: "Runs dmesg" });
    await settle();
    assert.equal(/every other administrator command the Assistant runs/u.test(seen.dialogs[0].message), series);
    seen.dialogs[0].done();
  }
});

test("a wait is not shown as a wrong password", async () => {
  const said = async (answer) => {
    const { base, seen } = prompt({ granted: false, ...answer });
    base.requestElevationForApp({ id: `app-${answer.code}-${answer.retryAfterSeconds}` }, ["settings.system"]);
    await settle();
    const { reason } = await seen.dialogs[0].options.validate("pw");
    seen.dialogs[0].done();
    return reason;
  };
  assert.equal(await said({ code: "wrong-password" }), "Incorrect password. Try again.");
  assert.equal(await said({ code: "too-many-attempts", retryAfterSeconds: 65 }), "Too many attempts. Try again in 1:05.");
  assert.match(await said({ code: "too-many-attempts" }), /Wait a few minutes/u);
  assert.match(await said({ code: "busy" }), /already being checked/u);
});

test("two requests of the Assistant never share one password prompt; the same one does", async () => {
  const { base, seen } = prompt();
  const ask = (approvalId) => base.requestElevationForApp({ id: "org.appmage.Agent" }, ["agent.run-privileged"], { approvalId });
  const answers = [ask("one"), ask("one"), ask("two")];
  await settle();
  assert.equal(seen.dialogs.length, 1);
  seen.dialogs[0].done();
  await settle();
  assert.equal(seen.dialogs.length, 2);
  seen.dialogs[1].done();
  assert.deepEqual(await Promise.all(answers), ["token-1", "token-1", "token-2"]);
  assert.deepEqual(seen.rpc.map((payload) => payload.approvalId), ["one", "two"]);
});
