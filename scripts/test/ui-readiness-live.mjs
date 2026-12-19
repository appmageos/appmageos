// Fault injection is limited to a fresh owned window; real readiness CLI is under test.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import assert from "node:assert/strict";
const exec = promisify(execFile);
const uid = process.argv[2]; assert.match(uid || "", /^\d+$/);
const instance = `readiness-fixture-${crypto.randomUUID()}`;
const directory = await mkdtemp("/tmp/appmage-readiness-");
let target;
let ambiguityTested = false;
async function cli(args) {
  const { stdout } = await exec("os-cfg", [...args,"--uid",uid], {timeout:30000,maxBuffer:2*1024*1024});
  return JSON.parse(stdout);
}
const rpc = (method, params) => cli(["rpc","call",method,"--params-base64",Buffer.from(JSON.stringify(params)).toString("base64url")]);
async function inspect(code) {
  const file = `${directory}/phase.js`;
  await writeFile(file, `if (new URLSearchParams(location.search).get('windowInstanceId') !== ${JSON.stringify(instance)}) throw new Error('STALE_TARGET');\n${code}`);
  return cli(["ui","eval",file,"--surface",target.controllerInstanceId]);
}
async function waitFor(probe, message) {
  const end = Date.now()+15000;
  while (Date.now()<end) {
    const value = await probe(); if (value) return value;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw new Error(message);
}
try {
  await rpc("DesktopAppRegistryRpc.launchApp", {id:"org.appmage.Media",startupIntent:"new",windowInstanceId:instance});
  target = await waitFor(async()=> {
    const matches = (await cli(["ui","surfaces"])).filter(item=>item.appId==="org.appmage.Media" && item.windowInstanceId===instance);
    assert.ok(matches.length<=1);
    return matches[0]?.readinessPhase==="ready" ? matches[0] : null;
  },"Fixture Media did not become ready");
  const ready = await cli(["ui","wait-ready",target.controllerInstanceId,"--timeout","3000"]);
  assert.equal(ready.controllerInstanceId,target.controllerInstanceId); assert.equal(ready.generation,target.generation); assert.equal(ready.readinessPhase,"ready");
  if ((await cli(["ui","surfaces"])).filter(item=>item.surface===target.surface).length>1) {
    await assert.rejects(cli(["ui","wait-ready",target.surface,"--timeout","3000"]), error=>/AMBIGUOUS_TARGET/.test(error.stderr||""));
    ambiguityTested = true;
  }
  await inspect("window.__appmageUiController.setReadinessPhase('loading'); setTimeout(()=>window.__appmageUiController.setReadinessPhase('ready'),10000); return true;");
  await assert.rejects(cli(["ui","wait-ready",target.controllerInstanceId,"--timeout","400"]), error=>/TARGET_NOT_READY/.test(error.stderr||""));
  await inspect("window.__appmageUiController.setReadinessPhase('ready'); return true;");
  const restored = await cli(["ui","wait-ready",target.controllerInstanceId,"--timeout","3000"]);
  assert.equal(restored.generation,target.generation);
} finally {
  if (target && (await cli(["ui","surfaces"])).some(item=>item.controllerInstanceId===target.controllerInstanceId)) {
    await inspect("window.__appmageUiController.setReadinessPhase('ready'); if (!window.webkit?.messageHandlers?.appmageWindow) throw new Error('Native close unavailable'); setTimeout(()=>window.AppMageWindow.close(),100); return true;");
    await waitFor(async()=>!(await cli(["ui","surfaces"])).some(item=>item.controllerInstanceId===target.controllerInstanceId),"Owned fixture did not close");
  }
  await rm(directory,{recursive:true,force:true});
}
process.stdout.write(JSON.stringify({ok:true,scope:"exact ready target, loading rejection, owned fixture cleanup",ambiguityTested,controllerInstanceId:target.controllerInstanceId,generation:target.generation})+"\n");
