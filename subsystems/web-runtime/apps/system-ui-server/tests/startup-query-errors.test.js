import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const source = await readFile(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
const body = /async listStartupApps\(\) \{([\s\S]*?)\n  \}\n\n  @rpcMethod/u.exec(source)?.[1];
assert.ok(body, "the production startup query method must be tested");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const query = (readdir, readFile) => new AsyncFunction("readdir", "readFile", "path", body).bind({
  _getAutostartDir: async () => "/owned-fixture/autostart", log: { warn() {} }
}, readdir, readFile, path);

test("startup directory and entry read failures are not empty-list success", async () => {
  await assert.rejects(query(async () => { throw new Error("Denied"); }, async () => "")(), { code: "STARTUP_QUERY_FAILED" });
  await assert.rejects(query(async () => ["fixture.desktop"], async () => { throw new Error("Unreadable"); })(), { code: "STARTUP_QUERY_FAILED" });
});

test("successful empty startup directories and valid entries retain their existing shape", async () => {
  assert.deepEqual(await query(async () => [], async () => "")(), []);
  assert.deepEqual(await query(async () => ["ignore.txt", "fixture.desktop"], async () => "Name=Fixture\nExec=fixture\nComment=Test")(), [
    { id: "fixture.desktop", name: "Fixture", exec: "fixture", comment: "Test" }
  ]);
});
