#!/usr/bin/env node
// Every program that a shipped desktop entry starts is in the image and may be run. Without it GLib drops the entry:
// xdg-open, the portals and native programs then can't open a link, a folder or an app.
// Checked: each Exec and TryExec line of the entries in mkosi.extra and the image profiles. A program is in the image
// when it is an executable file of mkosi.extra, or scripts/build-os.sh puts it there. Each default app (mimeapps.list) has
// an entry that claims the type.
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execWords } from "../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/desktop-exec.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FOLDERS = ["usr/bin", "usr/local/bin"];

/** What build-os.sh puts into the image's program folders: ["/usr/bin/shell", ...]. */
export const builtPrograms = (script) => new Set([...script.matchAll(/"\$BUILD_TREE(\/usr\/(?:local\/)?bin\/[\w.-]+)"/gu)].map((match) => match[1]));

/** [[line, text]] of one entry. `mode(program)` is a file's mode, or null when it isn't there. */
export async function entryProblems(entry, { built, mode }) {
  const problems = [];
  for (const [index, line] of entry.split("\n").entries()) {
    const command = /^(?:Try)?Exec\s*=\s*(.*)$/u.exec(line)?.[1];
    if (command === undefined) continue;
    let words;
    try { words = execWords(command); } catch { problems.push([index + 1, "this line can't be read"]); continue; }
    while (words[0] === "env" || /^[A-Za-z_]\w*=/u.test(words[0] || "")) words.shift();
    const program = words[0] || "";
    const places = program.startsWith("/") ? [program] : FOLDERS.map((folder) => `/${folder}/${program}`);
    if (places.some((place) => built.has(place))) continue;
    const modes = (await Promise.all(places.map(mode))).filter((value) => value !== null);
    if (!modes.length) problems.push([index + 1, `${program} isn't in the image`]);
    else if (!modes.some((value) => value & 0o111)) problems.push([index + 1, `${program} isn't executable`]);
  }
  return problems;
}

/** The same for mimeapps.list. `entry(name)` is an entry's text, or null. */
export async function defaultProblems(list, entry) {
  const problems = [];
  for (const [index, line] of list.split("\n").entries()) {
    const [, type, names] = /^([^#=[]+)=(.*)$/u.exec(line) || [];
    for (const name of (names || "").split(";").filter(Boolean)) {
      const claimed = /^MimeType\s*=\s*(.*)$/mu.exec(await entry(name) || "")?.[1].split(";");
      if (!claimed?.includes(type)) problems.push([index + 1, `${name} isn't there or doesn't claim ${type}`]);
    }
  }
  return problems;
}

export async function checkDesktopEntries(root) {
  const built = builtPrograms(await readFile(path.join(root, "scripts/build-os.sh"), "utf8"));
  const profiles = (await readdir(path.join(root, "mkosi.profiles")).catch(() => [])).map((name) => `mkosi.profiles/${name}/mkosi.extra`);
  const trees = ["mkosi.extra", ...profiles], findings = [];
  let entries = 0;
  for (const tree of trees) {
    const mode = async (program) => {
      for (const from of new Set([tree, "mkosi.extra"])) {
        const info = await stat(path.join(root, from, program)).catch(() => null);
        if (info?.isFile()) return info.mode;
      }
      return null;
    };
    const folder = path.join(tree, "usr/share/applications");
    for (const name of (await readdir(path.join(root, folder)).catch(() => [])).filter((file) => file.endsWith(".desktop")).sort()) {
      entries += 1;
      for (const [line, text] of await entryProblems(await readFile(path.join(root, folder, name), "utf8"), { built, mode })) findings.push(`${folder}/${name}:${line}: ${text}`);
    }
    const text = (name) => readFile(path.join(root, folder, name), "utf8").catch(() => null);
    for (const [line, why] of await defaultProblems(await text("mimeapps.list") || "", text)) findings.push(`${folder}/mimeapps.list:${line}: ${why}`);
  }
  return { entries, findings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { entries, findings } = await checkDesktopEntries(ROOT);
  if (findings.length || !entries) {
    process.stderr.write(`check-desktop-entries: ${findings.length} problem(s) in ${entries} entries:\n${findings.map((text) => `  ${text}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-desktop-entries: OK (${entries} entries)\n`);
}
