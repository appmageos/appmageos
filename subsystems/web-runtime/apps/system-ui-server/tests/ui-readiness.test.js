import test from "node:test";
import assert from "node:assert/strict";
import { readyUiTarget, waitForUiReady, exactUiTarget } from "../src/bin/ui-readiness.js";

test("resolved discovery metadata becomes an exact semantic target, not a retargetable query", () => {
  assert.deepEqual(exactUiTarget({ surface: "shell:system_overlay", appId: null, windowInstanceId: null,
    controllerInstanceId: "c", generation: 3, commands: [{ id: "command" }], readinessPhase: "ready" }),
    { surface: "shell:system_overlay", controllerInstanceId: "c", generation: 3 });
  assert.throws(() => exactUiTarget({ surface: "desktop" }), { code: "INVALID_TARGET" });
  assert.throws(() => exactUiTarget({ controllerInstanceId: "c", generation: NaN }), { code: "INVALID_TARGET" });
  assert.equal(exactUiTarget({controllerInstanceId:"c", generation:3, componentInstanceId:"pane-a"}).componentInstanceId, "pane-a");
  for (const bad of ["", 12, "x".repeat(201)]) assert.throws(() => exactUiTarget({controllerInstanceId:"c",generation:3,componentInstanceId:bad}), {code:"INVALID_TARGET"});
});

function clockedWait(states, timeout = 1000) {
  let time = 0;
  let index = 0;
  const budgets = [];
  return { budgets, run: () => waitForUiReady("app:media", { timeout, now: () => time,
    sleep: async ms => { time += ms; }, fetchSurfaces: async budget => {
      budgets.push(budget); return states[Math.min(index++, states.length - 1)];
    } }) };
}
const incarnation = phase => ({ surface: "app:media", controllerInstanceId: "a", generation: 1, readinessPhase: phase });

test("wait handles late registration and readiness without DOM assumptions", async () => {
  const ready = incarnation("ready");
  const wait = clockedWait([[], [incarnation("loading")], [ready]]);
  assert.equal(await wait.run(), ready);
  assert.deepEqual(wait.budgets, [1000, 800, 600]);
});
test("wait rejects replacement instead of retargeting", async () => {
  const wait = clockedWait([[incarnation("loading")], [{ ...incarnation("ready"), generation: 2 }]]);
  await assert.rejects(wait.run(), { code: "STALE_TARGET" });
});

test("readiness survives bounded backend restart races without retrying authorization errors", async () => {
  let time=0, calls=0;
  const ready=incarnation("ready");
  const target=await waitForUiReady("app:media", {timeout:1000, now:()=>time, sleep:async ms=>{time+=ms;},
    fetchSurfaces:async()=>{if (++calls===1) throw new Error("Timed out after 5000ms waiting for UiControllerRpc.surfaces");return [ready];}});
  assert.equal(target,ready);assert.equal(calls,2);
  await assert.rejects(waitForUiReady("app:media", {timeout:1000,fetchSurfaces:async()=>{throw Object.assign(new Error("denied"),{code:"ACCESS_DENIED"});}}),{code:"ACCESS_DENIED"});
  time=0;
  await assert.rejects(waitForUiReady("app:media", {timeout:300,now:()=>time,sleep:async ms=>{time+=ms;},fetchSurfaces:async()=>{throw {code:"ECONNRESET"};}}),
    error=>error.code==="TARGET_NOT_READY" && error.readinessPhase==="transport-unavailable");
});
test("wait preserves ambiguity and reports last readiness at a bounded deadline", async () => {
  await assert.rejects(clockedWait([[incarnation("ready"), { ...incarnation("ready"), controllerInstanceId: "b" }]]).run(), { code: "AMBIGUOUS_TARGET" });
  const wait = clockedWait([[incarnation("loading")]], 250);
  await assert.rejects(wait.run(), error => error.code === "TARGET_NOT_READY" && error.readinessPhase === "loading" && error.target.generation === 1);
  assert.deepEqual(wait.budgets, [250, 50]);
  await assert.rejects(clockedWait([[]], NaN).run(), { code: "INVALID_TIMEOUT" });
});
test("registration and DOM complete do not prove application readiness", () => {
  assert.equal(readyUiTarget([], "app:media"), null);
  assert.equal(readyUiTarget([{ surface:"app:media", readinessPhase:"loading", readyState:"complete" }], "app:media"), null);
  assert.equal(readyUiTarget([{ surface:"app:media", readinessPhase:"error" }], "app:media"), null);
  assert.equal(readyUiTarget([{ surface:"app:media" }], "app:media"), null);
});
test("ready target preserves exact incarnation", () => {
  const target = {surface:"app:media",controllerInstanceId:"controller-a",instanceId:"controller-a",generation:3,readinessPhase:"ready"};
  assert.equal(readyUiTarget([target], "app:media"), target);
  assert.equal(readyUiTarget([target], "controller-a"), target);
});
test("ambiguous names fail even if only one matching instance is ready", () => {
  const targets = [{surface:"app:media",controllerInstanceId:"a",readinessPhase:"loading"},{surface:"app:media",controllerInstanceId:"b",readinessPhase:"ready"}];
  assert.throws(() => readyUiTarget(targets,"app:media"), {code:"AMBIGUOUS_TARGET"});
  assert.equal(readyUiTarget(targets,"b"), targets[1]);
});
