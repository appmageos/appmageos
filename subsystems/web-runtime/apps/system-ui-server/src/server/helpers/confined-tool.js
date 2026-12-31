// Programs that walk folders by themselves (an archiver, a search). They look paths up again and again, so for a call of an
// installed app or the Assistant they are held to what is named here, whatever a link on the way leads to. Without the means
// for that they do not start. The person's own programs run as before.
//   confinedTool   Landlock: nothing else is read, written, made or deleted. It does not limit changing the mode or the time
//                  of a file, so it is for programs that do neither.
//   secludedTool   A world of its own (bwrap) in which nothing else exists. For programs that unpack.
import { currentActor } from "./agent-actor.js";
import { forChild } from "./open-places.js";
import { forAnApp } from "../permissions/ApprovedPlaces.js";

const READ = "read-file,read-dir";
const WRITE = "read-file,read-dir,write-file,remove-file,remove-dir,make-reg,make-dir,make-sym,refer,truncate";

export const mustConfine = () => forAnApp() || Boolean(currentActor());

/**
 * What to start: { command, args, stdio } with stdio for the places behind 0, 1 and 2.
 * All places are paths from open folders (open-places.js): `files` to read, folders to `read` or `write` with everything in
 * them, and folders to `list`, which gives the names in them but no content. `cwd`: the open folder it works in. (Not as the
 * `cwd` of spawn: on a release image the kernel lets no other program into this server's open folders, and the one that is
 * being started is another one already.)
 */
export function confinedTool(command, args, { files = [], read = [], list = [], write = [], cwd = null } = {}, confine = mustConfine()) {
  const start = (program, given) => (cwd ? { command: "env", ...forChild(["-C", cwd, program, ...given]) } : { command: program, ...forChild(given) });
  if (!confine) return start(command, args);
  // (setpriv ends when a named place is missing, so only places that are always there may be added)
  const rules = [["read-file,read-dir,execute", "/usr"], ...files.map((at) => ["read-file", at]), ...read.map((at) => [READ, at]), ...list.map((at) => ["read-dir", at]), ...write.map((at) => [WRITE, at])];
  return start("setpriv", ["--no-new-privs", "--landlock-access", "fs", ...rules.flatMap(([rights, at]) => ["--landlock-rule", { before: `path-beneath:${rights}:`, at }]), "--", command, ...args]);
}

/**
 * The same for a program that works in a world with nothing in it but /usr, the `files` (to read) and the folders to `write`.
 * They are handed over open, not by name, so what they are cannot change on the way. In there they have other names, which
 * replace theirs in `args`.
 */
export function secludedTool(command, args, { files = [], write = [] } = {}, confine = mustConfine()) {
  if (!confine) return { command, ...forChild(args) };
  const { args: handed, stdio } = forChild([...files, ...write]);
  const names = new Map([...files.map((at, index) => [at, `/in-${index}`]), ...write.map((at, index) => [at, `/out-${index}`])]);
  const places = [...names.values()].flatMap((name, index) => [index < files.length ? "--ro-bind-fd" : "--bind-fd", /\d+$/u.exec(handed[index])[0], name]);
  return { command: "bwrap", stdio, args: ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--dev", "/dev", "--tmpfs", "/tmp", ...places,
    "--chdir", "/", "--", command, ...args.map((value) => names.get(value) || value)] };
}
