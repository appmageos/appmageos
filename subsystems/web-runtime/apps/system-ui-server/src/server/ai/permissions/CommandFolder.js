// Two ways the same words of a command are not the same action (security review 2026-12-17).
//
// A path with a ".." part: bash and the kernel follow a link before going up, so ~/Assistant/l/../.ssh/id_rsa can
// be another file than its text reads. Nothing but the person's answer (or the reviewer's) covers such a call.
//
// The folder a command runs in: ./install.sh, `rm notes` or `make` is another action in another folder. The shell
// keeps its folder between calls and an earlier command may have changed it, so only the folder given with the call
// (`cwd`) is known; without one, no approval given up front or saved covers a command other than os-cfg.
import path from "node:path";
import { privilegedText } from "../privileged/PrivilegedCommand.js";
import { isOsCfg, osCfgFiles, osCfgFilesLater } from "../commands/cli/osCfgCommand.js";
import { parseCommandLine } from "./ShellLine.js";

// As a path part anywhere in a word: ../x, a/.., --file=../x, -C.., host:../x. Not a revision range (a..b, main..).
const CLIMBS = /\.\.\/|(?:^|[^\w.])\.\.(?![\w.])|^-.*\.\.$/u;
export const climbs = (word) => CLIMBS.test(String(word ?? ""));

const COMMAND_TOOLS = ["run_shell_command", "run_privileged"];
export const commandsOf = (toolName, args) => (toolName === "run_privileged" && !args?.script
  ? [{ argv: (Array.isArray(args?.argv) ? args.argv : []).map(String) }]
  : parseCommandLine(toolName === "run_privileged" ? privilegedText(args) : args?.command).commands);

/** Every text in an RPC call's parameters that could be a path with a ".." part. */
const climbsInside = (value) => (typeof value === "string" ? value.length <= 4096 && !value.includes("\n") && /(?:^|\/)\.\.(?:\/|$)/u.test(value)
  : Boolean(value && typeof value === "object") && Object.values(value).some(climbsInside));

/** Whether a call names a path with a ".." part, its folder included. */
export function namesClimbingPath(toolName, args = {}) {
  if (climbs(args?.cwd)) return true;
  if (COMMAND_TOOLS.includes(toolName)) return commandsOf(toolName, args).some((part) => [...part.argv, ...(part.files || [])].some(climbs));
  // `paths.climbs`: the os tool's own call, where the Assistant's path had one before it was made absolute.
  return args?.paths?.climbs === true || climbsInside(args?.params) || [args?.path, args?.target].some((p) => typeof p === "string" && climbsInside(p));
}

const ANCHORED = /^(?:\/|~(?:\/|$)|-|[a-z][\w+.-]*:\/\/)/iu; // /x, ~/x, a flag, a URL
/** A program named by a relative path: tools/x, ./x. */
export const relativeProgram = (argv) => Boolean(argv[0]?.includes("/")) && !ANCHORED.test(argv[0]);

/** Whether what the command does depends on the folder it runs in: always, but for os-cfg, whose spec says which
 * inputs are files. Programs read files there without naming them (make, pytest). */
export const dependsOnFolder = (commands) => commands.some((part) => !isOsCfg(part.argv[0]) || Boolean(part.files) || relativeOsCfgFile(part));

/** Whether an os-cfg line reads or writes a file named relative to the folder it runs in, or may: the shell still changes it. */
export function relativeOsCfgFile(part) {
  if (osCfgFilesLater(part)) return true;
  const at = (cwd) => JSON.stringify(osCfgFiles(part, { home: "/h", cwds: [cwd] }));
  return at("/a") !== at("/b");
}

/** The folder a call says it runs in, or null when it does not say. Root work starts in / unless told otherwise. */
export function folderOf(toolName, args = {}) {
  const given = typeof args?.cwd === "string" ? args.cwd.trim() : "";
  if (!given) return toolName === "run_privileged" ? "/" : null;
  return ANCHORED.test(given) && !given.startsWith("-") ? path.normalize(given).replace(/(?<=.)\/+$/u, "") : null;
}

/** { needed, folder }: the folder a saved or up-front approval of this command is bound to. */
export function commandFolder(toolName, args = {}) {
  const needed = dependsOnFolder(commandsOf(toolName, args));
  return { needed, folder: needed ? folderOf(toolName, args) : null };
}

// They move the shell: what follows on the line runs somewhere else.
const MOVES = new Set(["cd", "pushd", "popd"]);
export const movesFolder = (commands) => commands.some((part) => MOVES.has(part.argv[0]));

export const MOST_NAMES = 1000;
/** The texts in a word that can name a file: the word, what follows a flag (-fx) or =, after @, and the parts of a:b. */
function nameTexts(word) {
  const texts = word.startsWith("-") ? [] : [word];
  const attached = /^-[A-Za-z0-9](.+)$/su.exec(word)?.[1];
  if (attached) texts.push(attached.replace(/^=/u, ""));
  const equals = word.indexOf("=");
  if (equals >= 0) texts.push(word.slice(equals + 1));
  for (const text of [...texts]) {
    if (text.startsWith("@")) texts.push(text.slice(1));
    if (text.startsWith("file://")) texts.push(text.slice(7).replace(/^[^/]*/u, ""));
    else if (text.includes(":")) texts.push(...text.split(":"));
  }
  return texts.filter(Boolean);
}

const ROOTED = /^(?:\/|~(?:\/|$))/u;
const expand = (name, homeDir) => (name === "~" ? homeDir : name.startsWith("~/") ? path.join(homeDir, name.slice(2)) : name);
const within = (file, folder) => file === folder || file.startsWith(folder === "/" ? "/" : `${folder}/`);
/** Whether no word of the command names a place outside this folder: not make -C /tmp/other. */
export function staysIn(folder, toolName, args, { homeDir, files = null }) {
  const names = commandsOf(toolName, args).flatMap((part) => part.argv.slice(1)).flatMap((word) => [...nameTexts(word), ...(/^-[^-]*\//u.test(word) ? [word.slice(word.indexOf("/"))] : [])]); // -kC/tmp/x
  const real = files?.at(folder)[0] || folder;
  return names.map((name) => path.resolve(folder, expand(name, homeDir)))
    .every((file) => within(file, folder) && (files?.at(file) || []).every((place) => within(place, real) || within(place, folder)));
}

/**
 * The absolute paths a command may name, its folder first: { files, tooMany }. A relative name counts from the
 * folder given with the call, from the home folder, and from a folder the line names itself (tar -C ~/x -c y).
 * `tooMany`: there are more than are looked at.
 */
export function commandFiles(toolName, args, homeDir) {
  const given = folderOf(toolName, args);
  const own = given ? path.resolve(expand(given, homeDir)) : typeof args?.cwd === "string" && args.cwd ? path.resolve(homeDir, args.cwd) : null;
  const files = new Set(own && own !== "/" ? [own, path.join(own, "…")] : []);
  const texts = new Set();
  for (const part of commandsOf(toolName, args)) {
    const words = part.argv.slice(1);
    // os-cfg declares its files (osCfgFiles); a word of it that reads like a path is held to the rules as well.
    for (const text of isOsCfg(part.argv[0]) ? words.map((word) => word.replace(/^-[^=]*=/u, "")).filter((word) => /^[~/.]/u.test(word)) : words.flatMap(nameTexts)) texts.add(text);
    for (const file of part.files || []) texts.add(file);
  }
  const anchored = [...texts].filter((text) => ROOTED.test(text)).map((text) => path.resolve(expand(text, homeDir)));
  const bases = [...new Set([own, homeDir, ...anchored.slice(0, 5)].filter(Boolean))];
  for (const file of anchored) files.add(file);
  for (const text of texts) {
    if (files.size > MOST_NAMES) return { files: [...files].slice(0, MOST_NAMES), tooMany: true };
    if (!ROOTED.test(text)) for (const base of bases) files.add(path.resolve(base, text));
  }
  return { files: [...files].slice(0, MOST_NAMES), tooMany: files.size > MOST_NAMES };
}
