// The own-password check (lock screen and "Show recovery code"): the password reaches the PAM
// helper on stdin, never in argv; logs are fixed text, never the helper's output.
import test from "node:test";
import assert from "node:assert/strict";
import { verifyOwnPassword } from "../src/server/helpers/own-password.js";

const appServer = { getService: async () => ({ getCurrentUser: () => ({ username: "alice" }) }) };

function runner(exitCode, { stdout = "", stderr = "" } = {}) {
  const calls = [];
  const fn = async (file, args, { input }) => { calls.push({ file, args, input }); return { code: exitCode, stdout, stderr }; };
  fn.calls = calls;
  return fn;
}

test("root path: the password goes on stdin, not argv; the helper's answer decides", async () => {
  const ok = runner(0);
  assert.equal(await verifyOwnPassword(appServer, "s3cret pass", { root: true, run: ok, log: { warn() {}, error() {} } }), true);
  assert.deepEqual(ok.calls[0].args, ["/usr/local/bin/appmage-authenticate.py", "alice", "--stdin"]);
  assert.equal(ok.calls[0].input, "s3cret pass\n");
  assert.ok(!ok.calls[0].args.join(" ").includes("s3cret"));
  assert.equal(await verifyOwnPassword(appServer, "bad", { root: true, run: runner(1), log: { warn() {}, error() {} } }), false);
  assert.equal(await verifyOwnPassword(appServer, "", { root: true, run: ok }), false, "an empty password never reaches the helper");
  assert.equal(ok.calls.length, 1);
});

test("diagnostics are fixed text: neither the helper's output nor a delegated error is logged", async () => {
  const lines = [];
  const log = { warn: (...a) => lines.push(JSON.stringify(a)), error: (...a) => lines.push(JSON.stringify(a)) };
  await verifyOwnPassword(appServer, "pw-in-output", { root: true, run: runner(1, { stdout: "FAILURE pw-in-output", stderr: "Account 'alice' is locked" }), log });
  await verifyOwnPassword(appServer, "pw", { root: false, fetchImpl: async () => ({ ok: true, json: async () => ({ error: { message: "detail pw" } }) }), log });
  assert.ok(lines.length >= 2);
  for (const l of lines) assert.doesNotMatch(l, /pw-in-output|locked|alice|detail/);
});

test("unprivileged path delegates to the root service, as the lock screen always did", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([url, JSON.parse(init.body)]); return { ok: true, json: async () => ({ result: { success: true } }) }; };
  assert.equal(await verifyOwnPassword(appServer, "pw", { root: false, fetchImpl }), true);
  assert.deepEqual(seen[0], ["http://localhost:7070/rpc", { method: "AuthRpc.authenticate", params: { username: "alice", password: "pw" }, id: 1 }]);
});

test("lock-screen parity: AuthRpc.unlock is the same check", async () => {
  const src = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../src/server/rpc/AuthRpc.js", import.meta.url), "utf8"));
  assert.match(src, /async unlock\(\{ password \}\) \{[\s\S]{0,120}return verifyOwnPassword\(this\.appServer, password\);/);
});
