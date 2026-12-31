// Every input a schema names, at any depth, read from its source text (zod, as the RPC decorators write
// it) or from a JSON schema (app commands). Nothing is evaluated.
//   [{ key: "attachments[].path", type: "string" | "open" | "other" }]
// "open" is an input whose contents the schema leaves open (z.any, z.unknown, a record): what is in it
// cannot be seen here.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(path.join(root, "subsystems/web-runtime/apps/system-ui-server/package.json"));

const STRINGS = new Set(["string", "url", "email", "uuid", "templateLiteral"]);
const OTHERS = new Set(["number", "boolean", "bigint", "date", "enum", "nativeEnum", "literal", "null", "undefined", "void", "never", "int", "instanceof"]);

/** Finds a schema named by a constant: in this file, or in a file of ours it imports. */
export function schemaConstants(file) {
  const { parse } = require("@babel/parser");
  let program;
  try { program = parse(readFileSync(file, "utf8"), { sourceType: "module", plugins: ["decorators"] }).program; } catch { return () => null; }
  const source = readFileSync(file, "utf8");
  return (name) => {
    for (const statement of program.body) {
      const declaration = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
      if (declaration?.type === "VariableDeclaration") for (const item of declaration.declarations) {
        if (item.id.name === name && item.init) return { expression: source.slice(item.init.start, item.init.end), constants: schemaConstants(file) };
      }
      if (statement.type === "ImportDeclaration" && statement.source.value.startsWith(".")) for (const item of statement.specifiers) {
        if (item.type === "ImportSpecifier" && item.local.name === name) return schemaConstants(path.resolve(path.dirname(file), statement.source.value))(item.imported.name);
      }
    }
    return null;
  };
}

/** The expression with every zod schema it names written out, so a reader sees the fields and not a name.
 * Other constants (a limit, a list) stay as they are. `tidy` makes one line of an inserted source. */
export function expandedSchema(expression, constants, tidy = (text) => text, depth = 0) {
  if (!expression || depth >= 8) return expression;
  const { parseExpression } = require("@babel/parser");
  let tree;
  try { tree = parseExpression(expression); } catch { return expression; }
  const named = [];
  const visit = (node, before = "") => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((item) => visit(item)); return; }
    if (node.type === "Identifier") {
      const found = node.name === "z" ? null : constants(node.name);
      if (found && /^z\s*\./u.test(found.expression)) named.push({ start: node.start, end: node.end, text: before + expandedSchema(tidy(found.expression), found.constants, tidy, depth + 1) });
      return;
    }
    if (/Function/u.test(node.type || "")) return;
    for (const [part, value] of Object.entries(node)) {
      if (["loc", "extra", "errors", "comments"].includes(part)) continue;
      if (!node.computed && ((part === "key" && node.type === "ObjectProperty") || (part === "property" && node.type === "MemberExpression"))) continue;
      visit(value, node.shorthand && part === "value" ? `${node.key.name}: ` : ""); // `{ provider }` is `{ provider: provider }`
    }
  };
  visit(tree);
  let out = expression;
  for (const at of named.sort((a, b) => b.start - a.start)) out = `${out.slice(0, at.start)}${at.text}${out.slice(at.end)}`;
  return out;
}

export function zodInputs(expression, constants = () => null) {
  if (!expression) return [];
  const { parseExpression } = require("@babel/parser");
  let tree;
  if (/^[A-Za-z_$][\w$]*\.shape$/u.test(expression)) expression = expression.replace(/\.shape$/u, "");
  expression = expression.replace(/(^|[\s,{])\/\/[^\n]*/gu, "$1");
  try { tree = parseExpression(expression); } catch { return [{ key: "", type: "open" }]; }
  const out = [];
  let depth = 0;
  const named = (name, key) => {
    const found = depth < 8 ? constants(name) : null;
    if (!found) { out.push({ key, type: "open" }); return; }
    depth += 1;
    for (const item of zodInputs(found.expression, found.constants)) out.push({ key: `${key}${key && item.key && !item.key.startsWith("[]") ? "." : ""}${item.key}`, type: item.type });
    depth -= 1;
  };
  /** A constant's source: { tree, constants }, or null. */
  const source = (name) => {
    const found = constants(name);
    if (!found) return null;
    try { return { tree: parseExpression(found.expression), constants: found.constants }; } catch { return null; }
  };
  /** A schema or a table of schemas that belongs to another constant: read with that file's own names. */
  const elsewhere = (node, text, names, key, table) => {
    if (depth >= 8) { out.push({ key, type: "open" }); return; }
    depth += 1;
    const inner = zodInputs(table ? `z.object(${text})` : text, names);
    for (const item of inner) out.push({ key: `${key}${key && item.key && !item.key.startsWith("[]") ? "." : ""}${item.key}`, type: item.type });
    depth -= 1;
  };
  const walk = (node, key) => {
    if (node?.type === "Identifier") { named(node.name, key); return; }
    if (node?.type === "MemberExpression" && node.object.type === "Identifier" && node.object.name !== "z" && !node.computed) {
      // `activity.id`: one schema of a table of schemas
      const found = source(node.object.name);
      const property = found?.tree.type === "ObjectExpression" && found.tree.properties.find((item) => (item.key?.name ?? item.key?.value) === node.property.name);
      if (property?.value) { elsewhere(property.value, constants(node.object.name).expression.slice(property.value.start, property.value.end), found.constants, key); return; }
    }
    if (node?.type === "CallExpression" && node.callee.type === "Identifier" && !node.arguments.length) {
      // `displayName()`: a constant function that returns one schema
      const found = source(node.callee.name);
      if (found?.tree.type === "ArrowFunctionExpression" && !found.tree.params.length && found.tree.body.type !== "BlockStatement") { elsewhere(found.tree.body, constants(node.callee.name).expression.slice(found.tree.body.start, found.tree.body.end), found.constants, key); return; }
    }
    if (node?.type !== "CallExpression" || node.callee.type !== "MemberExpression") { out.push({ key, type: "open" }); return; }
    const name = node.callee.property.name;
    if (node.callee.object.type !== "Identifier" || node.callee.object.name !== "z") {
      if (name === "extend" || name === "merge") for (const arg of node.arguments) fields(arg, key);
      if (name === "or" || name === "and") for (const arg of node.arguments) walk(arg, key);
      walk(node.callee.object, key); // .optional(), .max(5), … leave the shape as it is
      return;
    }
    const [first, second] = node.arguments;
    if (STRINGS.has(name)) out.push({ key, type: "string" });
    else if (OTHERS.has(name)) out.push({ key, type: "other" });
    else if (name === "object" || name === "strictObject" || name === "looseObject") fields(first, key);
    else if (name === "array" || name === "set") walk(first, `${key}[]`);
    else if (name === "record" || name === "map") walk(second || first, `${key}${key ? "." : ""}*`);
    else if (name === "union" || name === "tuple") for (const item of first?.elements || []) walk(item, name === "tuple" ? `${key}[]` : key);
    else if (name === "discriminatedUnion") for (const item of second?.elements || []) walk(item, key);
    else if (name === "preprocess") walk(second, key); // the first argument is a function, not a schema
    else if (name === "lazy" && first?.type === "ArrowFunctionExpression") walk(first.body, key);
    else if (["optional", "nullable", "nullish", "intersection"].includes(name)) {
      for (const arg of node.arguments) if (["CallExpression", "Identifier"].includes(arg.type)) walk(arg, key);
    } else out.push({ key, type: "open" });
  };
  const fields = (node, key) => {
    if (node?.type === "Identifier") {
      const found = source(node.name);
      if (found?.tree.type === "ObjectExpression") elsewhere(found.tree, constants(node.name).expression, found.constants, key, true);
      else named(node.name, key);
      return;
    }
    if (node?.type !== "ObjectExpression") { out.push({ key, type: "open" }); return; }
    for (const property of node.properties) {
      if (property.type === "SpreadElement" && property.argument.type === "Identifier") {
        const found = source(property.argument.name);
        if (found?.tree.type === "ObjectExpression") { elsewhere(found.tree, constants(property.argument.name).expression, found.constants, key, true); continue; }
      }
      if (property.type !== "ObjectProperty") { out.push({ key, type: "open" }); continue; }
      walk(property.value, `${key}${key ? "." : ""}${property.key.name ?? property.key.value}`);
    }
  };
  walk(tree, "");
  return unique(out);
}

export function jsonSchemaInputs(schema, key = "", out = []) {
  if (!schema || typeof schema !== "object") return out;
  for (const branch of [...(schema.oneOf || []), ...(schema.anyOf || []), ...(schema.allOf || [])]) jsonSchemaInputs(branch, key, out);
  const type = [schema.type].flat();
  if (schema.properties) for (const [name, value] of Object.entries(schema.properties)) jsonSchemaInputs(value, `${key}${key ? "." : ""}${name}`, out);
  if (schema.items) jsonSchemaInputs(schema.items, `${key}[]`, out);
  if (type.includes("string")) out.push({ key, type: schema.enum || schema.const !== undefined ? "other" : "string" });
  else if (type.includes("object") && !schema.properties && schema.additionalProperties !== false) out.push({ key, type: "open" });
  else if (!schema.type && !schema.properties && !schema.items && !schema.oneOf && !schema.anyOf && !schema.allOf) out.push({ key, type: schema.enum || schema.const !== undefined ? "other" : "open" });
  return key ? out : unique(out);
}

const unique = (list) => [...new Map(list.map((item) => [`${item.key}\0${item.type}`, item])).values()];

/** The `paths: {…}` or `destinations: {…}` of a decorator's metadata: a plain object of texts. */
export function declaredInputs(metadata, name) {
  const at = metadata.search(new RegExp(`(?:^|[{,\\s])${name}\\s*:\\s*\\{`, "u"));
  if (at < 0) return undefined;
  const body = metadata.slice(metadata.indexOf("{", at + 1) + 1);
  const literal = body.slice(0, body.indexOf("}"));
  const pair = /(?:"([^"]+)"|'([^']+)'|(\w+))\s*:\s*(?:"([^"]*)"|'([^']*)')/gu;
  if (literal.replace(pair, "").replace(/[,\s]/gu, "")) throw new Error(`${name} must be a plain object of texts: ${literal.trim().slice(0, 120)}`);
  return Object.fromEntries([...literal.matchAll(pair)].map((m) => [m[1] ?? m[2] ?? m[3], m[4] ?? m[5]]));
}

/** Names of the marks that say who wrote or made something (system-ui-server/src/server/helpers/whose-words.js). */
const WRITER_MARKS = new Set(["own", "isOwn", "ownWords", "writtenBy", "writer", "createdBy", "madeBy", "byPerson", "fromPerson", "outsideText"]);
/** Inputs that say who wrote something: the server works that out from who is calling, a request can't. */
export const claimedMarks = ({ id, inputs }) => inputs.filter(({ key }) => WRITER_MARKS.has(last(key))).map(({ key }) => `${id}: "${key}" lets the caller say who wrote something; take it from whose-words.js`);

const last = (key) => key.replace(/\[\]/gu, "").split(".").pop() || "";
const wordsOf = (key) => last(key).replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase().split(/[^a-z0-9]+/u);
const PATH_WORDS = new Set(["path", "paths", "dir", "dirs", "directory", "directories", "folder", "folders", "file", "files", "filename", "under", "archive", "destination", "source", "sources", "target", "targets", "media", "image", "images", "screenshots", "attachment", "attachments", "wallpaper", "root", "roots"]);
const URL_WORDS = new Set(["url", "urls", "uri", "uris", "href", "link", "links", "endpoint", "webhook", "feed", "website", "homepage"]);

// Where a command starts ("cwd") is not a file it opens, so it is not in the list.
/** Whether an input's name reads like a file or folder. An id, a name or a count of one does not. */
export const looksLikePath = (key) => { const words = wordsOf(key); return PATH_WORDS.has(words.at(-1)) || (words.length > 1 && PATH_WORDS.has(words[0]) && words.at(-1) === "path"); };
/** Whether an input's name reads like a web address. */
export const looksLikeAddress = (key) => URL_WORDS.has(wordsOf(key).at(-1));

/**
 * What is wrong with the declarations of one operation: an input that reads like a path or an address
 * and is declared neither way, contents left open, and a declaration of an input that does not exist.
 * @param {{ id: string, inputs: {key:string,type:string}[], paths?: object, destinations?: object, open?: boolean }} operation
 *   open: the operation hands files or messages on, so contents left open must name their files too
 * Contents left open always say whether an address in them is opened: the gate for web addresses judges
 * every address it finds in an undeclared input.
 */
export function undeclaredInputs({ id, inputs, paths = {}, destinations = {}, open = true }) {
  const problems = [];
  const covers = (declared, key) => Object.keys(declared).some((name) => name === key || `${name}[]` === key || name.startsWith(`${key}.`) || name.startsWith(`${key}[]`) || name === key.replace(/(?:\[\]|\.\*)+$/u, "") || (key === "" && name));
  for (const { key, type } of inputs) {
    if (type === "other") continue;
    if (type === "string" && looksLikePath(key) && !covers(paths, key) && !covers(destinations, key)) problems.push(`${id}: "${key}" reads like a file; declare it in paths (read, read-tree, write, write-tree or none)`);
    if (type === "string" && looksLikeAddress(key) && !covers(destinations, key) && !covers(paths, key)) problems.push(`${id}: "${key}" reads like an address; declare it in destinations (fetch or none)`);
    if (type === "open" && !covers(destinations, key)) problems.push(`${id}: "${key || "input"}" is left open by its schema; say in destinations which address in it is opened ("fetch"), or "none"`);
    if (type === "open" && open && !covers(paths, key) && !covers(destinations, key)) problems.push(`${id}: "${key || "input"}" is left open by its schema; name its files in paths, or declare it "none"`);
  }
  const known = new Set(inputs.map((input) => input.key));
  const reaches = (name) => known.has(name) || known.has(`${name}.*`) || known.has(`${name}[].*`) || known.has(`${name}[]`) || inputs.some((input) => input.type === "open" && (input.key === "" || (input.key.endsWith(".*") && name.startsWith(input.key.slice(0, -1))) || name === input.key || name.startsWith(`${input.key}.`) || name.startsWith(`${input.key}[]`) || (input.key.endsWith("[]") && name.startsWith(input.key.slice(0, -2)))));
  for (const [kind, declared] of [["paths", paths], ["destinations", destinations]]) for (const name of Object.keys(declared)) if (!reaches(name)) problems.push(`${id}: ${kind} names "${name}", which is not one of its inputs`);
  return problems;
}
