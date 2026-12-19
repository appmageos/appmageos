import test from "node:test";
import assert from "node:assert/strict";
import { mergeScopedCatalogue, mergeScopedPackageProjection } from "../lib/scoped-agent-contracts.mjs";
import { admittedSyncPackages, isAdmittedAgentGuide } from "../lib/app-sync-packages.mjs";

test("Shared guide deployment accepts only exact declared-location Markdown/JSON destinations", () => {
  const file = { source: "project/docs/ai-agent/manifest.json", destination: "/usr/share/doc/appmage/ai-agent/manifest.json", kind: "shared" };
  assert.equal(isAdmittedAgentGuide(file, true), true);
  assert.equal(isAdmittedAgentGuide(file, false), false);
  for (const wrong of [{...file,kind:"application"},{...file,destination:"/etc/passwd"},{...file,source:"project/docs/ai-agent/../secrets.json"},{...file,source:"project/docs/ai-agent/run.js"},{...file,destination:"/usr/share/doc/appmage/ai-agent/other.json"}])
    assert.equal(isAdmittedAgentGuide(wrong, true), false);
});

test("Only the selected package and explicitly admitted shell manifests extend deployment roots", () => {
  const row = (name, kind, ownership) => ({ file: { source: `subsystems/web-runtime/apps/${name}/app.json`, destination: `/usr/share/appmage/web-runtime/apps/${name}/app.json`, kind: ownership }, manifest: { id: name, kind } });
  const own = row("calculator", "app", "application"), shell = row("desktop-shell", "shell", "shared");
  assert.deepEqual(admittedSyncPackages({appId:"calculator",sharedComponentApi:true}, [own, shell]).map(item=>item.id), ["calculator","desktop-shell"]);
  for (const extra of [row("other", "app", "shared"), {...shell,file:{...shell.file,source:"wrong/app.json"}}, own])
    assert.throws(()=>admittedSyncPackages({appId:"calculator",sharedComponentApi:true}, [own,extra]), /INVALID_APP_PACKAGE_SCOPE/);
  assert.throws(()=>admittedSyncPackages({appId:"calculator",sharedComponentApi:false}, [own,shell]), /INVALID_APP_PACKAGE_SCOPE/);
  assert.throws(()=>admittedSyncPackages({appId:"missing"}, [own]), /INVALID_APP_PACKAGE_SCOPE/);
});

// TASK-640: one app's sync replaces its part of the installed catalogue (one file, not shards).
const doc = (sources, entries = [], apps = []) => ({ schemaVersion: 2, sources, entries, apps });
test("Shell contract relocation updates deployed semantic owners without inventing a launcher application", () => {
  const base=doc({apps:{apps:[{id:"app.a"}]},rpc:{methods:[]},cli:{commands:[]},
    ui:{primitives:[],batches:[],static:[],shellFeatures:{commands:[{id:"desktop.open",component:"Shell",source:"old.js"},{id:"other",component:"Other",source:"other.js"}],states:[]}}});
  const source=structuredClone(base);source.sources.ui.shellFeatures.commands=[{id:"desktop.open",component:"Shell",source:"new.js"},{id:"other",component:"Other",source:"wip.js"}];
  const merged=mergeScopedCatalogue(base,source,{appId:"shell",packageKind:"shell",deployedSources:["new.js"]});
  assert.deepEqual(merged.sources.apps,base.sources.apps);
  assert.deepEqual(merged.sources.ui.shellFeatures.commands.map(item=>item.source),["new.js","other.js"]);
  const removed=structuredClone(source);removed.sources.ui.shellFeatures.commands=[];
  assert.deepEqual(mergeScopedCatalogue(merged,removed,{appId:"shell",packageKind:"shell",deployedSources:["new.js"]}).sources.ui.shellFeatures.commands.map(item=>item.id),["other"]);
  assert.throws(()=>mergeScopedCatalogue(base,source,{appId:"missing",deployedSources:["new.js"]}), /APP_CONTRACT_NOT_FOUND/);
});
test("Scoped sync updates only the deployed app's sources and catalogue entries", () => {
  const installed = doc({
    apps: { apps: [{ id: "app.a", version: "old" }, { id: "app.b", version: "installed" }] },
    rpc: { methods: [{ id: "a.read", source: "a.js", version: "old" }, { id: "b.read", source: "b.js", version: "installed" }] },
    cli: { commands: [{ path: "installed" }] },
    ui: { primitives: [], batches: [], static: [{ appId: "app.a", commands: [], controls: [] }, { appId: "app.b", commands: [], controls: [], version: "installed" }] }
  }, [
    { id: "app:app.a:x", app: "app.a", source: "app-command", version: "old" },
    { id: "app:app.b:y", app: "app.b", source: "app-command", version: "installed" },
    { id: "rpc:a.read", source: "rpc", version: "old" },
    { id: "rpc:b.read", source: "rpc", version: "installed" },
    { id: "cmd:installed", source: "command", version: "installed" },
  ]);
  const source = structuredClone(installed);
  source.sources.apps.apps.forEach(app => { app.version = "source"; });
  source.sources.rpc.methods.forEach(method => { method.version = "source"; });
  source.sources.cli.commands = [{ path: "not-deployed" }];
  source.sources.ui.static.forEach(surface => { surface.version = "source"; });
  source.entries.forEach(entry => { entry.version = "source"; });
  const merged = mergeScopedCatalogue(installed, source, { appId: "app.a", deployedSources: ["a.js"] });
  assert.equal(merged.sources.apps.apps[0].version, "source");
  assert.equal(merged.sources.apps.apps[1].version, "installed");
  assert.equal(merged.sources.rpc.methods[0].version, "source");
  assert.equal(merged.sources.rpc.methods[1].version, "installed");
  assert.equal(merged.sources.ui.static[1].version, "installed");
  assert.deepEqual(merged.sources.cli, installed.sources.cli);
  const version = id => merged.entries.find(e => e.id === id).version;
  assert.equal(version("app:app.a:x"), "source");
  assert.equal(version("rpc:a.read"), "source");
  assert.equal(version("app:app.b:y"), "installed");
  assert.equal(version("rpc:b.read"), "installed");
  assert.equal(version("cmd:installed"), "installed");
  assert.equal(installed.sources.apps.apps[0].version, "old", "the installed document is not mutated");
  assert.throws(() => mergeScopedCatalogue({ schemaVersion: 2, entries: [] }, source, { appId: "app.a", deployedSources: [] }), /MISSING_CATALOGUE_SOURCE/);
});

test("RPC relocation replaces its stable ID instead of publishing two source incarnations",()=> {
  const base=doc({apps:{apps:[{id:"app.a"}]},rpc:{methods:[{id:"A.read",source:"old.js"}]},cli:{commands:[]},ui:{primitives:[],batches:[],static:[]}});
  const source=structuredClone(base);source.sources.rpc.methods=[{id:"A.read",source:"app/a/new.js"}];
  const merged=mergeScopedCatalogue(base,source,{appId:"app.a",deployedSources:["app/a/new.js"]});
  assert.deepEqual(merged.sources.rpc.methods,source.sources.rpc.methods);
});

test("one package sync preserves other installed packages and excludes unrelated WIP",()=> {
  const module=(rows,name="APPLICATION_PACKAGES")=>`// Generated catalog\nexport const ${name} = ${JSON.stringify(rows)};\n`;
  const installed=[{id:"a",package:"a",version:"old"},{id:"b",package:"b",version:"installed"}];
  const source=[{id:"a",package:"a",version:"new"},{id:"b",package:"b",version:"wip"},{id:"c",package:"c"}];
  const merged=mergeScopedPackageProjection(module(installed),module(source),{appId:"a",exportName:"APPLICATION_PACKAGES"});
  assert.ok(merged.includes('"new"'));assert.ok(merged.includes('"installed"'));
  assert.equal(merged.includes('"wip"'),false);assert.equal(merged.includes('"c"'),false);
  assert.throws(()=>mergeScopedPackageProjection(module(installed),module([{id:"a",package:"b"}]),{appId:"a",exportName:"APPLICATION_PACKAGES"}),/COLLISION/);
  assert.throws(()=>mergeScopedPackageProjection(module(installed),"export const APPLICATION_PACKAGES = execute();\n",{appId:"a",exportName:"APPLICATION_PACKAGES"}),/INVALID_PACKAGE_PROJECTION/);
  const removed=mergeScopedPackageProjection(module(installed,"APPLICATION_BACKENDS"),module([],"APPLICATION_BACKENDS"),{appId:"a",exportName:"APPLICATION_BACKENDS"});
  assert.equal(removed.includes('"a"'),false);assert.ok(removed.includes('"b"'));
  const shared=mergeScopedPackageProjection(module(installed),module(source),{appId:"a",appIds:["a","c"],exportName:"APPLICATION_PACKAGES"});
  assert.ok(shared.includes('"new"'));assert.ok(shared.includes('"installed"'));assert.ok(shared.includes('"c"'));assert.equal(shared.includes('"wip"'),false);
});
