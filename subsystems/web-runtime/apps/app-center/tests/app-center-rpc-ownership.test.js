import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {BUILTIN_APPS} from "../../system-ui-server/src/server/services/DesktopAppRegistryService.js";
import { agentSourceText } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const appId="org.appmage.AppCenter";
const read=relative=>readFile(new URL(relative,import.meta.url),"utf8");
test("App Center RPC ownership, commands and Markdown derive from actual package source",async()=>{
  const [rpc,component,model,guide,apps,rpcs]=await Promise.all([
    read("../../system-ui-server/src/server/rpc/AppCenterRpc.js"),
    read("../src/client/components/OsAppCenterApp.js"),read("../src/client/AppCenterModel.js"),
    read("../docs/usage.md"),agentSourceText("apps"),
    agentSourceText("rpc")]);
  assert.ok(BUILTIN_APPS.some(app=>app.id===appId));
  assert.match(rpc,/static ownerApps = \["org\.appmage\.AppCenter"\]/u);
  for(const method of ["browse","getState","listInstalled","listUpdates","applyContentExtension","controlContainer"])
    assert.match(component+model,new RegExp(`AppCenterRpc\\.${method}`,"u"),method);
  assert.match(guide,/task was admitted, not that installation/u);
  const app=JSON.parse(apps).apps.find(item=>item.id===appId);
  assert.equal(app.package.name,"app-center");assert.equal(app.guidance,null);
  assert.equal(app.docs.format,"markdown");assert.equal(app.coverage.guidance,"present");
  const methods=JSON.parse(rpcs).methods.filter(item=>item.id.startsWith("AppCenterRpc."));
  assert.ok(methods.length>0);
  for(const method of methods){assert.ok(method.ownerApps.includes(appId),method.id);assert.deepEqual(method.ownerApps.filter(id=>![appId,"org.appmage.Settings"].includes(id)),[],method.id);assert.ok(app.rpc.includes(method.id),method.id);}
});

test("App Center says that it is closed while the window still waits, and not before a log out",async()=>{
  const {OsAppCenterApp}=await import("../src/client/components/OsAppCenterApp.js"),calls=[];
  const app=Object.assign(Object.create(OsAppCenterApp.prototype),{config:{},rpc:async(method,params)=>{calls.push([method,params]);}});
  await app.keepLastChanges({closing:false});
  assert.deepEqual(calls,[]);
  await app.keepLastChanges({closing:true});
  assert.deepEqual(calls,[["AppCenterRpc.setAppCenterOpen",{open:false}]]);
});
