import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

async function fixture(source, check) {
  const directory = await mkdtemp("/tmp/appmage-capability-extract-");
  const file = path.join(directory, "Counter.js");
  try { await writeFile(file, source); await check(await extractComponentCapabilities(file, root)); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test("extracts literal helper metadata without executing app or callbacks", async () => {
  await fixture(`
    import { command as cmd, state } from '@appmage/app-sdk';
    throw new Error('Application must never execute');
    const schema = { type: 'integer', minimum: -1, maximum: 10 };
    export class Counter {
      set = cmd({ id: 'counter.set', description: 'Set counter', inputSchema: schema,
        verify(value) { throw new Error('Verifier must never execute'); }
      }, function(value) { throw new Error('Callback must never execute'); });
      read = state({ id: 'counter.state', description: 'Read counter' }, function() { return {}; });
    }
  `, result => {
    assert.equal(result.commands[0].id, "counter.set");
    assert.deepEqual(result.commands[0].inputSchema, { type: "integer", minimum: -1, maximum: 10 });
    assert.equal(result.commands[0].verification, true);
    assert.equal(result.commands[0].component, "Counter");
    assert.deepEqual(result.states[0].inputSchema, { type: "object", additionalProperties: false });
    assert.deepEqual(result.gaps, []);
    assert.equal(JSON.stringify(result).includes("Verifier must never execute"), false);
  });
});

test("lightweight SDK component exports are canonical helpers, unrelated subpaths are not", async () => {
  await fixture(`import {command as operation,state as query} from '@appmage/app-sdk/component';
    throw new Error('No evaluation');
    class Owner {run=operation({id:'owner.run',description:'Run',inputSchema:{type:'object',additionalProperties:false},verify(){return true;}},()=>{});
      read=query({id:'owner.state',description:'Read'},()=>({}));}`, result => {
    assert.deepEqual(result.commands.map(item=>item.id), ['owner.run']);
    assert.deepEqual(result.states.map(item=>item.id), ['owner.state']);
    assert.deepEqual(result.gaps, []);
  });
  await fixture(`import {command} from '@appmage/app-sdk/appearance';
    class Owner {run=command({id:'untrusted.run',description:'Not a helper',inputSchema:{}},()=>{});}`, result => assert.equal(result.commands.length, 0));
});

test("imported literal schemas and export aliases resolve in their own module environment without execution",async()=> {
  const directory=await mkdtemp("/tmp/appmage-literal-import-");
  try {
    await writeFile(path.join(directory,"Schema.js"),`
      throw new Error('Never import this module');
      const items=['month','week'];
      const choices=items;
      export {choices as VIEWS};
      export const schema={type:'object',properties:{view:{type:'string',enum:items}},additionalProperties:false};
    `);
    const file=path.join(directory,"App.js");
    await writeFile(file,`
      import {command} from '@appmage/app-sdk';
      import {schema as input,VIEWS as views} from './Schema.js';
      const items=['wrong-module'];
      class App {set=command({id:'app.set',description:'Set view',inputSchema:input},()=>{});
        choose=command({id:'app.choose',description:'Choose view',inputSchema:{type:'string',enum:views}},()=>{});}
    `);
    const result=await extractComponentCapabilities(file,root);
    assert.deepEqual(result.commands.find(item=>item.id==='app.set').inputSchema.properties.view.enum,['month','week']);
    assert.deepEqual(result.commands.find(item=>item.id==='app.choose').inputSchema.enum,['month','week']);
    assert.deepEqual(result.gaps,[]);
  } finally {await rm(directory,{recursive:true,force:true});}
});

test("outside symlinks and dynamic schema calls are unknown, never evaluated",async()=> {
  const directory=await mkdtemp("/tmp/appmage-literal-boundary-");
  try {
    const outside=path.join(directory,"Outside.js");await writeFile(outside,"not valid JavaScript: must not parse outside package");
    const packageRoot=path.join(directory,"client");const {mkdir}=await import("node:fs/promises");await mkdir(packageRoot);
    await symlink(outside,path.join(packageRoot,"Escape.js"));
    await writeFile(path.join(packageRoot,"Dynamic.js"),"export const schema=makeSchema(); function makeSchema(){throw new Error('must not execute');}");
    const file=path.join(packageRoot,"App.js");await writeFile(file,`
      import {command} from '@appmage/app-sdk';import {schema as outside} from './Escape.js';import {schema} from './Dynamic.js';
      class App {first=command({id:'app.first',description:'Outside',inputSchema:outside},()=>{});
        second=command({id:'app.second',description:'Dynamic',inputSchema:schema},()=>{});}
    `);
    const result=await extractComponentCapabilities(file,root,{packageRoot});
    assert.equal(result.commands.length,2);assert.ok(result.commands.every(item=>item.inputSchema===null));assert.equal(result.gaps.length,2);
  } finally {await rm(directory,{recursive:true,force:true});}
});

test("cyclic constant aliases and eagerly mutated imported values remain unknown",async()=> {
  const directory=await mkdtemp("/tmp/appmage-literal-cycle-");
  try {
    await writeFile(path.join(directory,"A.js"),"import {b} from './B.js'; export const a=b;");
    await writeFile(path.join(directory,"B.js"),"import {a} from './A.js'; export const b=a;");
    await writeFile(path.join(directory,"Mutable.js"),"export const modes=['initial']; modes.push('changed');");
    const file=path.join(directory,"App.js");await writeFile(file,`
      import {command} from '@appmage/app-sdk';import {a} from './A.js';import {modes} from './Mutable.js';
      class App {cycle=command({id:'app.cycle',description:'Cyclic',inputSchema:a},()=>{});
        mutable=command({id:'app.mutable',description:'Mutated',inputSchema:{type:'string',enum:modes}},()=>{});}
    `);
    const result=await extractComponentCapabilities(file,root);
    assert.equal(result.commands.length,2);assert.ok(result.commands.every(item=>item.inputSchema===null));assert.equal(result.gaps.length,2);
  } finally {await rm(directory,{recursive:true,force:true});}
});

test("does not interpret same-named unrelated functions as SDK helpers", async () => {
  await fixture(`
    import { command } from './unrelated.mjs';
    class Counter { set = command({id:'counter.set', description:'Set', inputSchema:{type:'boolean'}}, function() {}); }
  `, result => assert.equal(result.commands.length, 0));
});

test("literal schema spreads reuse fields without executing schema factories", async () => {
  await fixture(`
    import { command } from '@appmage/app-sdk';
    const fields = { name: {type:'string', maxLength:128} };
    const base = {type:'object', additionalProperties:false};
    class Contacts {
      update = command({id:'contacts.update', description:'Update', inputSchema:{
        ...base, properties:{id:{type:'string'}, ...fields}, required:['id']
      }}, function() {});
      dynamic = command({id:'contacts.dynamic', description:'Dynamic', inputSchema:{...makeSchema()}}, function() {});
    }
  `, result => {
    const update = result.commands.find(item => item.id === 'contacts.update');
    assert.deepEqual(update.inputSchema, {type:'object', additionalProperties:false,
      properties:{id:{type:'string'}, name:{type:'string', maxLength:128}}, required:['id']});
    assert.equal(result.commands.find(item => item.id === 'contacts.dynamic').schemaCoverage, 'not-detected');
  });
});

test("dynamic declarations remain explicit coverage gaps", async () => {
  await fixture(`
    import { command } from '@appmage/app-sdk';
    class Counter {
      first = command({id:makeId(), description:'Dynamic', inputSchema:{type:'boolean'}}, function() {});
      second = command({id:'counter.dynamic', description:'Dynamic schema', inputSchema:makeSchema()}, function() {});
    }
  `, result => {
    assert.equal(result.gaps.length, 2);
    assert.equal(result.commands.length, 1);
    assert.equal(result.commands[0].inputSchema, null);
    assert.equal(result.commands[0].schemaCoverage, "not-detected");
  });
});

test("rejects duplicate semantic identity within one static component scope", async () => {
  await assert.rejects(fixture(`
    import { command, state } from '@appmage/app-sdk';
    class Counter {
      first = command({id:'counter.set', description:'Set', inputSchema:{type:'boolean'}}, function() {});
      second = state({id:'counter.set', description:'Duplicate'}, function() {});
    }
  `, () => {}), /Duplicate capability/);
});

test("multiple component types retain independent semantic scopes", async () => {
  await fixture(`
    import { state } from '@appmage/app-sdk';
    class First { read = state({id:'document.state', description:'First'}, function() {}); }
    class Second { read = state({id:'document.state', description:'Second'}, function() {}); }
  `, result => {
    assert.equal(result.states.length, 2);
    assert.deepEqual(result.states.map(item => item.component), ["First", "Second"]);
  });
});

test("constructor parameters do not shadow module imports in class field initializers", async () => {
  await fixture(`
    import { state } from '@appmage/app-sdk';
    class Counter {
      constructor(state) {}
      read = state({id:'counter.state', description:'Read'}, function() {});
    }
    function dynamic(state) {
      return class Nested { read = state({id:'dynamic.state', description:'Dynamic'}, function() {}); };
    }
  `, result => assert.deepEqual(result.states.map(item => item.id), ["counter.state"]));
});

test("accessors and invalid verification metadata are not advertised as supported", async () => {
  await fixture(`
    import { command } from '@appmage/app-sdk';
    class Counter {
      first = command({id:'counter.first', description:'First', inputSchema:{type:'boolean'}, get verify() { return true; }}, function() {});
      second = command({id:'counter.second', description:'Second', inputSchema:{type:'boolean'}, verify:true}, function() {});
    }
  `, result => {
    assert.equal(result.commands.length, 0);
    assert.equal(result.gaps.length, 2);
  });
});

test("literal sort-key projections derive Object keys/values, flat and scalar Set spreads without source execution",async()=>{
  await fixture(`
    import {command} from '@appmage/app-sdk';
    const keys={processes:['name','pid'],services:['name','scope']};
    const columns=[...new Set(Object.values(keys).flat())];
    class App {sort=command({id:'app.sort',description:'Sort',inputSchema:{type:'object',properties:{view:{enum:Object.keys(keys)},key:{enum:columns}}}},()=>{throw new Error('must never execute');});}
  `,result=>{
    const schema=result.commands[0].inputSchema;
    assert.deepEqual(schema.properties.view.enum,['processes','services']);
    assert.deepEqual(schema.properties.key.enum,['name','pid','scope']);
    assert.equal(result.gaps.length,0);
  });
});

test("custom/shadowed calls and non-scalar Set identity cannot masquerade as literal schemas",async()=>{
  for(const definition of [
    "const Object={keys(){throw new Error('never execute')}}; const schema={enum:Object.keys({a:1})};",
    "const Set=class {}; const schema={enum:[...new Set(['a'])]};",
    "const schema={enum:['a'].map(()=>{throw new Error('never execute')})};",
    "const value={id:'a'}; const schema={enum:[...new Set([value,value])]};",
    "const schema={enum:[['a']].flat(Infinity)};"
  ]) await fixture(`import {command} from '@appmage/app-sdk';${definition}class App {set=command({id:'app.set',description:'Set',inputSchema:schema},()=>{});}`,result=>{
    assert.equal(result.commands[0].inputSchema,null);assert.equal(result.gaps.length,1);
  });
});

// A command carrying catalogue metadata was dropped as "not detected", so it vanished
// from apps.json (26 commands, among them Media's pause and play) without any error.
test("catalogue metadata (intents, evidence, everyday, agent) is extracted, not a reason to drop the command", async () => {
  await fixture(`
    import { command } from '@appmage/app-sdk';
    export class Player {
      pause = command({ id: 'playback.pause', everyday: true, intents: ['pause the video'], description: 'Pause', inputSchema: { type: 'object' } }, () => {});
      next = command({ id: 'playback.next', evidence: 'event', description: 'Next', inputSchema: { type: 'object' } }, () => {});
      toggle = command({ id: 'playback.toggle', agent: false, description: 'Toggle', inputSchema: { type: 'object' } }, () => {});
    }
  `, result => {
    assert.deepEqual(result.gaps, []);
    const byId = Object.fromEntries(result.commands.map((c) => [c.id, c]));
    assert.deepEqual([byId["playback.pause"].everyday, byId["playback.pause"].intents], [true, ["pause the video"]]);
    assert.equal(byId["playback.next"].evidence, "event");
    assert.equal(byId["playback.toggle"].agent, false);
  });
});

// A command with a field that only the runtime knew was left out of the catalogue without a word: the
// Assistant lost seven Camera commands.
test("the catalogue accepts exactly the command fields that the runtime accepts", async () => {
  const read = async (path) => (await import("node:fs/promises")).readFile(new URL(path, import.meta.url), "utf8");
  const names = (text) => [...text.matchAll(/"([A-Za-z]+)"/gu)].map((match) => match[1]).sort();
  const runtime = (await read("../src/client/core/ComponentCapabilities.js")).match(/COMMAND_FIELDS = new Set\(\[([^\]]+)\]/u)[1];
  const extractor = (await read("../../../../../scripts/lib/extract-component-capabilities.mjs")).match(/\? \[("id", "description", "inputSchema", "enabled"[^\]]+)\]/u)[1];
  assert.deepEqual(names(extractor), names(runtime));
});
