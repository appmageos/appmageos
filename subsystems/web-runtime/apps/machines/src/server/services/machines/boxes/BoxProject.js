import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

// Resolve a registered managed project, never a caller-supplied bind source.
// A replacement at the old path must be granted separately.
export async function projectGrant(appServer, id, expected) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) throw new Error("Invalid project ID");
  const service = await appServer.getService("ProjectWorkspaceService");
  const { projects } = await service.listWorkspaces();
  const project = projects.find(item => item.id === id && item.kind === "managed");
  if (!project) throw new Error("Managed project not found");
  const root = path.join(await realpath(service.store.dataRoot), id);
  if (project.projectRoot !== root) throw new Error("Unsafe project path");
  return directoryGrant(id, root, expected, "project");
}

async function directoryGrant(id, root, expected, kind) {
  if (await realpath(root) !== root || /[,"\r\n]/.test(root)) throw new Error("Unsafe " + kind + " path");
  const info = await stat(root, { bigint: true });
  if (!info.isDirectory() || info.uid !== BigInt(process.getuid())) throw new Error("Invalid " + kind + " owner");
  const fingerprint = createHash("sha256").update(JSON.stringify([root, String(info.dev), String(info.ino), String(info.birthtimeNs)])).digest("hex");
  if (expected && fingerprint !== expected) throw new Error((kind === "project" ? "Project" : "Folder") + " changed since access was granted");
  return { id, fingerprint, root, device: String(info.dev), inode: String(info.ino) };
}

export async function guestFolder(project, cwd) {
  if (!cwd) return project ? "/project" : undefined;
  if (!project) throw new Error("No project is granted to this Box");
  const relative = path.relative(project.root, await realpath(cwd));
  if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) throw new Error("Folder outside the granted project");
  return path.join("/project", relative);
}

export const defaultFolders = ["Downloads", "Documents", "Pictures", "Music", "Videos", "Projects"]
  .map(id => ({ id, mode: "rw" }));

// Home folders an Android Box shows as Android's own standard folder
// (Root1 android_storage.STANDARD is the authority).
export const androidStandardFolders = Object.freeze({
  Downloads: "Download", Documents: "Documents", Pictures: "Pictures", Music: "Music", Videos: "Movies"
});
export const androidDefaultFolders = Object.keys(androidStandardFolders).map(id => ({ id, mode: "rw" }));

// Only relative paths under this user's home. Never accept a host mount
// expression. Reject overlap so a parent cannot defeat a child restriction.
export async function folderGrants(server, selection, previous = [], optional = false) {
  if (!selection.length) return [];
  if (selection.length > 32 || selection.some(({ id, mode }, i) =>
    typeof id !== "string" || id.length > 240 || !["rw", "ro"].includes(mode) ||
    /[,:"\\<>|?*\x00-\x1f]/.test(id) || id.split("/").some(part => !part || part.startsWith(".") || part !== part.trim()) ||
    selection.some((other, j) => i !== j && (id === other.id || id.startsWith(other.id + "/"))))) {
    throw new Error("Choose separate, visible folders inside your home");
  }
  let files;
  try { files = await server.getService("FileManagerService"); }
  catch (error) {
    // Default folders are best effort: without a file service a Box starts with none.
    if (!optional) throw error;
  }
  const dirs = await files?.refreshUserDirectories?.();
  const grants = await Promise.all(selection.map(async ({ id, mode }) => {
    const expected = previous.find(item => item.id === id);
    try {
      if (!dirs?.home || !path.isAbsolute(dirs.home) || dirs.home === "/") throw new Error("User home unavailable");
      // The resolver always names the Desktop (renamed or not); without it the overlap check can't hold, so refuse.
      if (!dirs.desktop || !path.isAbsolute(dirs.desktop)) throw new Error("User folders unavailable");
      const root = path.join(dirs.home, id);
      const desktop = dirs.desktop;
      if (root === desktop || root.startsWith(desktop + "/") || desktop.startsWith(root + "/") ||
          (optional && id !== "Projects" && dirs[id.toLowerCase()] !== root)) {
        throw new Error("Unsupported shared folder");
      }
      return { ...await directoryGrant(id, root, expected?.fingerprint, "folder"), mode };
    } catch (error) {
      if (!optional || expected) throw error;
      return null;
    }
  }));
  return grants.filter(Boolean);
}

export function accessBindings(box) {
  const bind = ({ root, device, inode }, target, mode) => ({ root, device, inode, target, mode });
  return [...(box.grant ? [bind(box.grant, "/project", "ro")] : []),
    ...(box.shares || []).map(grant => bind(grant, "/files/" + grant.id, grant.mode))];
}

export function accessMounts(box) {
  return accessBindings(box).flatMap(({ root, target, mode }) =>
    ["--mount", "type=bind,source=" + root + ",target=" + target + "," + mode + ",bind-nonrecursive,noexec,nosuid,nodev"]);
}

export async function windowsDocument(grant, file) {
  if (!file || !path.isAbsolute(file)) throw new Error("Expected an absolute document path");
  const guest = await guestFolder(grant, file);
  const relative = path.relative("/project", guest);
  if (!relative || /[\\:"<>|?*\x00-\x1f]/.test(relative) || !(await stat(file)).isFile()) {
    throw new Error("Unsupported Windows document");
  }
  return "P:\\" + relative.replaceAll("/", "\\");
}
