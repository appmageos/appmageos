import {readApplicationPackages} from "./lib/app-package-manifests.mjs";
import {spawn} from "node:child_process";

// No hand-maintained app list. The same authoritative manifests used by
// loading/build/sync determine the app-owned host regression suites.
//   node scripts/test-app-packages.mjs [--allow-network] [--skip <app-id>]...
// --allow-network lets npm fetch locked registry dependencies a clean machine has not cached yet.
// --skip names an app whose suite cannot run on this machine; it is reported, never hidden.
const args=process.argv.slice(2);
const skip=new Set();
let network=false;
for(let i=0;i<args.length;i++) {
  if(args[i]==="--skip" && args[i+1]) skip.add(args[++i]);
  else if(args[i]==="--allow-network") network=true;
  else throw new Error(`Usage: test-app-packages.mjs [--allow-network] [--skip <app-id>]... (got ${args[i]})`);
}
const apps=await readApplicationPackages(process.cwd());
const unknown=[...skip].filter(id=>!apps.some(app=>app.id===id));
if(unknown.length) throw new Error(`Unknown app id: ${unknown.join(", ")}`);
const tool=(operation,id,extra=[])=>new Promise((resolve,reject)=> {
  const child=spawn(process.execPath,["scripts/app-package-tools.mjs",operation,id,...extra],{stdio:"inherit"});
  child.on("error",reject);child.on("exit",status=>resolve(status ?? 1));
});
// Suites import other apps' modules (App Center reads Machines' Box catalogue), so every app's
// local dependencies are linked before the first suite runs, as in a long-lived checkout.
for(const app of apps) if(await tool("deps",app.id,network ? ["--allow-network"] : [])) throw new Error(`Could not link the dependencies of ${app.id}`);
const failed=[];
for(const app of apps) {
  if(skip.has(app.id)) continue;
  process.stdout.write(`Testing application package ${app.id}\n`);
  if(await tool("test",app.id)) failed.push(app.id);
}
const ran=apps.length-skip.size;
process.stdout.write(`${ran-failed.length}/${ran} application packages passed${failed.length ? `; failed: ${failed.join(", ")}` : ""}${skip.size ? `; not run here: ${[...skip].join(", ")}` : ""}\n`);
process.exitCode=failed.length ? 1 : 0;
