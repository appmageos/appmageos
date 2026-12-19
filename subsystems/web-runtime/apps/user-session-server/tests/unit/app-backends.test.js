import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,rm,symlink} from "node:fs/promises";
import path from "node:path";
import {ServiceRegistry} from "../../src/session/ServiceRegistry.js";
import {registerApplicationBackends} from "../../src/session/ApplicationBackends.js";
import {RequestContext} from "../../src/session/RequestContext.js";
import {RpcRouter} from "../../src/session/RpcRouter.js";
import {EventTransport} from "../../src/session/EventTransport.js";
import {BaseService,BaseRpc,defineRpcMethod} from "../../src/runtime-kit/index.js";
import {requestEnvelope} from "../../src/shared/protocol.js";

async function fixture() {
  const root=await mkdtemp("/tmp/appmage-private-backend-");
  for(const directory of ["notes/src/server/rpc","notes/src/server/services"]) await mkdir(path.join(root,directory),{recursive:true});
  for(const relative of ["rpc/NoteRpc.js.transpiled.mjs","services/NoteService.js"]) await writeFile(path.join(root,"notes/src/server",relative),"// test importer fixture\n");
  const context=new RequestContext(), registry=new ServiceRegistry(), imports=[];
  let initialized=0,disposed=0;
  class Shared extends BaseService {}
  class NoteService extends BaseService {
    constructor(server,config) {super(server,config);this.constructorUser=context.get("userId");this.owner=context.get("ownerAppId");}
    async initialize() {initialized++;await this.appServer.getService("Shared");}
    destroy() {disposed++;}
  }
  class NoteRpc extends BaseRpc {
    constructor(req,server) {super(req,server);this.constructorUser=context.get("userId");}
    initialize() {this.initializedUser=context.get("userId");}
    async read(input) {
      const service=await this.appServer.getService("NoteService");
      return {value:input.value,user:context.get("userId"),constructorUser:this.constructorUser,
        initializedUser:this.initializedUser,serviceUser:service.constructorUser ?? null,owner:service.owner};
    }
  }
  defineRpcMethod(NoteRpc,"read",{permission:"note:read",schema:value=>Number.isInteger(value.value)});
  registry.registerService("Shared",Shared);
  const app={id:"org.appmage.Notes",package:"notes",backend:{mode:"session",sharedServices:["Shared"]},backendModules:{
    services:[{name:"NoteService",className:"NoteService",module:"src/server/services/NoteService.js",export:"default"}],
    rpcs:[{className:"NoteRpc",module:"src/server/rpc/NoteRpc.js.transpiled.mjs",export:"default",methods:[{name:"read",permission:"note:read"}]}]
  }};
  const importer=async url=>{imports.push({url,user:context.get("userId")});await new Promise(resolve=>setTimeout(resolve,5));return {default:url.endsWith("NoteService.js") ? NoteService : NoteRpc};};
  registerApplicationBackends(registry,[app],{appsRoot:root,importer});
  const server={getContextManager:()=>context,getService:name=>registry.getService(name)};
  await registry.initialize(server);
  const transport=new EventTransport({logger:{error(){}}});
  const router=new RpcRouter({registry,context,transport,appServer:server,logger:{error(){}}});
  function connection(user="first",permissions=["note:read"]) {
    const ws={bufferedAmount:0,sent:[],send(text){this.sent.push(JSON.parse(text));return text.length;},close(){}};
    return {ws,state:transport.attach(ws,{userId:user,appId: "org.appmage.Agent",permissions,session:{}})};
  }
  return {root,app,registry,context,imports,router,connection,importer,NoteRpc,
    counts:()=>({initialized,disposed}),close:async()=>{await registry.destroy();await rm(root,{recursive:true,force:true});}};
}

test("catalog registration/prewarm imports nothing; unauthorized callers cannot import private RPC code", async()=> {
  const f=await fixture();
  try {
    await f.registry.startDeferred();
    assert.equal(f.imports.length,0);
    assert.equal(f.registry.hasService("org.appmage.Notes::NoteService"),true);
    assert.equal(f.registry.hasService("NoteService"),false);
    const denied=f.connection("denied",[]);
    await f.router.handle(denied.state,requestEnvelope("no","NoteRpc.read",{value:1}));
    assert.equal(denied.ws.sent[0].error.code,"PERMISSION_DENIED");
    assert.equal(f.imports.length,0);
  } finally {await f.close();}
});

test("cold calls single-flight modules/services with neutral constructors and fresh per-request RPC identity", async()=> {
  const f=await fixture();
  try {
    const first=f.connection(), second=f.connection("second");
    await f.context.run({userId:"privileged-parent"},()=>Promise.all([
      f.router.handle(first.state,requestEnvelope("one","NoteRpc.read",{value:1})),
      f.router.handle(second.state,requestEnvelope("two","NoteRpc.read",{value:2}))]));
    assert.equal(f.imports.length,2);
    assert.equal(f.imports.every(item=>item.user === undefined),true);
    assert.equal(f.counts().initialized,1);
    assert.deepEqual(first.ws.sent[0].result,{value:1,user:"first",constructorUser:"first",initializedUser:"first",serviceUser:null,owner:"org.appmage.Notes"});
    assert.equal(second.ws.sent[0].result.constructorUser,"second");
    await f.registry.destroy();
    assert.equal(f.counts().disposed,1);
    await assert.rejects(f.registry.getService("org.appmage.Notes::NoteService"),{code:"SERVICE_CLOSED"});
  } finally {await f.close();}
});

test("runtime schema is authoritative and shared services require a declared dependency", async()=> {
  const f=await fixture();
  try {
    const bad=f.connection();
    await f.router.handle(bad.state,requestEnvelope("invalid","NoteRpc.read",{value:"not-integer"}));
    assert.equal(bad.ws.sent[0].error.code,"INVALID_PARAMS");
    assert.equal(f.counts().initialized,0);
    const definition=await f.registry.resolveRpcMethod("NoteRpc.read");
    const facade=definition.appServerFor({});
    assert.throws(()=>facade.getService("org.appmage.Other::NoteService"),{code:"SERVICE_NOT_FOUND"});
    assert.throws(()=>facade.getService("Undeclared"),{code:"SERVICE_NOT_FOUND"});
  } finally {await f.close();}
});

test("loaded decorator/descriptor mismatch fails closed and never invokes the method", async()=> {
  const f=await fixture();
  try {
    defineRpcMethod(f.NoteRpc,"read",{permission:"note:admin",schema:()=>true});
    const allowed=f.connection();
    await f.router.handle(allowed.state,requestEnvelope("mismatch","NoteRpc.read",{value:1}));
    assert.equal(allowed.ws.sent[0].error.code,"RPC_DESCRIPTOR_MISMATCH");
    assert.equal(f.counts().initialized,0);
  } finally {await f.close();}
});

test("package escape/proxy hosting are refused without executing imported code", async()=> {
  const f=await fixture();
  try {
    const registry=new ServiceRegistry();registry.registerService("Shared",class{});
    assert.throws(()=>registerApplicationBackends(registry,[{...f.app,backend:{mode:"proxy"}}],{appsRoot:f.root,importer:f.importer}),{code:"UNSUPPORTED_APP_BACKEND"});
    const outside=path.join(f.root,"outside.mjs");await writeFile(outside,"throw new Error('must not execute');");
    await rm(path.join(f.root,"notes/src/server/rpc/NoteRpc.js.transpiled.mjs"));
    await symlink(outside,path.join(f.root,"notes/src/server/rpc/NoteRpc.js.transpiled.mjs"));
    const state=f.connection();
    await f.router.handle(state.state,requestEnvelope("escape","NoteRpc.read",{value:1}));
    assert.equal(state.ws.sent[0].error.code,"INVALID_APP_BACKEND_MODULE");
    assert.equal(f.imports.length,0);
  } finally {await f.close();}
});

test("equal local service names in different packages are isolated; duplicate RPC IDs are rejected", async()=> {
  const f=await fixture();
  try {
    const second={...f.app,id:"org.appmage.Other",package:"other",backendModules:{services:f.app.backendModules.services,rpcs:[]}};
    await mkdir(path.join(f.root,"other/src/server/services"),{recursive:true});
    await writeFile(path.join(f.root,"other/src/server/services/NoteService.js"),"// second package\n");
    const registry=new ServiceRegistry();registry.registerService("Shared",class{});
    registerApplicationBackends(registry,[f.app,second],{appsRoot:f.root,importer:f.importer});
    await registry.initialize({getContextManager:()=>f.context,getService:name=>registry.getService(name)});
    assert.equal(registry.hasService("org.appmage.Notes::NoteService"),true);
    assert.equal(registry.hasService("org.appmage.Other::NoteService"),true);
    assert.notEqual(await registry.getService("org.appmage.Notes::NoteService"),await registry.getService("org.appmage.Other::NoteService"));
    await registry.destroy();
    const duplicate=new ServiceRegistry(); duplicate.registerService("Shared",class{});
    assert.throws(()=>registerApplicationBackends(duplicate,[f.app,{...second,backendModules:f.app.backendModules}],{appsRoot:f.root,importer:f.importer}),/already registered/);
    assert.throws(()=>registerApplicationBackends(new ServiceRegistry(),[f.app,{...second,package:"notes"}],{appsRoot:f.root}),/INVALID_APP_BACKEND_IDENTITY/);
  } finally {await f.close();}
});

test("explicit session background services use deferred startup, not eager greeter startup",async()=> {
  const f=await fixture();
  const registry=new ServiceRegistry(); registry.registerService("Shared",class{});
  try {
    registerApplicationBackends(registry,[{...f.app,backend:{...f.app.backend,startPolicy:"session"}}],{appsRoot:f.root,importer:f.importer});
    await registry.initialize({getContextManager:()=>f.context,getService:name=>registry.getService(name)});
    assert.equal(f.imports.length,0);
    const getuid=process.getuid; process.getuid=()=>1000;
    try {await registry.startDeferred();} finally {process.getuid=getuid;}
    assert.equal(f.counts().initialized,1);
  } finally {await registry.destroy();await f.close();}
});

test("closing during a lazy service import prevents construction and publication",async()=> {
  const registry=new ServiceRegistry(), context=new RequestContext();
  let finish,constructed=0;
  registry.registerLazyService("Late",()=>new Promise(resolve=>{finish=resolve;}),{onDemand:true});
  await registry.initialize({getContextManager:()=>context});
  const loading=registry.getService("Late");
  await registry.destroy();
  finish(class Late {constructor(){constructed++;}});
  await assert.rejects(loading,{code:"SERVICE_CLOSED"});
  assert.equal(constructed,0);
});

test("a slow lazy start is kept, joined by later callers and published when it is ready",async()=> {
  const registry=new ServiceRegistry({waits:{actionMs:10}}), context=new RequestContext();
  let finish,constructed=0,disposed=0;
  class Slow {constructor(){constructed++;} initialize(){return new Promise(resolve=>{finish=resolve;});} destroy(){disposed++;}}
  registry.registerLazyService("Slow",async()=>Slow,{onDemand:true});
  await registry.initialize({getContextManager:()=>context});
  await assert.rejects(registry.getService("Slow"),{code:"SERVICE_STARTING"});
  await assert.rejects(registry.getService("Slow"),{code:"SERVICE_STARTING"});
  assert.equal(constructed,1);
  finish();
  assert.ok(await registry.getService("Slow") instanceof Slow);
  assert.equal(constructed,1);
  assert.equal(disposed,0);
  await registry.destroy();
  assert.equal(disposed,1);
});

test("private request deadlines return failure and retain the pending lease until underlying work settles",async()=> {
  const f=await fixture();
  try {
    let finish;
    f.NoteRpc.prototype.read=function(){return new Promise(resolve=>{finish=resolve;});};
    f.router.limits.requestTimeoutMs=30;
    const caller=f.connection();
    await f.router.handle(caller.state,requestEnvelope("timeout","NoteRpc.read",{value:1}));
    assert.equal(caller.ws.sent[0].error.code,"REQUEST_TIMEOUT");
    assert.equal(caller.state.pending.has("timeout"),true);
    assert.equal(caller.state.pending.get("timeout").signal.aborted,true);
    finish("late result");
    for(let i=0;i<6;i++) await Promise.resolve();
    assert.equal(caller.state.pending.has("timeout"),false);
    assert.equal(caller.ws.sent.length,1,"no late success after timed-out response");
  } finally {await f.close();}
});

test("cancellation during a cold import prevents private RPC/service initialization",async()=> {
  const f=await fixture();
  try {
    const caller=f.connection();
    const request=f.router.handle(caller.state,requestEnvelope("cancel","NoteRpc.read",{value:1}));
    f.router.cancel(caller.state,"cancel");
    await request;
    assert.equal(caller.ws.sent[0].error.code,"REQUEST_CANCELLED");
    assert.equal(f.counts().initialized,0);
  } finally {await f.close();}
});
