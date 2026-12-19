import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const rpc=fs.readFileSync(new URL("../src/server/rpc/TaskRunnerRpc.js",import.meta.url),"utf8");
const service=fs.readFileSync(new URL("../src/server/services/RootInteractionService.js",import.meta.url),"utf8");
const overlay=fs.readFileSync(new URL("../../desktop-shell/src/client/components/overlays/TaskRunnerOverlay.js",import.meta.url),"utf8");

test("interaction responses are typed, app scoped, and never arbitrary",()=>{
  assert.match(rpc,/scopes:\s*\["interaction\.respond"\]/);
  assert.match(rpc,/z\.enum\(\["quarantine","delete","keep-blocked","ignore-once","cancel","confirm","retry","reauthenticate"\]\)/);
  assert.doesNotMatch(service,/exec\(|shell:\s*true/);
  assert.match(service,/spawn\(ROOTCTL,\s*\["interaction-watch"\]/);
  assert.match(service,/root\.run\(\["interaction-respond",\s*id,\s*String\(generation\),\s*action\]/);
  assert.match(service,/interaction-watch/);
  assert.match(overlay,/root-interactions-changed/);
  assert.match(overlay,/requestElevationForApp\(app,\s*\["interaction\.respond"\]\)/);
  assert.match(overlay,/revokeElevationToken/);
  assert.doesNotMatch(overlay,/interactionTimer=setInterval/);
});
