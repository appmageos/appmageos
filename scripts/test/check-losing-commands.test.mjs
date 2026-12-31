// scripts/check-losing-commands.mjs. Run: node --test scripts/test/check-losing-commands.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { losingCommandProblems } from "../check-losing-commands.mjs";

const command = (id, more = {}, properties = {}) => ({ id, risk: "local-write", inputSchema: { type: "object", properties }, ...more });
const apps = (...commands) => [{ id: "org.example.App", commands, controls: [] }];
const old = command("a.old", { risk: "destructive" });

test("a new command that can lose work needs document; one that can't, or takes it, is fine", () => {
  assert.deepEqual(losingCommandProblems(apps(old, command("a.read"), command("a.close", { loses: { discardChanges: true } }, { document: { type: "object" } })), { why: ["a.old"] }, 1), []);
  for (const added of [command("a.new", { risk: "destructive" }), command("a.new", { loses: { replace: true } })]) {
    const problems = losingCommandProblems(apps(old, added), { why: ["a.old"] }, 1);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /a\.new can discard or replace work/u);
  }
});

test("the list of exceptions only gets shorter", () => {
  const added = command("a.new", { risk: "destructive" });
  assert.match(losingCommandProblems(apps(old, added), { why: ["a.old", "a.new"] }, 1).join(), /only gets shorter/u);
  assert.match(losingCommandProblems(apps({ ...old, inputSchema: { properties: { document: {} } } }), { why: ["a.old"] }, 1).join(), /takes document now/u);
  assert.match(losingCommandProblems(apps(), { why: ["a.old"] }, 1).join(), /no command that loses work/u);
  assert.match(losingCommandProblems(apps(old), { why: ["a.old"] }, 2).join(), /lower AT_MOST/u);
  assert.match(losingCommandProblems(apps(old), { why: ["a.old"], other: ["a.old"] }, 2).join(), /twice/u);
});
