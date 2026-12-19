import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {assertPackageLoaderAdmission} from "../lib/app-sync-admission.mjs";
const row={id:"org.appmage.Camera",package:"camera",entrypoints:[{route:"/camera",componentUrl:"/app-packages/camera/src/client/components/OsCameraApp.js"}]};
const projection=rows=>`// Generated data\nexport const APPLICATION_PACKAGES = ${JSON.stringify(rows,null,2)};\n`;
const rejected=fn=>assert.throws(fn,/APP_PACKAGE_LOADER_NOT_ADMITTED/);

test("first migration cannot copy/delete source before loader admission",()=>{
  for(const installed of ["",projection([]),projection([{...row,id:"org.appmage.Other"}]),"export const APPLICATION_PACKAGES = (()=>[])();\n"])
    rejected(()=>assertPackageLoaderAdmission(installed,projection([row]),row.id));
});
test("an unchanged selected package permits app-only sync despite unrelated catalog changes",()=>{
  assertPackageLoaderAdmission(projection([row]),projection([{id:"org.appmage.Other",package:"other"},row]),row.id);
});
test("changed launch metadata requires explicit shared admission",()=>{
  const altered={...row,entrypoints:[{route:"/camera",componentUrl:"/components/OsCameraApp.js"}]};
  rejected(()=>assertPackageLoaderAdmission(projection([altered]),projection([row]),row.id));
});
test("production admission is checked before any staging or guest writes",async()=>{
  const source=await readFile(new URL("../sync-app.mjs",import.meta.url),"utf8");
  const admission=source.indexOf("assertPackageLoaderAdmission(installed");
  assert.ok(admission>0);
  assert.ok(admission<source.indexOf("const directory = await mkdtemp"));
  assert.ok(source.includes("plan.package && !sharedComponentApi"));
});
