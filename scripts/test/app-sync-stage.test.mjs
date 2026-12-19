import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {validateGuestStage} from "../lib/app-sync-stage.mjs";

test("a staging path is retained for cleanup only after exact target validation",()=> {
  for(const response of ['{"surface":"desktop"}',"/tmp","/","/tmp/appmage-app-sync-A/../user", "/tmp/appmage-app-sync-A;shutdown",null]) {
    let directory;
    const removed=[];
    try {directory=validateGuestStage(response);assert.fail("unsafe response admitted");}
    catch(error) {assert.equal(error.message,"INVALID_GUEST_STAGE");}
    finally {if(directory)removed.push(directory);}
    assert.deepEqual(removed,[]);
  }
  assert.equal(validateGuestStage("/tmp/appmage-app-sync-Ab123\n"),"/tmp/appmage-app-sync-Ab123");
});
test("production sync assigns only the validated stage, never raw transport output",async()=> {
  const source=await readFile(new URL("../sync-app.mjs",import.meta.url),"utf8");
  const assignments=[...source.matchAll(/guestDirectory\s*=(?!=)\s*([^;]+)/gu)];
  assert.equal(assignments.length,1);
  assert.ok(assignments[0][1].startsWith("validateGuestStage("));
});
