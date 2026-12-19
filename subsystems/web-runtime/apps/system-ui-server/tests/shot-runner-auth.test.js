// Shot-list `auth` steps: wait for the host's `just instance auth-prompt` to answer an administrator prompt; the step
// itself only reads dialog states and never handles a password.
import { test } from "node:test";
import assert from "node:assert/strict";
import { authSteps, runShotList, validateShotList } from "../src/bin/shot-runner.js";

const list = (step, extra = {}) => ({ project: "demo", takes: [{ id: "s12", lead: 0, tail: 0, steps: [{ ui: [{ action: "click", selector: "#btn-tab-unlock" }], surface: "app:settings" }, step], ...extra }] });

function fake({ dialogsAt = () => [] } = {}) {
  let t = 1_000_000;
  const calls = [];
  return {
    calls,
    opts: {
      call: async (method, params) => { calls.push([method, params]); return method === "StudioRpc.captureStop" ? { ok: true, data: { take: { quality: { ok: true } } } } : { ok: true, results: [{ ok: true }] }; },
      sleep: async ms => { t += ms; },
      now: () => t,
      authDialogs: async () => dialogsAt(t),
    },
  };
}
const prompt = (over) => ({ id: "d1", password: true, transactional: true, scopes: ["settings.system"], appName: "Settings", createdMs: 1_000_500, state: "validating", ...over });

test("validates auth steps", () => {
  assert.deepEqual(validateShotList(list({ auth: { expect: "settings.system" }, timeout: 60, mark: "unlocked" })), []);
  assert.deepEqual(validateShotList(list({ auth: {} })), []);
  assert.match(validateShotList(list({ auth: "settings" })).join(), /auth is an object/);
  assert.match(validateShotList(list({ auth: { expect: "a; reboot" } })).join(), /auth.expect/);
  assert.match(validateShotList(list({ auth: { expect: "x" }, timeout: 9999 })).join(), /timeout/);
});

test("waits until a prompt opened during the shot list is authorized, then marks it", async () => {
  const f = fake({ dialogsAt: t => [prompt({ state: t > 1_003_000 ? "authorized" : "validating" })] });
  const r = await runShotList(list({ auth: { expect: "settings.system" }, mark: "unlocked" }), { ...f.opts, log: () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(f.calls.some(([m, p]) => m === "StudioRpc.captureMark" && p.label === "unlocked"));
  assert.ok(!JSON.stringify(f.calls).match(/password|secret/i), "the step never sends a password anywhere");
});

test("fails at once when the password was refused, and after its timeout when nobody answers", async () => {
  const refused = fake({ dialogsAt: () => [prompt({ state: "failed", error: "Authentication failed." })] });
  const r1 = await runShotList(list({ auth: { expect: "settings" } }, { retries: 0 }), { ...refused.opts, dry: true });
  assert.match(r1.takes[0].error, /refused/);
  const silent = fake({ dialogsAt: () => [prompt({ state: "pending" })] });
  const r2 = await runShotList(list({ auth: { expect: "settings" }, timeout: 5 }, { retries: 0 }), { ...silent.opts, dry: true });
  assert.match(r2.takes[0].error, /no authorized administrator prompt within 5 s/);
});

test("an older authorization (before the shot list) or another action does not count", async () => {
  const f = fake({ dialogsAt: () => [prompt({ state: "authorized", createdMs: 1 }), prompt({ id: "d2", state: "authorized", scopes: ["disk.manage"] })] });
  const r = await runShotList(list({ auth: { expect: "settings" }, timeout: 3 }, { retries: 0 }), { ...f.opts, dry: true });
  assert.equal(r.ok, false);
});

test("without the dialog list (not os-cfg studio shoot) the step says what it needs", async () => {
  const f = fake();
  delete f.opts.authDialogs;
  const r = await runShotList(list({ auth: {} }, { retries: 0 }), { ...f.opts, dry: true });
  assert.match(r.takes[0].error, /os-cfg studio shoot/);
});

test("authSteps lists the auth steps the host must answer, in order", () => {
  const l = { project: "p", takes: [{ id: "a", setup: [{ auth: { expect: "x" } }], steps: [{ wait: 1 }, { auth: { expect: "y" } }] }, { id: "b", steps: [{ auth: {} }] }] };
  assert.deepEqual(authSteps(l).map(s => s.auth.expect ?? ""), ["x", "y", ""]);
  assert.deepEqual(authSteps(l, ["b"]).length, 1);
});
