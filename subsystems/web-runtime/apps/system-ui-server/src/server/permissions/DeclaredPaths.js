// The files and addresses a call names, read from what its method declares.
//
// An RPC method (rpcMethod metadata) and an app command (command metadata) name their inputs:
//   paths: { filePath: "read", "attachments[].path": "read", title: "none" }
//   destinations: { url: "fetch" }
// A key is the way to one input: "a.b" inside an object, "a[]" for every item of a list, "*" for every
// key of a map. The catalogue generator refuses an input that looks like a path or an address and is not
// declared, so both permission gates (installed apps: PermissionGate.js; the Assistant:
// ai/permissions/PathGate.js) read the declaration instead of guessing from names.

import path from "node:path";

// "read-tree" and "write-tree" act on everything inside a folder too (copy, zip, delete). "write-into" makes
// entries in a folder whose names are only known while it runs (an archive's).
export const PATH_MODES = Object.freeze(["read", "read-tree", "write", "write-tree", "write-into", "none"]);
// What a call does to a file can depend on its other inputs. One addition after the mode says so:
//   "read-tree, write-tree if isMove"                      the other mode when that input is given and not false
//   "write, named sourcePaths[]"                           in this folder, entries with the names of that input are made
//   "write-tree, renamed newName"                          the entry gets this name in the folder it is in
//   "read, write-into its folder unless targetDirectory"   the folder it is in is used when that input is not given
//   "write, from trash"                                    an entry of the Trash goes back to where its note says
//   "write, own names"                                     the system names the new entries itself, never the call
const KEY = "[\\w.*[\\]-]+", MODE = "(?:read|write)(?:-tree|-into)?";
const DECLARED = new RegExp(`^(${MODE}|none)(?:, (?:(${MODE}) if (${KEY})|named (${KEY})|renamed (${KEY})|(${MODE}) its folder unless (${KEY})|(from trash)|(own names)))?$`, "u");

/** A declared path mode taken apart, or null when it is none. `inputs` are the other inputs it names. */
export function pathMode(text) {
  const found = typeof text === "string" ? DECLARED.exec(text) : null;
  if (!found) return null;
  const [, mode, otherMode, when, named, renamed, folderMode, unless, trash, own] = found;
  if ([mode, otherMode, folderMode].some((each) => each && !PATH_MODES.includes(each))) return null;
  return { mode, ...(when ? { otherMode, when } : {}), ...(named ? { named } : {}), ...(renamed ? { renamed } : {}), ...(unless ? { folderMode, unless } : {}), ...(trash ? { fromTrash: true } : {}), ...(own ? { ownNames: true } : {}),
    inputs: [when, named, renamed, unless].filter(Boolean) };
}
export const DESTINATION_MODES = Object.freeze(["fetch", "none"]);

/** The text of a file:// address as a path; null for any other address; the text itself for a path. */
export function pathOf(text) {
  const value = String(text);
  if (/^file:\/\//iu.test(value)) {
    const rest = value.slice(7).replace(/^localhost(?=\/)/iu, "");
    try { return decodeURIComponent(rest); } catch { return rest; }
  }
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(value) || /^(?:data|blob|mailto|tel):/iu.test(value) ? null : value;
}

const steps = (key) => key.split(".").flatMap((part) => {
  const lists = part.match(/(?:\[\])+$/u)?.[0].length / 2 || 0;
  const name = lists ? part.slice(0, -2 * lists) : part;
  return [...(name ? [name] : []), ...Array(lists).fill("[]")];
});

function reach(value, way) {
  if (value === undefined || value === null) return [];
  if (!way.length) return [value];
  const [step, ...rest] = way;
  if (step === "[]") return Array.isArray(value) ? value.flatMap((item) => reach(item, rest)) : reach(value, rest);
  if (typeof value !== "object" || Array.isArray(value)) return [];
  if (step === "*") return Object.values(value).flatMap((item) => reach(item, rest));
  return Object.hasOwn(value, step) ? reach(value[step], rest) : [];
}

/** Every text the declaration reaches in `params`: [{ key, mode, value }]. A list of texts is read through. */
export function declaredValues(params, declared) {
  const out = [];
  for (const [key, mode] of Object.entries(declared || {})) {
    for (const found of reach(params, steps(key))) {
      for (const value of Array.isArray(found) ? found : [found]) if (typeof value === "string" && value) out.push({ key, mode, value });
    }
  }
  return out;
}

/**
 * What a declaration says about the input at `key` ("a.b", "list[].c"): its own mode, else that of the nearest
 * input it lies in; undefined when nothing is said. A list may be declared with or without its "[]".
 */
export function declaredMode(declared, key) {
  const way = steps(key).filter((step) => step !== "[]");
  let best;
  for (const [name, mode] of Object.entries(declared || {})) {
    const parts = steps(name).filter((step) => step !== "[]");
    const weight = 2 * parts.length - (parts.includes("*") ? 1 : 0); // a name says more than "*"
    if (parts.length <= way.length && parts.every((step, i) => step === "*" || step === way[i]) && weight >= (best?.weight ?? 0)) best = { weight, mode };
  }
  return best?.mode;
}

const given = (params, key) => reach(params, steps(key)).flat().filter((value) => value !== undefined && value !== null && value !== false);
const parentOf = (file) => path.posix.dirname(path.posix.normalize(file));
const nameOf = (file) => path.posix.basename(path.posix.normalize(file));
const inFolder = (folder, name) => `${folder.replace(/\/+$/u, "")}/${name}`;

/**
 * The files a call names by its declaration: [{ key, mode: "read"|"write", tree, path }], as written. With what follows
 * from its other inputs: a source that is moved away, the names that entries get in a folder. `into`: names not known
 * yet are made in this folder; `fromTrash`: this entry goes back to where its note says.
 */
export function declaredPaths(params, declared) {
  const out = [];
  const add = (key, mode, file, more = {}) => {
    if (file !== null && mode !== "none") out.push({ key, mode: mode.split("-")[0], tree: mode.endsWith("-tree"), path: file, ...(mode === "write-into" ? { into: true } : {}), ...more });
  };
  for (const { key, mode: text, value } of declaredValues(params, declared)) {
    const said = pathMode(text), file = pathOf(value);
    if (!said) { add(key, "write-tree", file); continue; } // not understood: held to the strictest
    add(key, said.when && given(params, said.when).length ? said.otherMode : said.mode, file, said.fromTrash ? { fromTrash: true } : {});
    if (file === null) continue;
    if (said.named) for (const name of given(params, said.named)) if (typeof name === "string") add(key, "write-tree", inFolder(file, nameOf(pathOf(name) ?? name)));
    if (said.renamed) for (const name of given(params, said.renamed)) if (typeof name === "string") add(key, "write-tree", inFolder(parentOf(file), name));
    if (said.unless && !given(params, said.unless).length) add(key, said.folderMode, parentOf(file));
  }
  return out;
}

/** A copy of `params` with every declared file replaced by `change(path)`; everything else is as it was. */
export async function mapDeclaredPaths(params, declared, change) {
  const out = structuredClone(params ?? {});
  const visit = async (holder, key, way) => {
    const value = holder[key];
    if (value === undefined || value === null) return;
    if (way.length) {
      const [step, ...rest] = way;
      if (step === "[]" && !Array.isArray(value)) return visit(holder, key, rest);
      if (step === "[]") { for (const index of value.keys()) await visit(value, index, rest); return; }
      if (typeof value !== "object" || Array.isArray(value)) return;
      if (step === "*") { for (const name of Object.keys(value)) await visit(value, name, rest); return; }
      if (Object.hasOwn(value, step)) await visit(value, step, rest);
      return;
    }
    if (Array.isArray(value)) { for (const index of value.keys()) await visit(value, index, []); return; }
    if (typeof value === "string" && value && pathOf(value) !== null) holder[key] = await change(pathOf(value));
  };
  for (const [key, mode] of Object.entries(declared || {})) if (mode !== "none") await visit({ root: out }, "root", steps(key));
  return out;
}

/** Every text at any depth that reads like a file (/x, ~/x, ./x, file:///x): [{ key, path }]. */
export function pathShaped(value, key = "", out = []) {
  if (typeof value === "string") {
    const text = pathOf(value);
    if (text !== null && text.length <= 4096 && /^(?:\/|~(?:\/|$)|\.{1,2}(?:\/|$))/u.test(text) && !/\n/u.test(text)) out.push({ key, path: text });
  } else if (Array.isArray(value)) for (const item of value) pathShaped(item, `${key}[]`, out);
  else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) pathShaped(item, key ? `${key}.${name}` : name, out);
  return out;
}

/** Problems of a declaration itself, for the generator and the runtime alike. */
export function declarationProblems(name, declared, modes) {
  if (declared === undefined) return [];
  if (!declared || typeof declared !== "object" || Array.isArray(declared)) return [`${name} must be an object of input: mode`];
  return Object.entries(declared).filter(([, mode]) => !(modes === PATH_MODES ? pathMode(mode) : modes.includes(mode))).map(([key, mode]) => `${name}.${key} is "${mode}"; use ${modes.join(", ")}`);
}
