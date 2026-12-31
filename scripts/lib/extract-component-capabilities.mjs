import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";

// Uses the existing build-time AST parser, never Babel transformation, imports
// of application modules, evaluation of metadata, or callback execution.
export async function extractComponentCapabilities(componentFile, root, { packageRoot = path.dirname(componentFile) } = {}) {
  const require = createRequire(path.join(root, "subsystems/web-runtime/apps/system-ui-server/package.json"));
  const { parse } = require("@babel/parser");
  const helperFile = path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/client/core/ComponentCapabilities.js");
  const documentSchemaFile = path.join(root, "subsystems/web-runtime/apps/system-ui-server/src/client/components/app-shell/DocumentQuestion.js");
  const commands = [], states = [], gaps = [];
  const visited = new Set();
  const unknown = Symbol("not-detected");
  const boundary = await realpath(packageRoot), modules = new Map();
  async function ownedImport(file, specifier) {
    if (!specifier.startsWith(".")) return null;
    const candidate=path.resolve(path.dirname(file),specifier);
    if (!candidate.startsWith(`${boundary}${path.sep}`) || !/\.(?:js|mjs)$/u.test(candidate)
      || /[\\/](?:vendor|vendors)[\\/]/u.test(candidate)) return null;
    let canonical;
    try {canonical=await realpath(candidate);} catch(error) {if(error.code === "ENOENT") return null;throw error;}
    return canonical.startsWith(`${boundary}${path.sep}`) ? canonical : null;
  }
  async function sourceModule(file) {
    if(modules.has(file)) return modules.get(file);
    const source=await readFile(file,"utf8"), ast=parse(source,{sourceType:"module"});
    const constants=new Map(), exports=new Map(), aliases=[];
    constants.shadowedBuiltins=new Set();
    const bindingNames=node=>{
      if(!node) return [];
      if(node.type==="Identifier") return [node.name];
      if(node.type==="RestElement") return bindingNames(node.argument);
      if(node.type==="AssignmentPattern") return bindingNames(node.left);
      if(node.type==="ArrayPattern") return node.elements.flatMap(bindingNames);
      if(node.type==="ObjectPattern") return node.properties.flatMap(property=>bindingNames(property.type==="RestElement"?property.argument:property.value));
      return [];
    };
    for(const statement of ast.program.body) {
      const declaration=["ExportNamedDeclaration","ExportDefaultDeclaration"].includes(statement.type)?statement.declaration:statement;
      const names=statement.type==="ImportDeclaration" ? statement.specifiers.map(item=>item.local.name)
        : declaration?.type==="VariableDeclaration" ? declaration.declarations.flatMap(item=>bindingNames(item.id))
        : ["FunctionDeclaration","ClassDeclaration"].includes(declaration?.type) ? [declaration.id?.name] : [];
      for(const name of names) if(["Object","Set"].includes(name)) constants.shadowedBuiltins.add(name);
    }
    const module={source,ast,constants,exports};modules.set(file,module);
    for(const statement of ast.program.body) {
      const declaration=statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if(declaration?.type === "VariableDeclaration" && declaration.kind === "const") {
        for(const item of declaration.declarations) if(item.id.type === "Identifier") {
          const binding={node:item.init,environment:constants};constants.set(item.id.name,binding);
          if(statement.type === "ExportNamedDeclaration") exports.set(item.id.name,binding);
        }
      }
      if(statement.type === "ExportNamedDeclaration" && !statement.source) {
        for(const item of statement.specifiers) aliases.push([item.exported.name || item.exported.value,item.local.name]);
      }
    }
    for(const statement of ast.program.body) {
      if(statement.type !== "ImportDeclaration") continue;
      let imported=await ownedImport(file,statement.source.value);
      // The input schema that names one document is shared by every app with documents.
      if(statement.source.value === "@appmage/app-sdk" && statement.specifiers.some(item=>item.imported?.name === "DOCUMENT_SCHEMA")) imported=documentSchemaFile;
      if(!imported) continue;
      const dependency=await sourceModule(imported);
      for(const item of statement.specifiers) if(item.type === "ImportSpecifier") {
        const binding=dependency.exports.get(item.imported.name || item.imported.value);
        if(binding) constants.set(item.local.name,binding);
      }
    }
    for(const [exported,local] of aliases) if(constants.has(local)) exports.set(exported,constants.get(local));
    // Do not claim a literal constant describes final module data when an
    // eager statement can mutate it. Method/function bodies are not executed
    // by discovery; nonliteral initializers already remain unknown.
    if(ast.program.body.some(statement=>statement.type === "ExpressionStatement")) {
      constants.eagerMutation=true;
      for(const binding of constants.values()) binding.unsafe=true;
    }
    return module;
  }
  async function scan(file) {
    if (visited.has(file)) return;
    visited.add(file);
    const {source,ast,constants} = await sourceModule(file);
    const helpers = new Map();
    for (const statement of ast.program.body) {
      if (statement.type === "ImportDeclaration") {
        const module = statement.source.value;
        const canonical = ["@appmage/app-sdk", "@appmage/app-sdk/component"].includes(module) || (module.startsWith(".") && path.resolve(path.dirname(file), module) === helperFile);
        if (canonical) for (const item of statement.specifiers) {
          if (item.type === "ImportSpecifier" && ["command", "state"].includes(item.imported.name)) helpers.set(item.local.name, item.imported.name);
        }
      }
    }
    function literal(node, seen = new Set(), environment = constants) {
      if (!node) return unknown;
      if (["StringLiteral", "NumericLiteral", "BooleanLiteral"].includes(node.type)) return node.value;
      if (node.type === "NullLiteral") return null;
      if (node.type === "UnaryExpression" && node.operator === "-" && node.argument.type === "NumericLiteral") return -node.argument.value;
      if (node.type === "Identifier" && environment.has(node.name)) {
        const binding=environment.get(node.name);
        if(binding.unsafe || seen.has(binding)) return unknown;
        return literal(binding.node,new Set([...seen,binding]),binding.environment);
      }
      if (node.type === "ArrayExpression") {
        const values=[];
        for(const item of node.elements) {
          if(item?.type!=="SpreadElement") {const value=literal(item,seen,environment);if(value===unknown)return unknown;values.push(value);}
          else {
            const argument=item.argument;
            let spread;
            if(argument.type==="NewExpression" && argument.callee.type==="Identifier" && argument.callee.name==="Set"
              && argument.arguments.length===1 && !environment.shadowedBuiltins?.has("Set") && !environment.eagerMutation) {
              const input=literal(argument.arguments[0],seen,environment);
              if(!Array.isArray(input) || input.some(value=>value!==null && typeof value==="object")) return unknown;
              spread=[...new Set(input)]; // scalar JSON data only; never instantiate source code
            } else spread=literal(argument,seen,environment);
            if(!Array.isArray(spread))return unknown;
            values.push(...spread);
          }
          if(values.length>4096)return unknown;
        }
        return values;
      }
      // Tiny allowlisted structural projection, not a JS interpreter. Only
      // literal JSON data participates; callbacks/getters/custom calls do not.
      if(node.type==="CallExpression" && node.callee.type==="MemberExpression" && !node.callee.computed && !environment.eagerMutation) {
        const callee=node.callee;
        if(callee.object.type==="Identifier" && callee.object.name==="Object" && !environment.shadowedBuiltins?.has("Object")
          && ["keys","values"].includes(callee.property.name) && node.arguments.length===1) {
          const value=literal(node.arguments[0],seen,environment);
          if(!value || value===unknown || typeof value!=="object" || Array.isArray(value))return unknown;
          const keys=Object.keys(value);if(keys.length>4096)return unknown;
          return callee.property.name==="keys" ? keys : keys.map(key=>value[key]);
        }
        if(callee.property.name==="flat" && node.arguments.length<=1) {
          const array=literal(callee.object,seen,environment);
          const depth=node.arguments.length ? literal(node.arguments[0],seen,environment) : 1;
          if(!Array.isArray(array) || !Number.isInteger(depth) || depth<0 || depth>4)return unknown;
          const flattened=array.flat(depth);return flattened.length>4096 ? unknown : flattened;
        }
      }
      if (node.type === "ObjectExpression") {
        const result = {};
        for (const property of node.properties) {
          if (property.type === "SpreadElement") {
            const spread = literal(property.argument, seen, environment);
            if (!spread || spread === unknown || typeof spread !== "object" || Array.isArray(spread)) return unknown;
            for (const [key, value] of Object.entries(spread)) {
              Object.defineProperty(result, key, { value, enumerable: true, configurable: true });
            }
            continue;
          }
          if (property.type !== "ObjectProperty" || property.computed) return unknown;
          const key = property.key.name ?? property.key.value, value = literal(property.value, seen, environment);
          if (typeof key !== "string" || value === unknown) return unknown;
          Object.defineProperty(result, key, { value, enumerable: true, configurable: true });
        }
        return result;
      }
      return unknown;
    }
    function walk(node, component = null) {
      if (!node || typeof node !== "object") return;
      if (["ClassDeclaration", "ClassExpression"].includes(node.type)) {
        if (component) return; // Nested dynamically-created classes are not entry components.
        component = node.id?.name || null;
      }
      if (node.type === "ClassProperty" && !node.static && !node.computed && component
        && node.value?.type === "CallExpression" && node.value.callee.type === "Identifier"
        && helpers.has(node.value.callee.name)) {
        const kind = helpers.get(node.value.callee.name), field = node.key.name;
        const metadata = node.value.arguments[0], callback = node.value.arguments[1];
        const provenance = { source: path.relative(root, file), component, field };
        if (metadata?.type !== "ObjectExpression" || node.value.arguments.length !== 2
          || !["FunctionExpression", "ArrowFunctionExpression"].includes(callback?.type)) {
          gaps.push({ ...provenance, kind, coverage: "not-detected", reason: "literal metadata and inline callback required" });
        } else {
          const properties = new Map();
          let supported = true;
          for (const property of metadata.properties) {
            const key = property.key?.name ?? property.key?.value;
            const allowed = kind === "command"
              // intents, evidence, everyday, agent, risk, humanOnly, runsCode, background: catalogue metadata (TASK-640; ComponentCapabilities).
              ? ["id", "description", "inputSchema", "enabled", "verify", "timeoutMs", "intents", "evidence", "everyday", "agent", "risk", "humanOnly", "asksPerson", "runsCode", "background", "paths", "destinations", "returns", "private", "overlaps", "sameAction", "loses", "localWhen"]
              : ["id", "description", "inputSchema", "subscribe", "intents", "private", "returns"];
            if (!["ObjectProperty", "ObjectMethod"].includes(property.type) || property.computed || typeof key !== "string"
              || !allowed.includes(key) || properties.has(key) || (property.type === "ObjectMethod" && property.kind !== "method")) supported = false;
            else if (["enabled", "verify", "subscribe"].includes(key) && property.type === "ObjectProperty"
              && !["FunctionExpression", "ArrowFunctionExpression"].includes(property.value.type)) supported = false;
            else properties.set(key, property);
          }
          const id = literal(properties.get("id")?.value), description = literal(properties.get("description")?.value);
          const schemaNode = properties.get("inputSchema")?.value;
          const schema = kind === "state" && !schemaNode ? { type: "object", additionalProperties: false } : literal(schemaNode);
          if (!supported || typeof id !== "string" || typeof description !== "string" || !description.trim()
            || !/^[a-z][a-z0-9.-]{1,127}$/.test(id)) {
            gaps.push({ ...provenance, kind, coverage: "not-detected", reason: "literal stable identity and description required" });
          } else {
            const entry = { id, kind: kind === "command" ? "feature-command" : "feature-state", ...provenance,
              description, inputSchema: schema === unknown ? null : schema,
              schemaCoverage: schema === unknown ? "not-detected" : "source-derived",
              verification: kind === "command" && properties.has("verify"),
              ...Object.fromEntries(["intents", "evidence", "everyday", "agent", "risk", "humanOnly", "asksPerson", "runsCode", "background", "paths", "destinations", "returns", "private", "sameAction", "loses", "localWhen"].filter((k) => properties.has(k))
                .map((k) => [k, literal(properties.get(k).value)]).filter(([, v]) => v !== unknown)),
              schemaExpression: schemaNode ? source.slice(schemaNode.start, schemaNode.end) : "{ type: \"object\", additionalProperties: false }" };
            (kind === "command" ? commands : states).push(entry);
            if (schema === unknown) gaps.push({ ...provenance, id, kind, coverage: "not-detected", reason: "dynamic input schema" });
          }
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (["loc", "start", "end", "extra", "comments", "tokens"].includes(key)) continue;
        if (Array.isArray(value)) for (const child of value) walk(child, component);
        else if (value && typeof value === "object") walk(value, component);
      }
    }
    // Module-level classes only: a function-local helper name can be shadowed,
    // and runtime-generated classes cannot be advertised as static components.
    for (const statement of ast.program.body) {
      const declaration = ["ExportNamedDeclaration", "ExportDefaultDeclaration"].includes(statement.type) ? statement.declaration : statement;
      if (declaration?.type === "ClassDeclaration") walk(declaration);
    }
    for (const statement of ast.program.body) {
      if (statement.type !== "ImportDeclaration" || !statement.source.value.startsWith(".")) continue;
      const imported = await ownedImport(file, statement.source.value);
      if (imported && imported !== helperFile) await scan(imported);
    }
  }
  await scan(path.resolve(componentFile));
  const keys = new Set();
  for (const item of [...commands, ...states]) {
    const key = `${item.source}:${item.component}:${item.id}`;
    if (keys.has(key)) throw new Error(`Duplicate capability in component scope: ${item.id}`);
    keys.add(key);
  }
  const sort = items => items.sort((a, b) => String(a.id || "").localeCompare(String(b.id || "")) || a.source.localeCompare(b.source) || a.field.localeCompare(b.field));
  return { commands: sort(commands), states: sort(states), gaps: sort(gaps) };
}
