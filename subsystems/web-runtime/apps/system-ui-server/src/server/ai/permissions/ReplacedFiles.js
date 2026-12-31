// The Assistant's own file tools and the files that are already there (write_file, edit_file).
//
//   - Replacing or changing a file that holds something is "destructive", as FileManagerRpc.writeFile is: asked in every
//     profile. One yes is enough for a task and a folder (`folderOfYes`), or work on a project would ask for every file.
//   - What the Assistant itself wrote in this task, and nobody changed since, is not the person's: no loss.
//   - The yes is for the file that was asked about. `fileState` tells whether it is still that one; the tools look again
//     at the file they opened, right before they write (AgentToolRegistry._replaceContent).
import { lstat, stat } from "node:fs/promises";
import path from "node:path";

export const FILE_CHANGES = Object.freeze(["write_file", "edit_file"]);
/** No file there: a state of its own, so one that appears meanwhile is noticed. */
export const NO_FILE = "none";

/** Which file with which content: a change of either shows in ctime, which a program cannot set back. */
export const stateOfInfo = (info) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");

/** { state, holds }: what is at a place, and whether somebody would miss it. What can't be looked at counts as missed. */
export async function fileState(file) {
  try {
    const info = await stat(file, { bigint: true });
    return { state: stateOfInfo(info), holds: !info.isFile() || info.size > 0n };
  } catch (error) {
    const none = ["ENOENT", "ENOTDIR"].includes(error?.code) && !(await lstat(file).then(() => true, () => false));
    return none ? { state: NO_FILE, holds: false } : { state: "unknown", holds: true };
  }
}

const isThere = (file) => lstat(file).then(() => true, () => false);

/**
 * The folder one yes covers for this file: the project it belongs to (with .git), with its subfolders, else the files
 * directly in its folder. Null when the file is asked about by itself: directly in the home folder, or anything hidden
 * below it (settings, a project's own hooks and automation), which can start by itself or change what a program does.
 * @returns {Promise<{ folder: string, deep: boolean }|null>}
 */
export async function folderOfYes(file, homeDir) {
  const folder = path.dirname(file), inHome = path.relative(homeDir, file);
  const below = Boolean(inHome) && !inHome.startsWith("..") && !path.isAbsolute(inHome);
  if (folder === homeDir || folder === "/" || (below ? inHome : file).split("/").some((part) => part.startsWith("."))) return null;
  if (below) for (let at = folder; at !== homeDir; at = path.dirname(at)) if (await isThere(path.join(at, ".git"))) return { folder: at, deep: true };
  return { folder, deep: false };
}

/** Whether a yes for `yes` covers this file, whose own folder of yes is `own`. */
export function coversFile(yes, file, own) {
  if (!own) return false;
  return yes.deep ? own.deep && own.folder === yes.folder : path.dirname(file) === yes.folder;
}

/** The card's words with what the yes covers besides this one file, in every place it is shown. */
export const withFolder = (description, yes) => (yes
  ? `${String(description).replace(/[.\s]+$/u, "")}. Yes also covers making and changing other files in ${yes.folder}${yes.deep ? " and its subfolders" : ""} until this task is done.` : description);
