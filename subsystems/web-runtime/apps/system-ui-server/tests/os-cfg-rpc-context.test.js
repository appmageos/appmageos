import assert from "node:assert/strict";import fs from "node:fs";import test from "node:test";
// The flags are rpc call's spec (cli/rpc.js); what os-cfg does with them is its action (os-cfg.js).
const source=["../src/bin/os-cfg.js","../src/server/ai/commands/cli/rpc.js"].map((f)=>fs.readFileSync(new URL(f,import.meta.url),"utf8")).join("\n");
test("os-cfg sends app identity and elevation only through RPC context",()=>{
  assert.match(source,/flag: "--elevation-token <token>"/);assert.match(source,/context\.elevationToken = options\.elevationToken/);
  assert.match(source,/identity\.appId \|\| "user-session-server"/);assert.match(source,/method, params, context/);
  assert.match(source,/--elevate <scopes>/);assert.match(source,/--password-stdin/);assert.match(source,/readFileSync\(0, 'utf8'\)/);
  assert.match(source,/--params-base64 <base64url>/);assert.match(source,/Buffer\.from\(encoded,[\s\S]*'base64url'\)/);
});
