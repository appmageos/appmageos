import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../src/bin/os-cfg.js", import.meta.url), "utf8");
// callRpc and the two functions above it that it is made of
const start = source.indexOf("async function callRpcOrThrow(");
const end = source.indexOf("\n}\n", source.indexOf("async function callRpc(", start)) + 2;
assert.ok(start >= 0 && end > start, "production RPC dispatcher exists");

test("RPC discovery uses the actual non-root UID, including live-session UID below 1000", async () => {
  for (const [uid, override, expected] of [[953, undefined, "953"], [1001, undefined, "1001"], [0, undefined, "1000"], [953, "1002", "1002"]]) {
    let observed;
    const context = vm.createContext({
      process: { env: { APPMAGE_UID: override }, getuid: () => uid, exit: () => assert.fail("unexpected exit") },
      resolveUid: value => value,
      callDirectSessionRpc: async (target, method, params) => { observed = { target, method, params }; return { ok: true }; },
      printError: () => assert.fail("unexpected error")
    });
    vm.runInContext(source.slice(start, end), context);
    await vm.runInContext('callRpc("SystemFactsRpc.getFacts", { probe: true })', context);
    assert.equal(observed.target, expected);
    assert.equal(observed.method, "SystemFactsRpc.getFacts");
    assert.equal(observed.params.probe, true);
  }
});
