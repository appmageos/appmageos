// Did a file the command names change while its card was open? A command outside the sandbox or as administrator is
// answered once; the person can take minutes to read it, and a script can be swapped meanwhile (security review
// 2026-12-17). This is a safeguard, not a permission: what it cannot see is run as approved (spec §20.1).
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { commandsOf, folderOf } from "./CommandFolder.js";
import { expandHome } from "./PermissionProfiles.js";

const MOST_ENTRIES = 5000; // of the names in the line and the folders among them; the rest is not looked at
const SYSTEM_FOLDERS = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];

/** Every text in a word that can name a file: the word, its parts, and what can be attached to its flags (-I./x, -cI./x). */
const textsIn = (word) => [word, ...word.split(/[\s'"`;|&<>()=:,@]+/u)]
  .flatMap((text) => [text, ...(/^-[^-]/u.test(text) ? Array.from({ length: Math.min(text.length - 2, 12) }, (_, i) => text.slice(i + 2)) : [])]).filter(Boolean);

/** What is at a place: a change of its content, owner or permissions shows in ctime, which a program cannot set back. */
async function stateOf(place) {
  const info = await stat(place, { bigint: true }).catch(() => null); // never opened: a pipe or a device could hang
  if (!info || (!info.isFile() && !info.isDirectory())) return null;
  return { folder: info.isDirectory(), is: [place, await realpath(place).catch(() => ""), ...(info.isFile() ? [info.dev, info.ino, info.size, info.ctimeNs].map(String) : [])] };
}

/** The state of every file and program the call names, as one text to compare. */
export async function filesOnCard(toolName, args, homeDir) {
  const base = expandHome(folderOf(toolName, args) || homeDir, homeDir);
  const programs = [...new Set([...String(process.env.PATH || "").split(":").filter((dir) => dir.startsWith("/")), path.join(homeDir, ".local/bin"), path.join(homeDir, "bin"), ...SYSTEM_FOLDERS])];
  const texts = [...new Set(commandsOf(toolName, args).flatMap((part) => [...part.argv, ...(part.files || [])].map(String).flatMap(textsIn)))];
  const places = [...new Set(texts.flatMap((text) => [path.resolve(base, expandHome(text, homeDir)), ...(text.includes("/") ? [] : programs.map((dir) => path.join(dir, text)))]))];
  const state = [];
  for (let i = 0; i < places.length && i < MOST_ENTRIES; i += 1) { // what the line names first, then what is in its folders
    const found = await stateOf(places[i]);
    if (found) state.push(found.is);
    if (found?.folder) for (const name of (await readdir(places[i]).catch(() => [])).sort()) places.push(path.join(places[i], name));
  }
  return JSON.stringify(state);
}
