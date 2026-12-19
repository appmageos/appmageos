import test from "node:test";
import assert from "node:assert/strict";
import {closeOwnedAppFixture} from "./owned-app-fixture.mjs";

test("fixture cleanup closes only its exact native window once and awaits controller disappearance",async()=> {
  const own={appId:"app.a",windowInstanceId:"owned",id:1}, user={appId:"app.a",windowInstanceId:"user",id:2};
  let windows=[own,user],controllers=[own,user],clock=0;const calls=[];
  await closeOwnedAppFixture({appId:"app.a",windowInstanceId:"owned",listWindows:async()=>windows,surfaces:async()=>controllers,
    rpc:async(method,input)=>{calls.push({method,input});windows=[user];},now:()=>clock,
    sleep:async()=>{clock+=100;controllers=[user];}});
  assert.deepEqual(calls,[{method:"DesktopWindowRpc.performAction",input:{id:1,action:"close"}}]);
  assert.deepEqual(windows,[user]);assert.deepEqual(controllers,[user]);assert.equal(clock,100);
});
test("ambiguity, native failure and incomplete teardown remain failures",async()=> {
  const own={appId:"app.a",windowInstanceId:"owned",id:1};let calls=0,clock=0;
  const base={appId:"app.a",windowInstanceId:"owned",listWindows:async()=>[own],surfaces:async()=>[own],rpc:async()=>{calls++;},now:()=>clock,sleep:async()=>{clock+=100;},timeoutMs:100};
  await assert.rejects(closeOwnedAppFixture({...base,listWindows:async()=>[own,own]}),/AMBIGUOUS_TARGET/);assert.equal(calls,0);
  await assert.rejects(closeOwnedAppFixture({...base,rpc:async()=>{throw new Error("not authorized");}}),/not authorized/);
  await assert.rejects(closeOwnedAppFixture(base),/did not disappear/);assert.equal(calls,1);
});
