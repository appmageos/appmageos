import test from "node:test";
import assert from "node:assert/strict";
import {verifyNativeUi,verifySessionRuntime,activeSessionRuntimeUnits} from "../lib/app-sync-readiness.mjs";
import {readFile} from "node:fs/promises";
const ready = {controllerInstanceId:"ready",generation:1,readinessPhase:"ready"};
test("TASK-543: an existing failed runtime cannot be omitted and reported as a successful refresh", async () => {
  assert.deepEqual(activeSessionRuntimeUnits("user-session-server@1000.service loaded active running user runtime\n"), ["user-session-server@1000.service"]);
  assert.throws(() => activeSessionRuntimeUnits("● user-session-server@1000.service loaded failed failed user runtime\n"), {code:"SESSION_RUNTIME_NOT_READY"});
  assert.throws(() => activeSessionRuntimeUnits("user-session-server@1000.service loaded active running user runtime\nuser-session-server@1001.service loaded failed failed runtime\n"), {code:"SESSION_RUNTIME_NOT_READY"});
  const source=await readFile(new URL("../lib/app-sync-apply.mjs",import.meta.url),"utf8");
  assert.ok(source.includes('"--state=active,failed"'));
  assert.ok(source.indexOf("activeSessionRuntimeUnits(unitsText)") < source.indexOf('await run("systemd-sysext", ["unmerge"])'));
});
test("shared refresh requires real native UI readiness", async () => {
  const calls = [];
  assert.deepEqual(await verifyNativeUi(1000,{run:async (cmd,args)=>{calls.push([cmd,args]);return {stdout:JSON.stringify(ready)};},restartShell:()=>assert.fail("unexpected restart")}),ready);
  assert.deepEqual(calls[0], ["os-cfg",["ui","wait-ready","desktop","--uid","1000","--timeout","10000"]]);
});
test("one timed-out native startup gets one restart, never credentials or unlimited retries", async () => {
  let attempts=0, restarts=0;
  const run = async () => {if (++attempts===1) throw {stderr:"TARGET_NOT_READY"};return {stdout:JSON.stringify(ready)};};
  await verifyNativeUi(1000,{run,restartShell:async()=>{restarts++;}});
  assert.equal(attempts,2);assert.equal(restarts,1);
  attempts=0;restarts=0;
  await assert.rejects(verifyNativeUi(1000,{run:async()=>{attempts++;throw Object.assign(new Error("startup stalled"),{code:"TIMEOUT"});},restartShell:async()=>{restarts++;}}),/startup stalled/);
  assert.equal(attempts,2);assert.equal(restarts,1);
});
test("malformed readiness and unrelated runtime errors are not retried or called success", async () => {
  await assert.rejects(verifyNativeUi(1000,{run:async()=>({stdout:'{}'}),restartShell:()=>assert.fail("unexpected restart")}),{code:"UI_REFRESH_NOT_READY"});
  await assert.rejects(verifyNativeUi(1000,{run:async()=>{throw new Error("runtime source failed");},restartShell:()=>assert.fail("unexpected restart")}),/runtime source failed/);
});
test("production refresh waits for session RPC readiness before restarting the native desktop", async () => {
  const source=await readFile(new URL("../lib/app-sync-apply.mjs",import.meta.url),"utf8");
  const warm=source.indexOf('await verifySessionRuntime(uid');
  const native=source.indexOf('"restart", "appmage-session-agent.service", "appmage-desktop-shell.service"');
  const verify=source.indexOf('await verifyNativeUi(uid');
  assert.ok(warm>=0 && warm<native && native<verify);
  assert.ok(source.includes('const context = nativeSessions.get(unit)'));
});
test("session readiness waits for the actual socket before a bounded RPC, not systemd's running label", async () => {
  let time=0, probes=0, calls=0;
  await verifySessionRuntime(1000,{now:()=>time,sleep:async ms=>{time+=ms;},hasTransport:async()=>++probes>=3,
    run:async(cmd,args)=>{calls++;assert.equal(probes,3);assert.equal(cmd,"os-cfg");assert.equal(args[2],"UiControllerRpc.surfaces");}});
  assert.equal(calls,1);assert.equal(time,400);
  time=0;
  await assert.rejects(verifySessionRuntime(1000,{now:()=>time,sleep:async ms=>{time+=ms;},hasTransport:async()=>false,run:()=>assert.fail("RPC before socket")}),{code:"TIMEOUT"});
  assert.equal(time,20000);
});
