import test from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";

// s09c (2026-12-10): "Add a live ECG monitor at the top" -- the experiences guide has the Assistant edit
// <project>/src/entrypoints/<entrypoint>.js under $XDG_DATA_HOME/appmage/experience/projects, and read_file refused it
// as "outside the allowed file scope". The person's experiences are in scope like their projects.
test("the person's experience projects are in the Assistant's file scope", () => {
  const saved = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = "/var/lib/appmage/users/1000/data";
  try {
    const loop = Object.create(AgentToolLoop.prototype);
    loop.fileScopes = new Map();
    const scope = loop._scopeFor("t1", "/home/alex");
    const registry = Object.create(AgentToolRegistry.prototype);
    const file = "/var/lib/appmage/users/1000/data/appmage/experience/projects/default/src/entrypoints/human-anatomy.js";
    assert.deepEqual(registry._resolveInScope(file, scope), { resolved: file });
    assert.ok(registry._resolveInScope("/var/lib/appmage/users/1000/data/appmage/wallet/keys.json", scope).error, "the rest of the data folder stays out");
    assert.ok(scope.dataRoots.includes("/var/lib/appmage/users/1000/data/appmage/experience/projects"));
  } finally {
    if (saved === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = saved;
  }
});
