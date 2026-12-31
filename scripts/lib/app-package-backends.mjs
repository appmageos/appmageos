import {readFile, readdir, realpath} from "node:fs/promises";
import path from "node:path";
import {createRequire} from "node:module";
import {expandedSchema, schemaConstants} from "./input-shapes.mjs";

const oneLine=text=>text.replace(/(^|\s)\/\/[^\n]*/gu,"$1").replace(/\s+/gu," ").trim();

/** Build-time source inspection only: never import application modules. */
export async function extractApplicationBackend(root, descriptor) {
  const backend=descriptor.backend;
  if (backend.mode === "none") return {services:[],rpcs:[],coverage:[]};
  const require=createRequire(new URL("../../subsystems/web-runtime/apps/system-ui-server/package.json",import.meta.url));
  const {parse}=require("@babel/parser");
  const packagePrefix=`subsystems/web-runtime/apps/${descriptor.package}`;
  const packageRoot=await realpath(path.join(root,packagePrefix));
  const services=[],rpcs=[],coverage=[];
  for (const kind of ["services","rpc"]) {
    const directory=path.join(packageRoot,"src/server",kind);
    let entries;
    try {entries=await readdir(directory,{withFileTypes:true});}
    catch(error) {if(error.code === "ENOENT") continue;throw error;}
    for (const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
      if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith(".js")) continue;
      const source=`${packagePrefix}/src/server/${kind}/${entry.name}`;
      const file=await realpath(path.join(directory,entry.name));
      if (!file.startsWith(`${packageRoot}${path.sep}`)) throw new Error(`APP_BACKEND_SOURCE_ESCAPE: ${source}`);
      const text=await readFile(file,"utf8");
      const ast=parse(text,{sourceType:"module",plugins:["decorators-legacy"]});
      const exported=ast.program.body.find(node=>node.type === "ExportDefaultDeclaration");
      let declaration=exported?.declaration;
      if (declaration?.type === "Identifier") {
        const exportedName=declaration.name;
        declaration=ast.program.body.find(node=>node.type === "ClassDeclaration" && node.id?.name===exportedName);
      }
      if (declaration?.type !== "ClassDeclaration") {coverage.push({source,state:"not-detected"});continue;}
      const className=declaration.id?.name;
      if (!className) throw new Error(`APP_BACKEND_CLASS_NEEDS_NAME: ${source}`);
      if (kind === "services") {
        services.push({name:entry.name.slice(0,-3),className,source,module:`src/server/services/${entry.name}`,export:"default"});
        continue;
      }
      const rpcNames=new Set();
      for (const node of ast.program.body.filter(node=>node.type === "ImportDeclaration" && node.source.value === "@appmage/app-sdk/server")) {
        for (const specifier of node.specifiers) if (specifier.type === "ImportSpecifier" && specifier.imported.name === "rpcMethod") rpcNames.add(specifier.local.name);
      }
      const constants=schemaConstants(file);
      const methods=[];
      for (const method of declaration.body.body) {
        const decorators=(method.decorators || []).filter(item=>item.expression.type === "CallExpression" && rpcNames.has(item.expression.callee.name));
        if (!decorators.length) continue;
        if (decorators.length !== 1 || method.type !== "ClassMethod" || method.computed || method.static) throw new Error(`INVALID_APP_RPC_DECLARATION: ${source}`);
        const metadata=decorators[0].expression.arguments[0];
        if (metadata?.type !== "ObjectExpression" || metadata.properties.some(property=>property.type !== "ObjectProperty" || property.computed)) throw new Error(`APP_RPC_METADATA_MUST_BE_STATIC: ${source}`);
        const keys=metadata.properties.map(property=>property.key.name || property.key.value);
        if (new Set(keys).size !== keys.length) throw new Error(`APP_RPC_DUPLICATE_METADATA: ${source}`);
        const field=name=>metadata.properties.find(property=>(property.key.name || property.key.value) === name)?.value;
        const permission=field("permission");
        if (permission && !["StringLiteral","NullLiteral"].includes(permission.type)) throw new Error(`APP_RPC_PERMISSION_MUST_BE_LITERAL: ${source}`);
        const description=field("description"), schema=field("schema"), risk=field("risk"), sensitive=field("sensitive");
        if (sensitive && sensitive.type !== "BooleanLiteral") throw new Error(`APP_RPC_SENSITIVE_MUST_BE_LITERAL: ${source}`);
        if (risk && risk.type !== "StringLiteral") throw new Error(`APP_RPC_RISK_MUST_BE_LITERAL: ${source}`);
        const name=method.key.name || method.key.value;
        const record={name,permission:permission?.value || null,...(risk ? {risk:risk.value} : {}),...(sensitive?.value === true ? {sensitive:true} : {}),
          description:description?.type === "StringLiteral" ? description.value : "",
          schemaExpression:schema ? expandedSchema(oneLine(text.slice(schema.start,schema.end)),constants,oneLine) : null};
        // The body is only for the contract generator's risk classification (TASK-610);
        // non-enumerable so it never reaches a generated projection.
        Object.defineProperty(record,"code",{value:text.slice(method.body.start,method.body.end),enumerable:false});
        // The decorator's own text, for the agent catalogue's fields (intents, check, everyday ...).
        Object.defineProperty(record,"metadataText",{value:text.slice(metadata.start,metadata.end),enumerable:false});
        methods.push(record);
      }
      if (!methods.length) {coverage.push({source,state:"not-detected"});continue;}
      methods.sort((a,b)=>a.name.localeCompare(b.name));
      if(new Set(methods.map(method=>method.name)).size !== methods.length) throw new Error(`APP_RPC_DUPLICATE_METHOD: ${source}`);
      rpcs.push({className,source,module:`src/server/rpc/${entry.name}.transpiled.mjs`,export:"default",methods});
    }
  }
  return {services,rpcs,coverage};
}
