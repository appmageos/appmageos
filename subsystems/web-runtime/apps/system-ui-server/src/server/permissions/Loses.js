// When a call loses something the person had: a file with content is replaced, unsaved changes are thrown away.
//
// The class of an operation is one for all its inputs, but with some inputs the same operation loses what was there.
// Its definition says with which (rpcMethod and command metadata):
//   loses: { onConflict: "replace" }                    these inputs have these values
//   loses: { asCopy: false }                            false: also when the input is left out
//   loses: { replaces: "filePath", createOnly: false }  and the file named by this input is there and not empty
// Such a call is at least "destructive", so the person is asked in every profile. The catalogue generator refuses an
// input that looks like one of these and is not declared (scripts/lib/agent-catalogue.mjs).
//
// The file is looked at when the question is decided and again right before the call runs (AgentToolLoop._changedSinceAsked):
// one that appeared or changed in between is asked about, not replaced.
import { lstat } from "node:fs/promises";
import path from "node:path";
import { pathOf } from "./DeclaredPaths.js";

/** A file somebody would miss: there, and not empty. What can't be looked at counts as one. */
async function holdsSomething(file, homeDir) {
  try {
    const found = await lstat(path.resolve(homeDir, file.replace(/^~(?=$|\/)/u, homeDir)));
    return !found.isFile() || found.size > 0;
  } catch (error) { return !["ENOENT", "ENOTDIR"].includes(error?.code); }
}

/**
 * Whether this call loses something, by what its operation declares.
 * @param {{ replaces?: string, [input: string]: string|boolean }|null} declared
 */
export async function losesSomething(declared, params, homeDir) {
  if (!declared || typeof declared !== "object") return false;
  const { replaces, ...values } = declared;
  const given = params && typeof params === "object" ? params : {};
  for (const [name, value] of Object.entries(values)) if ((given[name] ?? false) !== value) return false;
  if (replaces === undefined) return true;
  const file = typeof given[replaces] === "string" ? pathOf(given[replaces]) : null;
  return file ? holdsSomething(file, homeDir) : false;
}

/** The file a call replaces when it is there, by what its operation declares (`replaces`), or null. */
export function replacedFile(declared, params, homeDir) {
  if (!declared || typeof declared !== "object" || declared.replaces === undefined) return null;
  const { replaces, ...values } = declared, given = params && typeof params === "object" ? params : {};
  if (Object.entries(values).some(([name, value]) => (given[name] ?? false) !== value)) return null;
  const file = typeof given[replaces] === "string" ? pathOf(given[replaces]) : null;
  return file ? path.resolve(homeDir, file.replace(/^~(?=$|\/)/u, homeDir)) : null;
}

/**
 * Whether this call may lose something when it runs later, for an approval given now (a workflow's step). An input that is
 * only known then (`unknown(value)`) counts as the one that loses, and so does a file, which may be there by then.
 */
export function mayLose(declared, params, unknown = () => false) {
  if (!declared || typeof declared !== "object") return false;
  const { replaces, ...values } = declared;
  const given = params && typeof params === "object" ? params : {};
  if (!Object.entries(values).every(([name, value]) => (given[name] ?? false) === value || unknown(given[name]))) return false;
  return replaces === undefined || Boolean(given[replaces]);
}
