// The person's own environment variables: ~/.config/environment.d/90-appmage.conf, read by systemd at sign-in.
// PATH holds only the person's own folders; the computer's follow them, or no program would be found after the next sign-in.
import { readFile } from "node:fs/promises";
import { writeAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const COMPUTERS_PATH = "$PATH";
const isComputersPath = (part) => part === "$PATH" || part === "${PATH}";
const refused = (code, message, details) => Object.assign(new Error(message), { code, details });
const ownFolders = (value) => String(value || "").split(":").filter((part) => part && !isComputersPath(part));

/** Throws when the file is there and can't be read: "no variables" would then be saved over it. */
export async function readEnvironmentOverrides(file) {
  const raw = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
  const values = {};
  for (const line of raw.split("\n")) {
    const found = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u);
    if (found) values[found[1]] = found[2];
  }
  const folders = ownFolders(values.PATH);
  delete values.PATH;
  return folders.length ? { ...values, PATH: folders.join(":") } : values;
}

/** Writes all of them and answers what the file now holds. Nothing is left out in silence. */
export async function writeEnvironmentOverrides(file, values) {
  const names = Object.keys(values);
  const wrong = names.filter((name) => !NAME.test(name));
  if (wrong.length) throw refused("INVALID_VARIABLE_NAME", "A variable name has letters, digits and _ only, and doesn't start with a digit", { names: wrong });
  if (names.some((name) => /[\r\n\0]/u.test(values[name]))) throw refused("INVALID_VARIABLE_VALUE", "A value is one line of text");
  const folders = ownFolders(values.PATH).map((folder) => folder.replace(/^~(?=\/|$)/u, "$HOME")); // systemd knows no "~"
  const relative = folders.filter((folder) => !/^(?:\/|\$HOME(?:\/|$)|\$\{HOME\}(?:\/|$))/u.test(folder));
  if (relative.length) throw refused("INVALID_PATH_FOLDER", "A folder of PATH starts with /", { names: relative });
  const lines = names.filter((name) => name !== "PATH").map((name) => `${name}=${values[name]}`);
  if (folders.length) lines.push(`PATH=${[...folders, COMPUTERS_PATH].join(":")}`);
  await writeAtomic(file, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
  return readEnvironmentOverrides(file);
}
