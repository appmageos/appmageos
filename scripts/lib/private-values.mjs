// Private values (TASK-793): phone numbers and other personal values never go into the repo. They
// live outside it, in the git-ignored .runtime/private-values.json (mode 600, a flat JSON object of key -> string), and
// the repo refers to them only by key (`testLine`, `sipCallerId`, ...). scripts/check-private-names.mjs fails on any of
// these values in the tracked tree or a commit message. Never print a value: errors name the key and the file only.
import { readFile } from "node:fs/promises";
import path from "node:path";

/** Where the private values live: APPMAGE_PRIVATE_VALUES, else <root>/.runtime/private-values.json. */
export const privateValuesPath = (root, env = process.env) => env.APPMAGE_PRIVATE_VALUES ?? path.join(root, ".runtime", "private-values.json");

/** All private values ({} when the file does not exist on this machine); a file that is not a JSON object throws. */
export async function loadPrivateValues(root, env = process.env) {
  const file = privateValuesPath(root, env);
  let text;
  try { text = await readFile(file, "utf8"); } catch (e) { if (e.code === "ENOENT") return {}; throw e; }
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON (a flat object of key -> value)`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file} must be a JSON object of key -> value`);
  return value;
}

/** One private value by key; throws a message naming the key and the file (never a value) when it is missing. */
export async function privateValue(root, key, env = process.env) {
  const file = privateValuesPath(root, env);
  const v = (await loadPrivateValues(root, env))[key];
  if (typeof v !== "string" || !v.trim()) {
    throw new Error(`private value "${key}" is missing: add it to ${file} (git-ignored, mode 600, a JSON object of key -> value; the repo holds only the key)`);
  }
  return v.trim();
}
