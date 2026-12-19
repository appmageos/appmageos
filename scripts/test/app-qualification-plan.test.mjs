import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,rm,symlink} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {qualificationPlanSource,readQualificationPlan} from "../lib/app-qualification-plan.mjs";
import {qualifyApp} from "../qualify-app.mjs";
import { writeAgentSourcesFixture } from "../lib/agent-catalogue-sources.mjs";

const app={id:"org.appmage.Demo",package:{name:"demo"},guidanceSource:"docs/index.md"};
const plan={schemaVersion:1,appId:app.id};
async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),"app-test-plan-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(path.join(root,"subsystems/web-runtime/apps/demo/tests"),{recursive:true});
  return {root,file:path.join(root,qualificationPlanSource(app))};
}
test("packages derive one test-plan path, never parse Markdown or resurrect AI JSON",async t=>{
  const {root,file}=await fixture(t);
  await mkdir(path.join(root,"docs"));await writeFile(path.join(root,"docs/index.md"),"# A guide, not JSON\n");
  await writeFile(file,JSON.stringify(plan));
  const read=await readQualificationPlan(root,app);
  assert.deepEqual(read.findings,[]);assert.deepEqual(read.authored,plan);
  assert.equal(qualificationPlanSource({...app,guidanceSource:"elsewhere.agent.json"}),qualificationPlanSource(app));
  assert.equal(qualificationPlanSource({guidanceSource:"docs/index.md"}),null);
});
test("missing package plans are explicit unqualified findings",async t=>{
  const {root}=await fixture(t);
  const missing=await readQualificationPlan(root,app);
  assert.equal(missing.authored,null);assert.match(missing.findings.join(" "),/Qualification plan missing:/u);
  await mkdir(path.join(root,"project/agent-contracts/generated"),{recursive:true});
  await writeAgentSourcesFixture(root,{apps:{apps:[{...app,component:{source:"not-read.js"}}]}});
  const result=await qualifyApp(app.id,{root});
  assert.equal(result.passed,false);assert.ok(result.findings.includes("Qualification plan missing"));
});
test("malformed, wrong-identity, oversized and invalid-shaped plans fail closed",async t=>{
  const {root,file}=await fixture(t);
  for(const value of ["# Markdown", "[]", "null",JSON.stringify({...plan,appId:"other"}),JSON.stringify({...plan,operationInventory:{jobs:[null]}}),JSON.stringify({...plan,qualification:{checks:[{gates:"host"}]}})," ".repeat(1024*1024+1)]) {
    await writeFile(file,value);const read=await readQualificationPlan(root,app);
    assert.equal(read.authored,null);assert.match(read.findings.join(" "),/Qualification plan invalid:/u);
  }
});
test("a plan cannot escape its package even to another directory inside the repository",async t=>{
  const {root,file}=await fixture(t);
  const outside=path.join(root,"outside.json");await writeFile(outside,JSON.stringify(plan));await symlink(outside,file);
  const read=await readQualificationPlan(root,app);
  assert.equal(read.authored,null);assert.match(read.findings.join(" "),/escapes owning package/u);
  assert.throws(()=>qualificationPlanSource({...app,package:{name:"../other"}}),/Invalid application package/u);
});
test("package plans do not trust an embedded generated guidance inventory",async t=>{
  const {root}=await fixture(t);
  const read=await readQualificationPlan(root,{...app,guidance:{operationInventory:{status:"reviewed"}}});
  assert.equal(read.authored,null);assert.match(read.findings.join(" "),/Qualification plan missing/u);
});
