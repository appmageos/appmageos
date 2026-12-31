// One check for every file a call of the Assistant names, whatever tool, RPC, os-cfg line or app
// command it is named in, and in every run mode. It reads what the call declares (DeclaredPaths.js, the
// catalogue, the os-cfg specs), finds where each file really is (NamedFiles.js) and holds the name and the
// real place to the same three questions:
//
//   protected?      a registered secret or Assistant-control file (ProtectedPlaces.js). A read asks the
//                   person (refused in Locked); a change of an Assistant-control file is refused.
//   in scope?       the home folder, the conversation's folders, and for a read the parts of the image
//                   that are the same on every computer. Outside it a call is never simply allowed.
//   a link?         a name whose real place gets a stricter answer is refused with the real place named,
//                   so what the person is asked about is what is opened.
//
// PermissionEngine.js turns the answer into a decision; the tool loop, the sandbox's os-cfg broker and the
// CLI runtimes' permission service all ask here.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { declaredPaths, pathShaped } from "../../permissions/DeclaredPaths.js";
import { STANDARD_USER_DIRS, resolveUserDirectories, userDirsFile } from "../../helpers/user-dirs.js";
import { osCfgCommand, osCfgFiles, osCfgFilesLater, rpcCallOf } from "../commands/cli/osCfgCommand.js";
import { wayBack } from "../../helpers/trash-notes.js";
import { lookUpFiles } from "./NamedFiles.js";
import { linkedPlaces, protectedAt } from "./ProtectedPlaces.js";
import { expandHome, filesNamed } from "./PermissionProfiles.js";
import { RPC_TOOLS, realOperations } from "./RealOperation.js";
import { parseCommandLine } from "./ShellLine.js";

/**
 * The inputs of the Assistant's own tools that name a file. A search leaves protected places out itself.
 * tests/tool-inputs-declared.test.js fails on a path-like tool input that is in no table.
 */
export const TOOL_PATHS = Object.freeze({
  read_file: { path: "read" }, list_directory: { path: "read" }, search_files: { path: "read" },
  write_file: { path: "write" }, edit_file: { path: "write" }, delete_file: { path: "write" },
  grant_file_scope: { path: "none" }, // asks by its own category; what is opened later is checked then
  show: { path: "read" },
  manage_triggers: { path: "read" },
  run_shell_command: { cwd: "none" }, // the sandbox mounts what a command may reach
  run_privileged: { cwd: "none" }, // always the person's or the reviewer's decision, with the whole command shown
  request_sandbox_access: { target: "none" }, // decided by its kind (AgentToolLoop._riskClass)
  request_permissions: { target: "none" }, // each item is checked as its own call
  phone_call: { target: "none" }, // a phone number
});

/** The same files on every computer: a read of them says nothing about the person. */
export const PUBLIC_READ_ROOTS = Object.freeze(["/usr/share", "/usr/lib/os-release", "/etc/os-release"]);
/** Where a standard folder (Documents, …) may lead when the person keeps it on another disk. */
const OTHER_DISKS = Object.freeze(["/mnt", "/media", "/srv", "/run/media"]);

const within = (file, root) => file === root || file.startsWith(root.endsWith("/") ? root : `${root}/`);

/** Where an entry of the Trash is put by a restore now, or null when it is refused. */
export const goesBackTo = async (item, homeDir) => (await wayBack(path.join(path.dirname(path.dirname(item)), "info"), path.basename(item), homeDir)).place;

/** Everything one call names: [{ path (absolute), mode: "read"|"write"|"unknown", tree, into? }], what could not be read, and where entries of the Trash go back to (`back`). */
export async function filesOfCall(toolName, args = {}, { homeDir = "/", declarationOf = async () => null } = {}) {
  const at = (file) => path.resolve(homeDir, expandHome(file, homeDir));
  const files = [], back = [];
  const add = (file, mode, tree = false, more = {}) => files.push({ path: at(file), mode, tree, ...more });
  let unreadable = false;
  const fromParams = (params, declaration, { control = false } = {}) => {
    const known = Boolean(declaration) || control; // what is typed into a control is not known to be opened
    const declared = declaration?.paths;
    for (const item of declaredPaths(params, declared)) add(item.path, item.mode, item.tree, { ...(item.into ? { into: true } : {}), ...(item.fromTrash ? { fromTrash: true } : {}) });
    // In an operation the catalogue does not know, anything that reads like a file is taken for one it reads.
    for (const item of pathShaped(params)) if (declared?.[item.key] !== "none") add(item.path, known ? "unknown" : "read");
  };
  const own = TOOL_PATHS[toolName];
  if (own) for (const item of declaredPaths(args, own)) add(item.path, item.mode, item.tree);
  if (RPC_TOOLS.has(toolName)) {
    // What an os command declares for its inputs travels with the call; the method's own declaration counts too.
    for (const mode of ["read", "write"]) for (const file of [args?.paths?.[mode]].flat().filter((name) => name && !String(name).endsWith("/…"))) add(String(file), mode);
  }
  for (const { id, params, control } of realOperations(toolName, args)) fromParams(params, id ? await declarationOf(id) : null, { control });
  if (toolName === "run_shell_command") {
    for (const part of parseCommandLine(String(args?.command ?? "")).commands) {
      const { argv } = part;
      const command = argv.length ? osCfgCommand(part) : null;
      if (path.basename(argv[0] || "") !== "os-cfg" || !command) continue;
      const cwds = [homeDir, ...(args?.cwd ? [at(String(args.cwd))] : [])];
      unreadable ||= osCfgFilesLater(part);
      const named = osCfgFiles(part, { home: homeDir, cwds });
      for (const mode of ["read", "write"]) for (const file of named[mode]) if (!file.endsWith("/…")) add(file, mode);
      const call = rpcCallOf(part);
      if (!call) continue;
      unreadable ||= call.unreadable === true;
      const inner = await filesOfCall("os_rpc_call", { method: call.method, params: call.params }, { homeDir, declarationOf });
      files.push(...inner.files);
      back.push(...inner.back);
      unreadable ||= inner.unreadable;
    }
  }
  // What goes back from the Trash is written where the restore puts it.
  for (const file of files.filter((item) => item.fromTrash)) {
    delete file.fromTrash;
    const place = await goesBackTo(file.path, homeDir);
    back.push({ item: file.path, place });
    if (place) add(place, "write", true);
  }
  const seen = new Map();
  for (const file of files) {
    const key = `${file.mode}\0${file.tree}\0${Boolean(file.into)}\0${file.path}`;
    if (!seen.has(key)) seen.set(key, file);
  }
  return { files: [...seen.values()], unreadable, back };
}

/** Where the person's standard folders really are, when they are kept on another disk. */
async function standardFoldersElsewhere(homeDir) {
  const text = await readFile(userDirsFile(homeDir), "utf8").catch(() => "");
  const dirs = resolveUserDirectories(homeDir, text);
  const named = STANDARD_USER_DIRS.map((entry) => dirs[entry.key]).filter(Boolean);
  const places = await lookUpFiles(named, homeDir);
  return named.flatMap((dir) => [dir, ...places.at(dir)]).filter((dir) => OTHER_DISKS.some((root) => dir !== root && within(dir, root)));
}

/**
 * Holds every file of one call to the gate.
 * @returns {Promise<{files: object, sensitive?: true, outside?: string, refused?: string, unreadable?: true}|null>}
 *   null when the call names no file. `files` is NamedFiles' answer, for the profile's own file rules.
 */
export async function checkCallPaths(toolName, args, { homeDir = "/", extraRoots = [], declarationOf } = {}) {
  const { files: named, unreadable, back } = await filesOfCall(toolName, args, { homeDir, declarationOf });
  const others = filesNamed(toolName, args, { homeDir }); // what the profile's rules compare
  if (!named.length && !others.length) return unreadable ? { unreadable: true, files: await lookUpFiles([], homeDir) } : null;
  const files = await lookUpFiles([...named.map((file) => file.path), ...others], homeDir);
  const result = { files, ...(unreadable ? { unreadable: true } : {}), ...(back.length ? { back } : {}) };
  if (!named.length) return result;

  const elsewhere = named.some((file) => !within(file.path, homeDir) || files.at(file.path).length) ? await standardFoldersElsewhere(homeDir) : [];
  const roots = [...extraRoots].map((root) => path.resolve(root));
  const realRoots = roots.length ? await lookUpFiles(roots, homeDir) : null;
  const scope = [homeDir, files.home, ...elsewhere, ...roots, ...roots.flatMap((root) => realRoots.at(root))];
  const linked = await linkedPlaces(homeDir);
  const judge = (file, { mode, tree, into }) => {
    const hit = protectedAt(file, homeDir, { containing: tree, linked }) || (files.home === homeDir ? null : protectedAt(file, files.home, { containing: tree }));
    if (hit?.kind === "assistant-control" && mode === "write") return { level: 3, hit };
    if (hit && !(hit.kind === "instructions" && mode !== "write")) return { level: 2, hit };
    // Which names it makes there is not known: the person is asked when one of them could be a protected place.
    if (into && (protectedAt(file, homeDir, { containing: true, linked }) || (files.home !== homeDir && protectedAt(file, files.home, { containing: true })))) return { level: 2 };
    if (mode === "unknown" || scope.some((root) => within(file, root))) return { level: 0 };
    return mode === "read" && PUBLIC_READ_ROOTS.some((root) => within(file, root)) ? { level: 0 } : { level: 1 };
  };
  for (const item of named) {
    const byName = judge(item.path, item);
    const looked = files.open(item.path);
    const real = files.at(item.path)[0];
    const byPlace = real ? judge(real, item) : looked ? byName : { level: item.mode === "unknown" ? 0 : 1 };
    const worst = byPlace.level > byName.level ? byPlace : byName;
    if (worst.level === 3) return { ...result, refused: `${item.path}${real ? ` (really ${real})` : ""} holds the Assistant's own settings or memory. Only the person changes it, in Settings.` };
    if (real && byPlace.level > byName.level) result.refused ||= `${item.path} is a link to ${real}. Use that path, so the person is asked about the file that is opened.`;
    if (worst.level === 2) result.sensitive = true;
    if (worst.level === 1) result.outside ||= item.path;
  }
  return result;
}
