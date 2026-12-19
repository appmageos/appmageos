// The Assistant can guide an install, but making a plan (it carries the
// new account's password) and running one (it erases or writes a disk) stay the person's own clicks.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/server/rpc/InstallerRpc.js", import.meta.url), "utf8");

function decoratorFor(method) {
  const at = source.indexOf(`async ${method}(`);
  assert.ok(at > 0, `${method} exists`);
  const start = source.lastIndexOf("@rpcMethod(", at);
  return source.slice(start, at);
}

test("plans and their execution are never reachable by the Assistant", () => {
  for (const method of ["createErasePlan", "createPortablePlan", "createCoexistPlan", "createReinstallPlan", "executePlan", "executePortablePlan"]) {
    assert.match(decoratorFor(method), /agent: false/u, `${method} must be agent: false`);
  }
});

test("the Assistant can still read what it needs to guide the person", () => {
  for (const method of ["getStatus", "listDisks", "getExecutionProgress"]) {
    assert.doesNotMatch(decoratorFor(method), /agent: false/u, `${method} stays readable`);
  }
});
