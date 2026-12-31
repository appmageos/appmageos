// The person's start-at-login entries (~/.config/autostart/*.desktop) written by the desktop.
// An entry holds one plain Exec line: a program and its arguments, never an environment. The program gets
// its environment from the person's systemd user manager, like every other program started at login.
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { writeAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";

const LARGEST_ENTRY = 256 * 1024;

/** One argument of an Exec line, quoted by the Desktop Entry rules. */
export function execArgument(value) {
  const text = String(value);
  if (/\p{Cc}/u.test(text)) throw Object.assign(new Error("A startup command can't contain line breaks."), { code: "INVALID_COMMAND_INPUT" });
  const coded = text.replaceAll("%", "%%");
  if (/^[A-Za-z0-9_@%+,./:-]+$/u.test(coded)) return coded;
  // Quoted, then escaped once more because the value of a key is itself a string.
  return `"${coded.replace(/["`$\\]/gu, "\\$&").replaceAll("\\", "\\\\")}"`;
}

/** The Exec line that opens an app of the registry in its own window. */
export const appExecLine = (appId, url) =>
  ["/usr/bin/shell", "--app-mode", "--client-decorated", "--app-id", appId, "--app-url", url].map(execArgument).join(" ");

/** A key's value on one line: a name or comment can never add a key of its own. */
const oneLine = (value) => String(value ?? "").replace(/\p{Cc}+/gu, " ").trim();

/** The file for an entry called NAME in DIR: the one it already has, else one no other entry uses. */
export async function startupFileName(dir, name) {
  const plain = `${oneLine(name).toLowerCase().replace(/[^a-z0-9]+/gu, "-")}.desktop`;
  const own = `app-${createHash("sha256").update(oneLine(name)).digest("hex").slice(0, 32)}.desktop`;
  const nameIn = async (file) => {
    const text = await readFile(path.join(dir, file), "utf8").catch((error) => { if (error.code === "ENOENT") return null; throw error; });
    return text === null ? null : /^Name=(.*)$/mu.exec(text)?.[1].trim() ?? "";
  };
  if (!/^[a-z0-9]/u.test(plain) || plain.length > 200 || await nameIn(own) !== null) return own;
  const taken = await nameIn(plain);
  return taken === null || taken === oneLine(name) ? plain : own;
}

/** The text of one entry. EXEC is a whole Exec line. */
export function startupEntry({ name, exec, comment, icon }) {
  if (/\p{Cc}/u.test(exec)) throw Object.assign(new Error("A startup command can't contain line breaks."), { code: "INVALID_COMMAND_INPUT" });
  return [
    "[Desktop Entry]", "Type=Application", `Name=${oneLine(name)}`, `Exec=${exec}`,
    ...(comment === undefined ? [] : [`Comment=${oneLine(comment)}`]),
    ...(icon === undefined ? [] : [`Icon=${oneLine(icon)}`]),
    "X-GNOME-Autostart-enabled=true", "",
  ].join("\n");
}

// What the desktop wrote up to 0.3.0: NAME="value" assignments, then our own window command.
const OLD_EXEC = /^Exec=(?:[A-Za-z_][A-Za-z0-9_]*="(?:[^"\\]|\\.)*" )+\/usr\/bin\/shell --app-mode --client-decorated --app-id '([^']+)' --app-url '([^']*)'[ \t]*$/u;

/** CONTENT with the old Exec line of APPID made plain, or null when it is not one of ours. */
export function plainStartupEntry(content, appId) {
  let changed = false;
  const lines = content.split("\n").map((line) => {
    const old = OLD_EXEC.exec(line);
    if (!old || old[1] !== appId) return line;
    changed = true;
    return `Exec=${appExecLine(old[1], old[2])}`;
  });
  return changed ? lines.join("\n") : null;
}

/**
 * Rewrite the entries the desktop wrote the old way. Only the Exec line changes, so an entry the person
 * turned off stays off; a file somebody else wrote is left as it is. Returns {rewritten, failed}: the
 * names of the files, never what is in them.
 */
export async function repairStartupEntries(directory) {
  const result = { rewritten: [], failed: [] };
  const names = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const file of names.filter((name) => name.endsWith(".desktop"))) {
    const target = path.join(directory, file);
    try {
      const info = await lstat(target);
      if (!info.isFile() || info.size > LARGEST_ENTRY) continue;
      const plain = plainStartupEntry(await readFile(target, "utf8"), file.slice(0, -".desktop".length));
      if (plain === null) continue;
      await writeAtomic(target, plain, { mode: info.mode & 0o777, preserveMode: false });
      result.rewritten.push(file);
    } catch (error) {
      result.failed.push({ file, code: error.code || error.name });
    }
  }
  return result;
}
