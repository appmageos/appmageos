// A call refused because the session ran out renews the session through the gateway and is tried once more. The page
// never handles the session's token, so nothing here reads one.
import test from "node:test";
import assert from "node:assert/strict";
import { DesktopComponentBase } from "../src/client/components/DesktopComponentBase.js";

function component(answers) {
  const calls = [];
  const quiet = { info() {}, warn() {}, error() {} };
  const base = Object.create(DesktopComponentBase.prototype, { log: { value: quiet } });
  base.appClient = { rpcClient: { call: async (...args) => {
    calls.push(args);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  } } };
  return { base, calls };
}
const refused = () => Object.assign(new Error("role"), { name: "RoleCheck" });

test("a refused call renews the session and is made once more", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => { requests.push([url, options]); return { ok: true, status: 200 }; });
  const { base, calls } = component([refused(), "done"]);
  assert.equal(await base.rpc("A.b", { c: 1 }), "done");
  assert.deepEqual(requests, [["/api/session/refresh", { method: "POST", credentials: "same-origin" }]]);
  assert.deepEqual(calls, [["A.b", { c: 1 }, {}, {}], ["A.b", { c: 1 }, {}, {}]]);

  const again = component([refused(), refused()]);
  await assert.rejects(again.base.rpc("A.b"), { name: "RoleCheck" });
  assert.equal(again.calls.length, 2, "never a loop");
});
