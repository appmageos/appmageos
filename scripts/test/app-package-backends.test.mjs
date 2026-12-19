import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,rm,readFile,symlink} from "node:fs/promises";
import path from "node:path";
import { sourcesDocument, CATALOGUE_PATH } from "../lib/agent-catalogue-sources.mjs";
import {extractApplicationBackend} from "../lib/app-package-backends.mjs";
import {compileApplicationRpc} from "../lib/compile-app-rpc.mjs";
import {registerApplicationBackends} from "../../subsystems/web-runtime/apps/user-session-server/src/session/ApplicationBackends.js";
import {ServiceRegistry} from "../../subsystems/web-runtime/apps/user-session-server/src/session/ServiceRegistry.js";
import {RequestContext} from "../../subsystems/web-runtime/apps/user-session-server/src/session/RequestContext.js";
import {RpcRouter} from "../../subsystems/web-runtime/apps/user-session-server/src/session/RpcRouter.js";
import {EventTransport} from "../../subsystems/web-runtime/apps/user-session-server/src/session/EventTransport.js";
import {requestEnvelope} from "../../subsystems/web-runtime/apps/user-session-server/src/shared/protocol.js";
import {stageApplicationBackends} from "../lib/stage-app-backends.mjs";
import {createAppSyncPlan} from "../lib/app-sync-plan.mjs";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
const exec=promisify(execFile);

const rpcSource=`
import {BaseRpc,rpcMethod,z} from '@appmage/app-sdk/server';
export default class NoteRpc extends BaseRpc {
  @rpcMethod({description:'Read an integer',permission:'note:read',schema:z.object({value:z.number().int()})})
  async read(input) {return {value:input.value,user:this.req.identity.userId};}
}`;
async function fixture() {
  const root=await mkdtemp("/tmp/appmage-backend-source-");
  const directory=path.join(root,"subsystems/web-runtime/apps/notes/src/server");
  for(const kind of ["rpc","services"]) await mkdir(path.join(directory,kind),{recursive:true});
  await writeFile(path.join(directory,"rpc/NoteRpc.js"),rpcSource);
  await writeFile(path.join(directory,"services/NoteService.js"),"throw new Error('must not execute during discovery');export default class NoteService {};");
  const descriptor={id:"org.appmage.Notes",package:"notes",backend:{mode:"session"}};
  return {root,directory,descriptor,close:()=>rm(root,{recursive:true,force:true})};
}

test("private backend class/method descriptors are derived without executing source",async()=>{
  const f=await fixture();
  try {
    const metadata=await extractApplicationBackend(f.root,f.descriptor);
    assert.equal(metadata.services[0].name,"NoteService");
    assert.equal(metadata.rpcs[0].className,"NoteRpc");
    assert.deepEqual(metadata.rpcs[0].methods.map(m=>[m.name,m.permission]),[["read","note:read"]]);
    assert.equal(metadata.rpcs[0].module,"src/server/rpc/NoteRpc.js.transpiled.mjs");
    assert.match(metadata.rpcs[0].methods[0].schemaExpression,/z\.object/);
    assert.deepEqual(metadata,await extractApplicationBackend(f.root,f.descriptor));
  } finally {await f.close();}
});

test("build staging and deployment derive private RPCs from source, never stale ignored siblings",async()=> {
  const f=await fixture();
  try {
    const prefix="subsystems/web-runtime/apps/notes", base=path.join(f.root,prefix);
    const files={
      [`${prefix}/docs/index.md`]:"# Notes\n",
      [`${prefix}/src/client/notes-layout.js`]:"export default {};\n",
      [`${prefix}/src/client/components/Notes.js`]:"export class Notes {};\n",
      [`${prefix}/app.json`]:JSON.stringify({schemaVersion:1,id:f.descriptor.id,kind:"app",name:"Notes",launch:{mode:"component",route:"/notes",layout:"src/client/notes-layout.js",component:{module:"src/client/components/Notes.js",export:"Notes"}},docs:"docs/index.md",backend:{mode:"session"},permissions:[]}),
      [CATALOGUE_PATH]: sourcesDocument({ apps: {apps:[{id:f.descriptor.id,package:{name:"notes"},component:{source:`${prefix}/src/client/components/Notes.js`},layout:{source:`${prefix}/src/client/notes-layout.js`}}]} }),
      "subsystems/web-runtime/apps/system-ui-server/package.json":"{}",
      "subsystems/web-runtime/packages/app-sdk/package.json":JSON.stringify({exports:{"./server":"./src/server/index.js"}}),
      "subsystems/web-runtime/packages/app-sdk/src/server/index.js":"export const SDK = true;\n"
    };
    for(const [relative,content] of Object.entries(files)) {await mkdir(path.dirname(path.join(f.root,relative)),{recursive:true});await writeFile(path.join(f.root,relative),content);}
    await symlink(path.resolve("subsystems/web-runtime/apps/system-ui-server/node_modules"),path.join(f.root,"subsystems/web-runtime/apps/system-ui-server/node_modules"));
    // Disposable fixture repository only; never touch the real worktree/index.
    await exec("git",["init","-q"],{cwd:f.root});
    await exec("git",["add","."],{cwd:f.root});
    await exec("git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgSign=false","commit","-qm","fixture"],{cwd:f.root});
    await writeFile(path.join(base,"src/server/rpc/DeletedRpc.js.transpiled.mjs"),"stale artifact must not ship");
    const outputs=await stageApplicationBackends(f.root,path.join(f.root,"stage"));
    assert.equal(outputs.length,1);assert.ok(outputs[0].endsWith("NoteRpc.js.transpiled.mjs"));
    assert.equal((await readFile(outputs[0],"utf8")).includes("@babel/runtime"),false);
    const plan=await createAppSyncPlan(f.root,f.descriptor.id);
    assert.equal(plan.coverage.backend,"package-lazy");assert.equal(plan.requiresSessionRefresh,true);
    assert.ok(plan.sharedDependencies.some(item=>item.source.endsWith("/app-sdk/src/server/index.js")));
    assert.equal(plan.files.some(item=>item.source.endsWith(".transpiled.mjs")),false);
    assert.deepEqual(plan.undeclared,[]);
  } finally {await f.close();}
});
test("dynamic permission and duplicate metadata fail before app import",async()=>{
  const f=await fixture();
  try {
    const file=path.join(f.directory,"rpc/NoteRpc.js");
    await writeFile(file,rpcSource.replace("permission:'note:read'","permission:choosePermission()"));
    await assert.rejects(extractApplicationBackend(f.root,f.descriptor),/PERMISSION_MUST_BE_LITERAL/);
    await writeFile(file,rpcSource.replace("permission:'note:read'","permission:'note:read',permission:'note:admin'"));
    await assert.rejects(extractApplicationBackend(f.root,f.descriptor),/DUPLICATE_METADATA/);
  } finally {await f.close();}
});
test("source symlinks cannot escape the package; unrelated decorators stay unknown",async()=>{
  const f=await fixture();
  try {
    const file=path.join(f.directory,"rpc/NoteRpc.js");
    await writeFile(file,rpcSource.replace("'@appmage/app-sdk/server'","'./unrelated.js'"));
    const metadata=await extractApplicationBackend(f.root,f.descriptor);
    assert.equal(metadata.rpcs.length,0);assert.equal(metadata.coverage[0].state,"not-detected");
    await rm(file);await writeFile(path.join(f.root,"outside.js"),rpcSource);
    await symlink(path.join(f.root,"outside.js"),file);
    await assert.rejects(extractApplicationBackend(f.root,f.descriptor),/SOURCE_ESCAPE/);
  } finally {await f.close();}
});
test("actual extracted and compiled RPC loads via the server SDK and validates with its runtime Zod schema",async()=>{
  const f=await fixture();const registry=new ServiceRegistry();
  try {
    const metadata=await extractApplicationBackend(f.root,f.descriptor);
    // Do not start the deliberately failing service; this RPC needs no service.
    metadata.services=[];
    const compiled=compileApplicationRpc(rpcSource,path.join(f.directory,"rpc/NoteRpc.js"));
    assert.equal(compiled.includes("@babel/runtime"),false);
    await writeFile(path.join(f.directory,"rpc/NoteRpc.js.transpiled.mjs"),compiled);
    const link=path.join(f.directory,"../../node_modules/@appmage/app-sdk");
    await mkdir(path.dirname(link),{recursive:true});
    await symlink(path.resolve("subsystems/web-runtime/packages/app-sdk"),link);
    registerApplicationBackends(registry,[{...f.descriptor,backendModules:metadata}],{appsRoot:path.join(f.root,"subsystems/web-runtime/apps")});
    const context=new RequestContext(),server={getContextManager:()=>context};await registry.initialize(server);
    const transport=new EventTransport({logger:{error(){}}});
    const router=new RpcRouter({registry,context,transport,appServer:server,logger:{error(){}}});
    const ws={bufferedAmount:0,sent:[],send(text){this.sent.push(JSON.parse(text));return text.length;},close(){}};
    const state=transport.attach(ws,{userId:"fixture-user",appId:"org.appmage.Files",permissions:["note:read"],session:{}});
    await router.handle(state,requestEnvelope("good","NoteRpc.read",{value:3}));
    assert.deepEqual(ws.sent[0].result,{value:3,user:"fixture-user"});
    await router.handle(state,requestEnvelope("bad","NoteRpc.read",{value:"3"}));
    assert.equal(ws.sent[1].error.code,"INVALID_PARAMS");
    // An id that is not a built-in app is treated as side-loaded: a private permission does not let it in.
    const stranger={bufferedAmount:0,sent:[],send(text){this.sent.push(JSON.parse(text));return text.length;},close(){}};
    await router.handle(transport.attach(stranger,{userId:"fixture-user",appId:"assistant",permissions:["note:read"],session:{}}),requestEnvelope("stranger","NoteRpc.read",{value:3}));
    assert.equal(stranger.sent[0].error.code,"PERMISSION_DENIED");
  } finally {await registry.destroy();await f.close();}
});
