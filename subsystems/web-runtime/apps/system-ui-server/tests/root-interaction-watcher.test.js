// appmage-rootctl ends the watcher on purpose when Root1 restarts and expects a new one. This service never started
// one, so after an update of Root1 a session heard of no new question from root until the next sign-in.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import RootInteractionService from "../src/server/services/RootInteractionService.js";

const until = async (what, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (what()) return true; await new Promise((resolve) => setTimeout(resolve, 5)); }
  return false;
};

function service(program) {
  const told = [], started = [];
  const made = new RootInteractionService({ io: { emit: (topic, data) => told.push([topic, data]) } }, {
    restartMs: [10, 20],
    spawnWatcher: () => { const child = program(started.length); started.push(child); return child; },
  });
  return { made, told, started };
}
const node = (code) => spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"] });
const watching = (id) => node(`console.log(JSON.stringify([{id:${id}}])); setInterval(() => {}, 1000)`);

test("a watcher that ended is started again and tells the questions as they are now", async () => {
  const { made, told, started } = service((n) => (n === 0 ? node("console.log(JSON.stringify([{id:0}])); process.exitCode = 75") : watching(n)));
  await made.initialize();
  try {
    assert.ok(await until(() => told.length === 2), "the second watcher speaks");
    assert.deepEqual(told, [["root-interactions-changed", [{ id: 0 }]], ["root-interactions-changed", [{ id: 1 }]]]);
    assert.equal(started.length, 2, "one at a time");
  } finally { await made.destroy(); }
});

test("one that could not be started is tried again", async () => {
  const { made, told } = service((n) => (n === 0 ? spawn("/nonexistent/program") : watching(n)));
  await made.initialize();
  try { assert.ok(await until(() => told.length === 1)); } finally { await made.destroy(); }
});

test("stopping the service ends the watcher and starts no other", async () => {
  const { made, told, started } = service(watching);
  await made.initialize();
  assert.ok(await until(() => told.length === 1));
  await made.destroy();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(started.length, 1);
  assert.notEqual(started[0].exitCode ?? started[0].signalCode, null);
});
