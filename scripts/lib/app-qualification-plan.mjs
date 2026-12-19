import {open, realpath} from "node:fs/promises";
import path from "node:path";

const MAX_BYTES=1024*1024;
export function qualificationPlanSource(app) {
  if(app.package) {
    const name=app.package.name;
    if(typeof name!=="string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name)) throw new Error("Invalid application package identity");
    return `subsystems/web-runtime/apps/${name}/tests/qualification.json`;
  }
  // Transitional unmigrated sources only. Markdown is never JSON input.
  return typeof app.guidanceSource==="string" && app.guidanceSource.endsWith(".json") ? app.guidanceSource : null;
}

export async function readQualificationPlan(root,app,{resolveFile}={}) {
  let source;
  try {source=qualificationPlanSource(app);}
  catch(error) {return {source:null,authored:null,findings:[error.message]};}
  if(!source) return {source:null,authored:null,findings:["Qualification plan missing"]};
  let handle;
  try {
    if(path.isAbsolute(source) || source.includes("\\") || source.split("/").includes("..")) throw new Error("Invalid qualification plan path");
    const canonicalRoot=await realpath(root);
    const target=await realpath(resolveFile ? await resolveFile(source) : path.join(canonicalRoot,source));
    if(!target.startsWith(`${canonicalRoot}${path.sep}`)) throw new Error("Qualification plan escapes repository");
    if(app.package) {
      const packagePath=path.join(canonicalRoot,"subsystems/web-runtime/apps",app.package.name);
      if(await realpath(packagePath)!==packagePath || !target.startsWith(`${packagePath}${path.sep}`)) throw new Error("Qualification plan escapes owning package");
    }
    handle=await open(target,"r");
    if(!(await handle.stat()).isFile()) throw new Error("Qualification plan is not a regular file");
    const buffer=Buffer.alloc(MAX_BYTES+1);
    let length=0;
    while(length<buffer.length) {
      const {bytesRead}=await handle.read(buffer,length,buffer.length-length,null);
      if(!bytesRead) break;
      length+=bytesRead;
    }
    if(length>MAX_BYTES) throw new Error("Qualification plan exceeds 1 MiB");
    const authored=JSON.parse(buffer.subarray(0,length).toString("utf8"));
    if(!authored || typeof authored!=="object" || Array.isArray(authored)) throw new Error("Qualification plan must be an object");
    if(app.package && authored.schemaVersion!==1) throw new Error("Qualification plan schemaVersion must be 1");
    if(authored.appId!==app.id) throw new Error("Qualification plan appId mismatched");
    for(const key of ["operationInventory","qualification"]) {
      if(authored[key]!==undefined && (!authored[key] || typeof authored[key]!=="object" || Array.isArray(authored[key]))) throw new Error(`Qualification plan ${key} must be an object`);
    }
    for(const [container,key] of [[authored.operationInventory,"jobs"],[authored.operationInventory,"reviewedSources"],[authored.operationInventory,"unsupportedJobs"],[authored.qualification,"checks"]]) {
      if(container?.[key]!==undefined && (!Array.isArray(container[key]) || container[key].some(item=>!item || typeof item!=="object" || Array.isArray(item)))) throw new Error(`Qualification plan ${key} must be an object array`);
    }
    for(const check of authored.qualification?.checks || []) for(const key of ["jobs","gates","files","argv"]) {
      if(check[key]!==undefined && (!Array.isArray(check[key]) || check[key].some(value=>typeof value!=="string"))) throw new Error(`Qualification check ${key} must be a string array`);
    }
    for(const reviewed of authored.operationInventory?.reviewedSources || []) {
      if(typeof reviewed.path!=="string") throw new Error("Reviewed source path must be a string");
    }
    return {source,authored,findings:[]};
  } catch(error) {
    return {source,authored:null,findings:[error.code==="ENOENT" ? `Qualification plan missing: ${source}` : `Qualification plan invalid: ${error.message}`]};
  } finally {await handle?.close();}
}
