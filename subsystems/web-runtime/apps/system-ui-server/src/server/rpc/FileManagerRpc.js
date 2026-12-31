import { ownPath } from "../helpers/own-path.js";
import { BaseRpc, rpcMethod, writeAtomic, z, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { replaceFileContent } from "../helpers/replace-file-content.js";
import { createHash, randomUUID } from "node:crypto";
import fs, { constants } from "node:fs";
import {
  access,
  stat,
  lstat,
  readlink,
  readdir,
  mkdir,
  readFile,
  rm,
  chmod,
  lchown,
  unlink,
  realpath,
  open
} from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
// Linux O_PATH (asm-generic value); node and bun do not export it in fs.constants
const O_PATH = 0o10000000;
import { moveEntry, runOwnedTool, measureTree } from "../services/FileManagerService.js";
import { fileSearchSession } from "../helpers/file-search-session.js";
import { withRenames } from "../helpers/rename-helper.js";
import { trashAll } from "../helpers/trash.js";
import { wayBack } from "../helpers/trash-notes.js";
import { publishNew, syncPublished } from "../helpers/publish-new.js";
import { onRclone, takenOnCloud } from "../helpers/cloud-drive.js";
import { freeSpaceAt } from "../helpers/storage-space.js";
import { serverText } from "../desktop/serverText.js";
import { fileOutcome, fileOutcomeText, fileProgressText, fileReason } from "../../client/core/FileOperationText.js";
import { confinedTool, secludedTool } from "../helpers/confined-tool.js";
import { OpenPlaces, forChild, openFile, placeChanged, removeTree, usingPlaces } from "../helpers/open-places.js";
import { forAnApp, withApprovedPlaces } from "../permissions/ApprovedPlaces.js";
import { actorFrom, currentActor } from "../helpers/agent-actor.js";
import { permissionGate, trustOf, SYSTEM_TRUST, appDataFolder } from "../permissions/PermissionGate.js";
import { createFilePicker } from "../permissions/FilePicker.js";
import { chosenFiles } from "../helpers/chosen-files.js";
import { uploadSessions, publishStageError, typedPublishError, UPLOAD_MAX_BYTES } from "../helpers/upload-sessions.js";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isReadableSafe(targetPath) {
  try {
    await access(targetPath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const safeEntryName = z.string().min(1).refine(name => name !== "." && name !== ".."
  && path.basename(name) === name && !/[\x00-\x1f\x7f]/u.test(name)
  && Buffer.byteLength(name, "utf8") <= 255,
  { message: "Use one basename without separators, dot traversal or control characters" });

/** "a.txt", then "a (2).txt", "a (3).txt" …; "a (2).tar.gz"; a folder "v1.2" becomes "v1.2 (2)". */
function numbered(name, number, isFolder) {
  const ext = isFolder ? "" : /(?<=.)\.tar\.[^.]+$/iu.exec(name)?.[0] ?? path.extname(name);
  return number === 1 ? name : `${name.slice(0, name.length - ext.length)} (${number})${ext}`;
}

/** Gives an archive task its end. Its results are written before this: who sees that a task has ended may read them. */
function endArchiveTask(task, end) {
  if (end && task.status !== "cancelled") Object.assign(task, end);
}
const SPACE_TIMEOUT_MS = 3000; // a cloud drive that is offline
const UNKNOWN_SIZE = 2 ** 50; // rclone says 1 PiB when the service has no size

export default class FileManagerRpc extends BaseRpc {
  // Shared owning UI apps, not a permission allowlist. These apps call this
  // existing RPC directly or through OsAppShellBase document operations.
  static ownerApps = [
    "org.appmage.Calendar", "org.appmage.Draw", "org.appmage.Files",
    "org.appmage.Office", "org.appmage.Photos",
    "org.appmage.TextEditor", "org.appmage.Wallet"
  ];

  constructor(appServer, config = {}) {
    super(appServer, config);
  }

  async getServices() {
    const fileManager = await this.appServer.getService("FileManagerService");
    const taskRunner = await this.appServer.getService("TaskRunnerService");
    const identity = await this.appServer.getService("OSIdentityService");
    return { fileManager, taskRunner, user: identity.requireCurrentUser() };
  }

  // Helper to ensure paths are resolved and tildes are expanded safely
  resolvePathSecurely(user, inputPath) {
    return ownPath(user.home, inputPath);
  }

  /** The archive on the way to `resolved` (findArchiveSegment), opened: { path, at } for the archive functions. */
  async openArchive(places, archiveInfo, resolved) {
    const { at } = await places.file(archiveInfo.archivePath, { inside: archiveInfo.virtualPath ? resolved : null });
    return { path: archiveInfo.archivePath, at };
  }

  /** What a program prints about places from open folders, or null, also when it takes too long. */
  async toolOutput(tool) {
    return new Promise((resolve) => {
      const child = spawn(tool.command, tool.args, { stdio: ["ignore", "pipe", "ignore", ...tool.stdio], env: childEnvironment(), timeout: this.toolDeadlineMs || 10_000, killSignal: "SIGKILL" });
      let text = "";
      child.stdout.on("data", (chunk) => { if (text.length < 4 * 1024 * 1024) text += chunk; });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code === 0 ? text : null));
    });
  }

  /**
   * Files usage B4: "/", the home folder and every folder above it, the standard folders and the Trash folders are
   * never deleted or moved to the Trash by this service, whoever asks (the Files window, the Assistant, another app).
   * Throws PROTECTED_PATH before anything is touched.
   */
  refuseProtectedRemoval(user, fileManager, resolvedPaths) {
    const home = path.resolve(user.home);
    const standard = typeof fileManager?.getUserDirectories === "function" ? fileManager.getUserDirectories(user) : {};
    const trashRoot = path.join(home, ".local/share/Trash");
    const keep = new Set([home, trashRoot, path.join(trashRoot, "files"), path.join(trashRoot, "info"),
      ...Object.values(standard || {}).filter(value => typeof value === "string").map(value => path.resolve(value))]);
    for (const resolved of resolvedPaths) {
      const normal = path.resolve(resolved);
      if (normal === "/" || keep.has(normal) || home.startsWith(`${normal}/`)) {
        throw Object.assign(new Error(`Refusing to remove a protected folder: ${path.basename(normal) || "/"}`), { code: "PROTECTED_PATH", path: normal });
      }
    }
  }

  @rpcMethod({ risk: "read", permission: "files.read",
    description: "Get standard user directories (Home, Documents, Downloads, etc.).",
    schema: z.object({})
  })
  async getUserDirectories() {
    const { fileManager, user } = await this.getServices();
    return typeof fileManager.refreshUserDirectories === "function" ? fileManager.refreshUserDirectories(user) : fileManager.getUserDirectories(user);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List user-safe places for reusable file and folder pickers.",
    schema: z.object({})
  })
  async getPickerPlaces() {
    const { fileManager, user } = await this.getServices();
    const directories = typeof fileManager.refreshUserDirectories === "function" ? await fileManager.refreshUserDirectories(user) : fileManager.getUserDirectories(user);
    // Plugged-in disks come from the service that follows them; the inventory is a stored list and would miss or keep a stick.
    const [drives, media, inventory] = await Promise.all([
      Promise.resolve(this.appServer.getService("StorageAccountService")).then(service => service.listDrives()).catch(() => []),
      Promise.resolve().then(() => this.appServer.getService("RemovableMediaService")).then(service => service.list()).catch(() => []),
      Promise.resolve(this.appServer.getService("DiskService")).then(service => service.inventory(false)).catch(() => ({}))
    ]);
    const places = [
      ["Home", directories.home, "house-fill"],
      ["Desktop", directories.desktop, "display"],
      ["Documents", directories.documents, "file-earmark-text"],
      ["Downloads", directories.downloads, "download"],
      ["Pictures", directories.pictures, "image"],
      ["Videos", directories.videos, "camera-video"],
      ["Music", directories.music, "music-note-beamed"],
      ["Root", "/", "hdd"]
    ].map(([label, pickerPath, icon]) => ({ label, path: pickerPath, icon, kind: "place", available: true }));
    const seen = new Set(places.map(item => path.resolve(item.path)));
    const systemMounts = new Set(["/", "/boot", "/boot/efi", "/efi", "/etc", "/home", "/usr", "/var"]);
    const isUserVolumeMount = (mountPath, device) => {
      const normalized = path.resolve(mountPath);
      if (systemMounts.has(normalized) || normalized.startsWith("/var/home/") || normalized.startsWith("/run/appmage/")) return false;
      return normalized.startsWith("/media/") || normalized.startsWith("/run/media/") || normalized.startsWith("/mnt/") || !normalized.startsWith("/var/");
    };

    const cloudDriveCandidates = (Array.isArray(drives) ? drives : []).flatMap(drive => {
      const mountPath = drive?.mountPaths?.[String(user.uid)];
      if (!mountPath || seen.has(path.resolve(mountPath))) return [];
      seen.add(path.resolve(mountPath));
      return [{ drive, mountPath }];
    });

    const cloudDrives = await Promise.all(
      cloudDriveCandidates.map(async ({ drive, mountPath }) => {
        const readable = await isReadableSafe(mountPath);
        const available = drive.enabled === true && drive.serviceState === "active" && readable;
        return {
          label: drive.label || "Cloud Drive",
          path: mountPath,
          icon: available ? "cloud-check" : "cloud-slash",
          kind: "cloud",
          available
        };
      })
    );

    const plugged = (Array.isArray(media) ? media : []).flatMap(disk => disk.volumes.filter(volume => volume.path && !seen.has(volume.path)).map(volume => {
      seen.add(volume.path);
      return { label: volume.name || disk.name || path.basename(volume.path), path: volume.path, icon: "usb-drive", kind: "removable", available: true };
    }));

    const mountedDriveCandidates = (Array.isArray(inventory?.devices) ? inventory.devices : []).filter(device => !(device.removable || device.hotplug)).flatMap(device =>
      (Array.isArray(device.mountpoints) ? device.mountpoints : []).filter(mountPath => mountPath && isUserVolumeMount(mountPath, device)).flatMap(mountPath => {
        const normalized = path.resolve(mountPath);
        if (seen.has(normalized)) return [];
        seen.add(normalized);
        return [{ device, normalized }];
      })
    );

    const mountedDrives = await Promise.all(
      mountedDriveCandidates.map(async ({ device, normalized }) => {
        const available = await isReadableSafe(normalized);
        return {
          label: device.filesystem?.label || device.label || device.model || device.name || path.basename(normalized) || normalized,
          path: normalized,
          icon: "device-hdd",
          kind: "mounted",
          available
        };
      })
    );

    return { places, cloudDrives, mountedDrives: [...plugged, ...mountedDrives] };
  }

  @rpcMethod({ risk: "read", paths: { "paths[]": "read" }, permission: "file-picker",
    description: "Validate and canonicalize file-picker results before an application receives them.",
    schema: z.object({
      mode: z.enum(["open-file", "open-folder", "save-file"]),
      paths: z.array(z.string()).min(1).max(256)
    })
  })
  async validatePickerSelection({ mode, paths }) {
    // For the picker itself. An app is given what the person picked (pickFiles), and nothing about other places.
    if (forAnApp()) throw Object.assign(new Error("Use pickFiles to let the person choose a file"), { code: "NOT_FOR_APPS" });
    return this.checkPicked({ mode, paths });
  }

  async checkPicked({ mode, paths }) {
    const { user } = await this.getServices();
    let exists = false;
    const canonical = await Promise.all(paths.map(async input => {
      const resolved = this.resolvePathSecurely(user, input);
      if (mode === "save-file") {
        const name = path.basename(resolved);
        if (!name || name === "." || name === ".." || name.includes("\0")) throw new Error("Choose a valid file name.");
        const parent = await realpath(path.dirname(resolved));
        const st = await stat(parent);
        if (!st.isDirectory()) throw new Error("The save location is not a directory.");
        await access(parent, constants.W_OK | constants.X_OK);
        const target = await stat(path.join(parent, name)).catch(() => null);
        if (target?.isDirectory()) throw new Error("A folder with this name already exists.");
        exists ||= Boolean(target);
        return path.join(parent, name);
      }
      const real = await realpath(resolved);
      const st = await stat(real);
      if (mode === "open-folder" && !st.isDirectory()) throw new Error("Only folders can be selected here.");
      if (mode === "open-file" && !st.isFile()) throw new Error("Only files can be selected here.");
      await access(real, mode === "open-folder" ? constants.R_OK | constants.X_OK : constants.R_OK);
      return real;
    }));
    return { paths: canonical, path: canonical[0], ...(mode === "save-file" ? { exists } : {}) };
  }

  @rpcMethod({ permission: "file-picker", risk: "read", agent: false,
    description: "Ask the person to pick files, a folder or a save location in the system file picker. The calling app gets exactly what was picked (for this session, or kept if the person ticks Remember), nothing next to it. Returns null when the person cancels.",
    schema: z.object({
      mode: z.enum(["open-file", "open-folder", "save-file"]).optional().default("open-file"),
      multiSelect: z.boolean().optional().default(false),
      filters: z.array(z.string().min(1).max(32)).max(32).optional().default([]),
      title: z.string().min(1).max(120).optional(),
      writable: z.boolean().optional().default(false)
    })
  })
  async pickFiles({ mode, multiSelect, filters, title, writable }, { identity } = {}) {
    const appId = String(identity?.appId || "");
    const installed = trustOf(identity) !== SYSTEM_TRUST;
    await permissionGate.load();
    const appName = permissionGate.describe(appId)?.name || appId || "This app";
    const picked = await (this.filePicker || createFilePicker(this.appServer))({
      appId, appName, mode, multiSelect: mode === "open-file" && multiSelect, filters, title, writable, offerRemember: installed
    });
    if (!picked) return null;
    const { paths } = await this.checkPicked({ mode, paths: picked.paths });
    if (installed) {
      // The picker gives real places. One that leads somewhere else now is not what the person chose.
      if (paths.some((file, index) => file !== picked.paths[index])) throw placeChanged();
      await permissionGate.allowPicked(appId, paths, { folder: mode === "open-folder", writable: mode === "save-file" || writable, remember: picked.remember });
      if (mode === "save-file") await chosenFiles.note(appId, paths[0]);
    }
    return { paths, path: paths[0], remembered: installed && picked.remember };
  }

  @rpcMethod({ permission: "own-data", risk: "local-write", agent: false,
    description: "The calling app's own data folder (created if missing). An installed app may always read and write inside it; no other app can.",
    schema: z.object({ appId: z.string().min(1).max(160) })
  })
  async getAppDataFolder({ appId }) {
    const folder = appDataFolder(appId);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    return { ok: true, path: folder };
  }

  @rpcMethod({ risk: "read", paths: { directoryPath: "read" }, permission: "files.read",
    description: "List contents of a directory, supporting archive paths.",
    schema: z.object({
      directoryPath: z.string(),
      showHidden: z.boolean().optional().default(false),
      refreshCloudDrive: z.boolean().optional().default(false)
    })
  })
  async listDirectory({ directoryPath, showHidden = false, refreshCloudDrive = false }) {
    const { fileManager, user } = await this.getServices();
    
    // Check if inside virtual archive
    const resolved = this.resolvePathSecurely(user, directoryPath);
    const archiveInfo = await fileManager.findArchiveSegment(resolved);
    if (archiveInfo) {
      const list = await usingPlaces(async (places) => fileManager.listArchiveDirectory(await this.openArchive(places, archiveInfo, resolved), archiveInfo.virtualPath));
      return {
        files: list.filter(f => showHidden || !f.name.startsWith(".")),
        readOnly: true // Virtual archives are always read-only
      };
    }

    if (refreshCloudDrive) {
      const storage = await this.appServer.getService("StorageAccountService");
      await storage.refreshDriveForPath(resolved);
    }

    const ownTrash = await this.openOwnTrash(user, resolved);
    const listing = await usingPlaces((places) => this.listFolder(places, resolved, showHidden));
    if (ownTrash) listing.files = await this.withoutPlaceholder(user, listing.files);
    return listing;
  }

  /** True for the person's own Trash folder. A new account has none until something is deleted: it is made here, so an empty Trash opens. */
  async openOwnTrash(user, resolved) {
    if (forAnApp() || resolved !== path.join(user.home, ".local/share/Trash/files")) return false;
    await usingPlaces((places) => places.ownFolder(resolved, { make: { mode: 0o700 } }));
    return true;
  }

  /** Accounts made by 0.3 and before got an empty-folder marker in the Trash. Nobody deleted it, so it has no note; one with a note is the person's. */
  async withoutPlaceholder(user, files) {
    if (!files.some((file) => file.name === ".gitkeep")) return files;
    if (await fileExistsSafe(path.join(user.home, ".local/share/Trash/info/.gitkeep.trashinfo"))) return files;
    return files.filter((file) => file.name !== ".gitkeep");
  }

  async listFolder(places, resolved, showHidden) {
    const folder = await places.folder(resolved).catch((error) => {
      if (["PLACE_CHANGED", "PLACE_NOT_APPROVED", "EACCES"].includes(error.code)) throw error;
      const gone = ["ENOENT", "ENOTDIR"].includes(error.code);
      const message = error.code === "ENOTDIR" ? `Path is not a directory: ${resolved}` : gone ? `Directory does not exist: ${resolved}` : `Directory could not be read: ${resolved}`;
      throw Object.assign(new Error(message), { code: gone ? "ENOENT" : error.code });
    });
    const inside = `${folder.at}/.`;
    const linksFollowed = !forAnApp(); // where a link leads is outside what an app was allowed to see

    // Determine write permissions on the directory itself
    let readOnly = false;
    try {
      await access(inside, constants.W_OK);
    } catch {
      readOnly = true;
    }

    const raw = await readdir(inside);
    const files = (
      await Promise.all(
        raw.map(async (name) => {
          if (!showHidden && name.startsWith(".")) return null;
          const full = path.join(resolved, name);
          try {
            const place = `${folder.at}/${name}`;
            const entryLstat = await lstat(place);
            const isSymlink = entryLstat.isSymbolicLink();
            let targetPath = null;
            if (isSymlink) {
              try {
                targetPath = await readlink(place);
              } catch {}
            }

            let isDir = false;
            let size = 0;
            let mtime = entryLstat.mtimeMs;
            let mode = entryLstat.mode;

            try {
              const statVal = linksFollowed ? await stat(place) : entryLstat;
              isDir = statVal.isDirectory();
              size = statVal.isDirectory() ? 0 : statVal.size;
              mtime = statVal.mtimeMs;
              mode = statVal.mode;
            } catch {
              isDir = entryLstat.isDirectory();
              size = entryLstat.isDirectory() ? 0 : entryLstat.size;
            }

            return {
              name,
              path: full,
              size,
              mtime,
              isDir,
              isSymlink,
              symlinkTarget: targetPath,
              mode
            };
          } catch {
            return null;
          }
        })
      )
    ).filter(Boolean);

    return { files, readOnly };
  }

  @rpcMethod({ paths: { parentPath: "write, named name" }, permission: "files.readwrite",
    description: "Create a directory.",
    schema: z.object({
      parentPath: z.string().min(1).max(4096),
      name: safeEntryName
    })
  })
  async createDirectory({ parentPath, name }) {
    const { user } = await this.getServices();
    const parent = this.resolvePathSecurely(user, parentPath);
    return usingPlaces(async (places) => {
      const target = `${(await places.folder(parent)).at}/${name}`;
      try {
        if (await onRclone(path.dirname(target)).catch(() => false) && await takenOnCloud(target) !== null) throw Object.assign(new Error("Taken"), { code: "EEXIST" });
        await mkdir(target);
      } catch (error) {
        if (error.code === "EEXIST") throw Object.assign(new Error("Directory already exists"), { code: "EEXIST" });
        throw error;
      }
      if (process.getuid?.() === 0 && Number.isInteger(Number(user?.uid)) && Number.isInteger(Number(user?.gid))) {
        await lchown(target, Number(user.uid), Number(user.gid)).catch(() => {});
      }
      return { success: true, path: path.join(parent, name) };
    });
  }

  @rpcMethod({ paths: { parentPath: "write, named name" }, permission: "files.readwrite",
    description: "Create an empty file.",
    schema: z.object({
      parentPath: z.string().min(1).max(4096),
      name: safeEntryName
    })
  })
  async createFile({ parentPath, name }) {
    const { user } = await this.getServices();
    const parent = this.resolvePathSecurely(user, parentPath);
    return usingPlaces(async (places) => {
      const target = `${(await places.folder(parent)).at}/${name}`;
      try {
        if (await onRclone(path.dirname(target)).catch(() => false) && await takenOnCloud(target) !== null) throw Object.assign(new Error("Taken"), { code: "EEXIST" });
        await (await open(target, "wx")).close();
      } catch (error) {
        if (error.code === "EEXIST") throw Object.assign(new Error("File already exists"), { code: "EEXIST" });
        throw error;
      }
      if (process.getuid?.() === 0 && Number.isInteger(Number(user?.uid)) && Number.isInteger(Number(user?.gid))) {
        await lchown(target, Number(user.uid), Number(user.gid)).catch(() => {});
      }
      return { success: true, path: path.join(parent, name) };
    });
  }

  @rpcMethod({ loses: { onConflict: "replace" }, paths: { sourcePath: "write-tree", targetPath: "write-tree" }, permission: "files.readwrite", evidence: "result",
    description: "Rename or move a file or folder to an exact destination name. Never replaces an existing entry unless onConflict is replace; the refuse policy is atomic against a competing writer.",
    schema: z.object({
      sourcePath: z.string(),
      targetPath: z.string(),
      onConflict: z.enum(["refuse", "replace"]).optional().default("refuse")
    })
  })
  async renameOrMove({ sourcePath, targetPath, onConflict = "refuse" }) {
    const { user } = await this.getServices();
    const src = this.resolvePathSecurely(user, sourcePath);
    const dest = this.resolvePathSecurely(user, targetPath);
    try {
      return await usingPlaces(async (places) => {
        const missing = (code, message) => (error) => { throw ["ENOENT", "ENOTDIR"].includes(error.code) ? Object.assign(new Error(message), { code }) : error; };
        const from = await places.entry(src).catch(missing("SOURCE_MISSING", "Source path does not exist"));
        const to = await places.entry(dest).catch(missing("DESTINATION_PARENT_MISSING", "The destination folder does not exist"));
        if (to.real.startsWith(`${from.real}/`) && (await lstat(from.at).catch(() => null))?.isDirectory()) throw Object.assign(new Error("A folder cannot be moved into itself"), { code: "MOVE_INTO_SELF" });
        return { success: true, ...await moveEntry(from.at, to.at, { onConflict }) };
      });
    } catch (error) {
      if (error.code === "TARGET_EXISTS" || error.code === "LEFT_RENAMED" || error.code === "SOURCE_MISSING" || error.code === "SAME_PATH"
        || error.code === "MOVE_INTO_SELF" || error.code === "DESTINATION_PARENT_MISSING") {
        throw Object.assign(new Error(error.message), { code: error.code });
      }
      throw error;
    }
  }

  @rpcMethod({ paths: { "paths[]": "write-tree" }, permission: "files.readwrite", evidence: "result",
    description: "Delete or trash one or multiple paths.",
    schema: z.object({
      paths: z.array(z.string()),
      recursive: z.boolean().optional().default(true)
    })
  })
  async deletePaths({ paths, recursive = true }) {
    const { taskRunner, user, fileManager } = await this.getServices();
    const resolvedPaths = paths.map(p => this.resolvePathSecurely(user, p));
    this.refuseProtectedRemoval(user, fileManager, resolvedPaths);

    const t = await serverText(this.appServer);
    const about = { count: paths.length, name: path.basename(resolvedPaths[0] || "") };
    // Handle asynchronously via TaskRunner
    const task = taskRunner.createTask("delete", fileProgressText(t, "delete", about), { ...about });
    taskRunner.transferFolders?.set?.(task.id, resolvedPaths);
    task.status = "running";
    taskRunner.broadcastTasks();

    const completion = (async () => {
      // every path ends with its own outcome, confirmed by looking again afterwards
      const results = [];
      const places = new OpenPlaces();
      try {
        let isCancelled = false;
        task.onCancel = () => { isCancelled = true; };

        for (let i = 0; i < resolvedPaths.length; i++) {
          const target = resolvedPaths[i];
          if (isCancelled) { results.push({ path: path.basename(target), state: "cancelled", code: "CANCELLED" }); continue; }
          const label = path.basename(target);
          task.message = fileProgressText(t, "delete", { count: 1, name: label });
          try {
            const place = await places.entry(target).catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; });
            const info = place && await lstat(place.at).catch(() => null);
            if (!info) {
              results.push({ path: label, state: "absent", code: null });
            } else {
              if (info.isDirectory() && !recursive) throw Object.assign(new Error("This is a folder"), { code: "ERR_FS_EISDIR" });
              await removeTree(place.at);
              const still = await lstat(place.at).catch(() => null);
              results.push(still ? { path: label, state: "failed", code: "STILL_PRESENT" } : { path: label, state: "deleted", code: null });
            }
          } catch (error) {
            results.push({ path: label, state: "failed", code: error.code || "DELETE_FAILED" });
          }
          task.progress = Math.round(((i + 1) / resolvedPaths.length) * 100);
          taskRunner.updateTask(task, {});
        }

        taskRunner.settleFileTask(task, "delete", results, t);
      } catch (err) {
        if (task.status !== "cancelled") {
          task.status = "failed";
          task.title = t("Some items were not deleted");
          task.error = fileReason(t, err.code);
        }
        this.log?.warn?.("A deletion ended with an error", { code: err.code, error: err.message });
      } finally { await places.close(); }
      taskRunner.transferFolders?.delete?.(task.id);
      task.endTime = Date.now();
      taskRunner.updateTask(task, {});
      taskRunner.broadcastTasks();
      return task;
    })();
    taskRunner.transferCompletions?.set?.(task.id, completion);

    return { success: true, taskId: task.id };
  }

  @rpcMethod({ risk: "read", paths: { filePath: "read" }, permission: "files.read",
    description: "Read file contents with specified encoding.",
    schema: z.object({
      filePath: z.string(),
      encoding: z.enum(["utf8", "base64"]).optional().default("utf8")
    })
  })
  async readFile({ filePath, encoding = "utf8" }) {
    const { fileManager, user } = await this.getServices();
    const resolved = this.resolvePathSecurely(user, filePath);
    return usingPlaces(async (places) => {
      // Check if inside virtual archive
      const archiveInfo = await fileManager.findArchiveSegment(resolved);
      if (archiveInfo) {
        const copy = await fileManager.extractVirtualFile(await this.openArchive(places, archiveInfo, resolved), archiveInfo.virtualPath);
        return { content: await readFile(copy, encoding), encoding };
      }
      return { content: await (await places.file(resolved)).handle.readFile(encoding), encoding };
    });
  }

  @rpcMethod({ risk: "read", paths: { filePath: "read" }, permission: "files.read",
    description: "Get detailed metadata for a file (owner, permissions, and media info).",
    schema: z.object({
      filePath: z.string()
    })
  })
  async getFileMetadata({ filePath }) {
    const { fileManager, user } = await this.getServices();
    return usingPlaces((places) => this.readMetadata(places, fileManager, this.resolvePathSecurely(user, filePath)));
  }

  async readMetadata(places, fileManager, resolved) {
    // Check if inside virtual archive
    const archiveInfo = await fileManager.findArchiveSegment(resolved);
    if (archiveInfo && archiveInfo.virtualPath) {
      const virtualFile = await fileManager.statArchiveEntry(await this.openArchive(places, archiveInfo, resolved), archiveInfo.virtualPath);
      return {
        size: virtualFile.size,
        mtime: virtualFile.mtime,
        atime: virtualFile.mtime,
        ctime: virtualFile.mtime,
        isDirectory: Boolean(virtualFile.isDir),
        permissionsOctal: "0444",
        permissionsString: "r--r--r--",
        owner: "appmage",
        group: "appmage"
      };
    }

    let fileStat, at;
    try {
      ({ at } = await places.pin((await places.target(resolved)).at));
      fileStat = await stat(at);
    } catch (error) {
      if (["PLACE_CHANGED", "PLACE_NOT_APPROVED"].includes(error.code)) throw error;
      // only a file that is really gone is "not found": a caller may write in the place of one that is not there
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      throw Object.assign(new Error(`File not found: ${resolved}`), { code: "ENOENT" });
    }

    const metadata = {
      size: fileStat.size,
      mtime: fileStat.mtimeMs,
      atime: fileStat.atimeMs,
      ctime: fileStat.ctimeMs,
      isDirectory: fileStat.isDirectory(),
      permissionsOctal: "0" + (fileStat.mode & 0o777).toString(8),
      owner: `${fileStat.uid}`,
      group: `${fileStat.gid}`
    };

    // Try to get human-readable owner, group, and permissions string
    try {
      const ownerGroup = (await this.toolOutput({ command: "stat", ...forChild(["-L", "-c", "%U:%G:%A", at]) }))?.trim();
      if (ownerGroup) {
        const [owner, group, permStr] = ownerGroup.split(":");
        if (owner) metadata.owner = owner;
        if (group) metadata.group = group;
        if (permStr) metadata.permissionsString = permStr;
      }
    } catch {}

    // Check if it's a media file (image/audio/video)
    const ext = path.extname(resolved).slice(1).toLowerCase();
    const mediaExtensions = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "svg", "mp3", "wav", "ogg", "flac", "m4a", "aac", "mp4", "mkv", "webm", "ogv", "mov", "avi"];
    if (mediaExtensions.includes(ext) && fileStat.isFile()) {
      try {
        const probed = await this.toolOutput(confinedTool("ffprobe", ["-v", "error", "-show_entries", "format=duration,bit_rate,format_name", "-show_streams", "-of", "json", at], { files: [at] }));
        const ffprobeData = probed && JSON.parse(probed);

        if (ffprobeData) {
          metadata.media = {};
          if (ffprobeData.format) {
            if (ffprobeData.format.duration) metadata.media.duration = parseFloat(ffprobeData.format.duration);
            if (ffprobeData.format.bit_rate) metadata.media.bitrate = parseInt(ffprobeData.format.bit_rate, 10);
            if (ffprobeData.format.format_name) metadata.media.format = ffprobeData.format.format_name;
          }
          if (ffprobeData.streams) {
            const videoStream = ffprobeData.streams.find(s => s.codec_type === "video");
            const audioStream = ffprobeData.streams.find(s => s.codec_type === "audio");
            if (videoStream) {
              if (videoStream.width) metadata.media.width = videoStream.width;
              if (videoStream.height) metadata.media.height = videoStream.height;
              if (videoStream.codec_name) metadata.media.videoCodec = videoStream.codec_name;
            }
            if (audioStream) {
              if (audioStream.codec_name) metadata.media.audioCodec = audioStream.codec_name;
              if (audioStream.channels !== undefined) metadata.media.channels = audioStream.channels;
              if (audioStream.sample_rate) metadata.media.sampleRate = parseInt(audioStream.sample_rate, 10);
            }
          }
        }
      } catch {}
    }

    return metadata;
  }

  @rpcMethod({ loses: { replaces: "filePath" }, destinations: { content: "none" }, paths: { filePath: "write" }, permission: "files.readwrite",
    description: "Write file contents (supporting base64/binary or text).",
    schema: z.object({
      filePath: z.string(),
      content: z.string(),
      encoding: z.enum(["utf8", "base64"]).optional().default("utf8")
    })
  })
  async writeFile({ filePath, content, encoding = "utf8" }) {
    const { user } = await this.getServices();
    const resolved = this.resolvePathSecurely(user, filePath);
    await replaceFileContent(resolved, content, encoding); // a failed write leaves the old file whole
    return { success: true };
  }

  /** `at`: the file itself; a link in its last part is refused. */
  async hashFile(at, maximumBytes = 32 * 1024 * 1024) {
    const unavailable = () => Object.assign(new Error("File digest target is not a bounded regular file"), { code: "FILE_DIGEST_UNAVAILABLE" });
    const handle = await openFile(at).catch((error) => { throw ["EISDIR", "NOT_A_REGULAR_FILE"].includes(error.code) ? unavailable() : error; });
    try {
      const before = await handle.stat();
      if (before.size > maximumBytes) throw unavailable();
      const checksum = createHash("sha256");
      const buffer = Buffer.allocUnsafe(256 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        checksum.update(buffer.subarray(0, bytesRead));
      }
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Object.assign(new Error("File changed while its digest was read"), { code: "FILE_CHANGED" });
      return { sha256: `sha256:${checksum.digest("hex")}`, size: after.size };
    } finally { await handle.close(); }
  }

  @rpcMethod({ risk: "read", paths: { filePath: "read" }, permission: "files.read", description: "Read a bounded regular file's SHA-256 and size without returning private contents. A regular member of a supported archive (a virtual path) is hashed from its identity-checked private cache copy; links, folders, ambiguous and oversize members are refused. At most 32 MB, with large 4 GB (not for an archive member).", schema: z.object({ filePath: z.string().min(1).max(4096), large: z.boolean().optional() }) })
  async getFileDigest({ filePath, large = false }) {
    const { user, fileManager } = await this.getServices();
    return usingPlaces((places) => this.readDigest(places, fileManager, this.resolvePathSecurely(user, filePath), large));
  }

  async readDigest(places, fileManager, resolved, large = false) {
    const archiveInfo = typeof fileManager?.findArchiveSegment === "function" ? await fileManager.findArchiveSegment(resolved) : null;
    if (archiveInfo?.virtualPath) {
      const limit = 32 * 1024 * 1024;
      const archive = await this.openArchive(places, archiveInfo, resolved);
      // the declared member is checked BEFORE anything is extracted: only a bounded regular file is ever copied for a digest
      const entry = await fileManager.statArchiveEntry(archive, archiveInfo.virtualPath);
      if (entry.isDir || entry.type !== "file") throw Object.assign(new Error("File digest target is not a bounded regular file"), { code: "FILE_DIGEST_UNAVAILABLE" });
      // a checksum-only API never extracts a member whose size the archive does not declare: its extraction bound is the
      // store's much larger member limit, not this one
      if (entry.sizeUnknown || entry.size > limit) throw Object.assign(new Error("File digest target is not a bounded regular file"), { code: "FILE_DIGEST_UNAVAILABLE" });
      const cached = await fileManager.extractVirtualFile(archive, archiveInfo.virtualPath);
      const digest = await this.hashFile(cached, limit);
      if (digest.size !== entry.size) throw Object.assign(new Error("The archive entry changed while its digest was read"), { code: "FILE_CHANGED" });
      return digest;
    }
    return this.hashFile((await places.target(resolved)).at, large ? UPLOAD_MAX_BYTES : undefined);
  }

  @rpcMethod({ loses: { replaces: "filePath", createOnly: false }, paths: { filePath: "write" }, permission: "files.readwrite", description: "Atomically write verified bounded base64 bytes as the current Unix user and check on-disk SHA-256. Optional createOnly rejects an existing destination without replacement; ordinary saves preserve existing mode.", schema: z.object({
    filePath: z.string().min(1).max(4096), contentBase64: z.string().max(11 * 1024 * 1024),
    expectedSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/u), createOnly: z.boolean().optional()
  }) })
  async writeFileVerified({ filePath, contentBase64, expectedSha256, createOnly = false }) {
    const { user } = await this.getServices();
    if (contentBase64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(contentBase64)) {
      throw Object.assign(new Error("File content must be canonical base64"), { code: "INVALID_BASE64" });
    }
    const bytes = Buffer.from(contentBase64, "base64");
    // No bytes at all is an empty file: the digest the caller sent says that it is meant.
    if (bytes.length > 8 * 1024 * 1024 || bytes.toString("base64") !== contentBase64) {
      throw Object.assign(new Error("File content exceeds verified binary-write limit"), { code: "INVALID_BASE64" });
    }
    const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (actual !== expectedSha256) throw Object.assign(new Error("Expected file digest does not match supplied bytes"), { code: "DIGEST_MISMATCH" });
    const resolved = this.resolvePathSecurely(user, filePath);
    const observed = await usingPlaces(async (places) => {
      const place = await places.target(resolved, { make: { mode: 0o700 } }).catch((error) => { throw createOnly && !error.code?.startsWith("PLACE_") ? publishStageError(error, "parent") : error; });
      if (createOnly) await this.publishNewVerifiedFile(place.at, bytes);
      else await writeAtomic(place.at, bytes, { preserveMode: true });
      return this.hashFile(place.at, 8 * 1024 * 1024);
    });
    if (observed.sha256 !== expectedSha256 || observed.size !== bytes.length) {
      throw Object.assign(new Error("On-disk file digest differs from exported bytes"), { code: "DURABLE_VERIFY_FAILED" });
    }
    return { success: true, sha256: observed.sha256, bytes: observed.size, atomic: true };
  }

  /**
   * Publish complete bytes without replacing a concurrently created destination. Every stage reports its own typed
   * code with a fixed message that carries no path and no temporary name; behavior is otherwise unchanged (files
   * 0600, implicit parents 0700 and left in place on a later failure, publication by publishNew).
   *
   * Failure behavior is unchanged: any error, including one after the destination is already published, fails the operation.
   * A failure AFTER publication carries `published: true` and its own code (PUBLISHED_CLEANUP_FAILED when the private
   * temporary entry could not be removed, PUBLISHED_NOT_DURABLE when the parent directory could not be synced), so the caller
   * can say the file exists but was not confirmed; no success is ever reported for it. A cleanup error never masks a primary one.
   */
  async publishNewVerifiedFile(at, bytes) {
    const directory = path.dirname(at);
    const typed = typedPublishError;
    const stage = publishStageError;
    const temporary = path.join(directory, `.appmage-create-${randomUUID()}`);
    let handle = null;
    let primary = null;
    let published = false;
    try {
      try { handle = await open(temporary, "wx", 0o600); } catch (error) { throw stage(error, "create"); }
      try { await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null; } catch (error) { throw stage(error, "write"); }
      // an atomic no-replace publication; EEXIST also rejects symlinks.
      try { await publishNew(temporary, at); } catch (error) { throw stage(error, "publish"); }
      published = true;
    } catch (error) {
      primary = error;
    }
    if (handle) { try { await handle.close(); } catch { /* the primary failure is what counts */ } }
    let cleanupFailed = false;
    try { await unlink(temporary); } catch (error) { if (error?.code !== "ENOENT") cleanupFailed = true; }
    if (primary) throw primary;
    const afterPublish = code => Object.assign(typed(code), { published: true });
    if (cleanupFailed) throw afterPublish("PUBLISHED_CLEANUP_FAILED");
    try {
      await syncPublished(at);
    } catch { throw afterPublish("PUBLISHED_NOT_DURABLE"); }
  }

  // ---- chunked uploads: large content written piece by piece, published atomically at the end -------------
  get uploadSessions() { return this._uploadSessions || uploadSessions; }
  set uploadSessions(value) { this._uploadSessions = value; }

  @rpcMethod({ paths: { filePath: "write" }, permission: "files.readwrite", agent: false, risk: "local-write",
    description: "Open a chunked upload of a file in the home folder, on a disk the person plugged in, or that they chose in the save window, for content larger than one verified write (such as a long recording). Pieces go to a private temporary file; nothing appears under the final name until finishUpload. Fails with NO_SPACE when free disk space is short. keepPartial (home folder only) is for a recording: what was written is kept when a later write fails or the writer is gone (recoverUploads).",
    schema: z.object({
      filePath: z.string().min(1).max(4096),
      createOnly: z.boolean().optional(),
      maxBytes: z.number().int().positive().max(UPLOAD_MAX_BYTES).optional(),
      expectedBytes: z.number().int().nonnegative().max(UPLOAD_MAX_BYTES).optional(),
      keepPartial: z.boolean().optional()
    })
  })
  async beginUpload({ filePath, createOnly = true, maxBytes, expectedBytes = 0, keepPartial = false }, { identity } = {}) {
    const { user } = await this.getServices();
    return this.uploadSessions.begin({ home: user.home, resolved: this.resolvePathSecurely(user, filePath), appId: String(identity?.appId || ""), maxBytes, expectedBytes, createOnly, keepPartial });
  }

  @rpcMethod({ permission: "files.readwrite", agent: false, risk: "local-write",
    description: "Append the next piece (index 0, 1, 2, ... in order; base64, at most 4 MiB, with its SHA-256) to an open chunked upload.",
    schema: z.object({
      uploadId: z.string().uuid(),
      index: z.number().int().nonnegative(),
      contentBase64: z.string().min(1).max(6 * 1024 * 1024),
      chunkSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/u)
    })
  })
  async appendUpload({ uploadId, index, contentBase64, chunkSha256 }, { identity } = {}) {
    return this.uploadSessions.append({ uploadId, appId: String(identity?.appId || ""), index, contentBase64, chunkSha256 });
  }

  @rpcMethod({ paths: { filePath: "write" }, permission: "files.readwrite", agent: false, risk: "local-write",
    description: "Finish a chunked upload: flush it, publish it atomically under its name (or the given filePath; a create-only upload never replaces anything) and read its SHA-256 back from disk. FILE_CHANGED: the file to replace was changed since the upload began. On FILE_EXISTS, FILE_CHANGED and OTHER_DISK the upload stays open so it can be finished under another name or aborted.",
    schema: z.object({
      uploadId: z.string().uuid(),
      filePath: z.string().min(1).max(4096).optional(),
      expectedBytes: z.number().int().positive().max(UPLOAD_MAX_BYTES).optional(),
      expectedSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/u).optional()
    })
  })
  async finishUpload({ uploadId, filePath, expectedBytes, expectedSha256 }, { identity } = {}) {
    const { user } = await this.getServices();
    return this.uploadSessions.finish({ uploadId, appId: String(identity?.appId || ""), resolved: filePath ? this.resolvePathSecurely(user, filePath) : null, expectedBytes, expectedSha256 });
  }

  @rpcMethod({ permission: "files.readwrite", agent: false, risk: "local-write",
    description: "Abort a chunked upload and remove its temporary file. Nothing is published, except with keep on a keepPartial upload: then what was written is, and recoverUploads names it.",
    schema: z.object({ uploadId: z.string().uuid(), keep: z.boolean().optional() })
  })
  async abortUpload({ uploadId, keep = false }, { identity } = {}) {
    return this.uploadSessions.abort({ uploadId, keep, appId: String(identity?.appId || "") });
  }

  @rpcMethod({ permission: "files.readwrite", agent: false, risk: "local-write",
    description: "Publish this app's uploads with keepPartial whose writer is gone (a crash, a closed window) and return the files made from them since the last call.",
    schema: z.object({}).optional()
  })
  async recoverUploads(_payload = {}, { identity } = {}) {
    const { user } = await this.getServices();
    return { files: await this.uploadSessions.recover({ home: user.home, appId: String(identity?.appId || "") }) };
  }

  @rpcMethod({ intents: ["make the file readable only for me", "nobody else may read this file", "allow others to read the file", "make the script executable"], paths: { filePath: "write" }, permission: "files.readwrite", check: "FileManagerRpc.getFileMetadata",
    description: "Change the ordinary permission bits (chmod, three octal digits such as 644) of a regular file or folder. Special bits are refused, a symlink is never followed, and the mode is applied to the exact inode that was opened.",
    schema: z.object({
      filePath: z.string(),
      mode: z.string().max(8)
    })
  })
  async changePermissions({ filePath, mode }) {
    // strict, typed validation first: only ordinary permission bits, written as three octal digits (a leading zero is allowed)
    const text = typeof mode === "string" ? mode : "";
    if (!/^0?[0-7]{3}$/u.test(text)) {
      if (/^[0-7]{4}$/u.test(text) && text[0] !== "0") throw Object.assign(new Error("Setuid, setgid and sticky bits are not supported"), { code: "SPECIAL_BITS_NOT_SUPPORTED" });
      throw Object.assign(new Error("The mode must be three octal digits such as 644"), { code: "INVALID_MODE" });
    }
    const value = parseInt(text, 8);
    const { user } = await this.getServices();
    return usingPlaces((places) => this.applyMode(places, this.resolvePathSecurely(user, filePath), value));
  }

  async applyMode(places, resolved, value) {
    // One open of the leaf itself (O_PATH | O_NOFOLLOW, Linux): it needs no read permission, so an owner can recover an entry whose
    // mode is 000 or write-only, and a symlink leaf is opened as the link, never its target. Type and special bits are read from the
    // opened inode (fstat) and the change is made on that same inode through its /proc/self/fd name, so a leaf replaced after the
    // open cannot redirect it. (fchmod is not allowed on an O_PATH descriptor.)
    let handle;
    try {
      handle = await open((await places.entry(resolved)).at, O_PATH | constants.O_NOFOLLOW);
    } catch (error) {
      if (error?.code === "ENOENT") throw new Error(`Path does not exist: ${resolved}`);
      throw error;
    }
    try {
      const info = await handle.stat();
      if (info.isSymbolicLink()) throw Object.assign(new Error("A symbolic link is not changed; its target is left alone"), { code: "SYMLINK_NOT_SUPPORTED" });
      if (!info.isFile() && !info.isDirectory()) throw Object.assign(new Error("Only a regular file or a folder can be changed"), { code: "NOT_A_REGULAR_ENTRY" });
      // an inode that already carries setuid, setgid or sticky is not changed either: chmod to an ordinary mode would silently erase them
      if ((info.mode & 0o7000) !== 0) throw Object.assign(new Error("This entry has setuid, setgid or sticky bits; Files does not change its permissions"), { code: "SPECIAL_BITS_NOT_SUPPORTED" });
      if (this.permissionBeforeChange) await this.permissionBeforeChange(resolved);
      await chmod(`/proc/self/fd/${handle.fd}`, value);
      return { success: true, mode: ((await handle.stat()).mode & 0o777).toString(8).padStart(3, "0") };
    } finally {
      await handle.close();
    }
  }

  /**
   * Run bsdtar as an OWNED child of this session (no shell, no unit): completion is its real exit, and the cancel hook
   * resolves only after that exact child has confirmed its exit. A cancellation latch is set first, so nothing is
   * published after a cancel even if the exit races a result.
   */
  async runArchiveTool(task, args, { monitor = null, expectedUid = null, uses = {}, holder = confinedTool } = {}) {
    const latch = { cancelled: false };
    const tool = runOwnedTool({ ...holder(this.archiveTool || "bsdtar", args, uses), expectedUid, monitor, deadlineMs: this.archiveDeadlineMs || 10 * 60_000, termWaitMs: this.archiveTermWaitMs || 5000 });
    task.onCancel = async () => { latch.cancelled = true; await tool.stop("cancelled"); };
    const outcome = await tool.done;
    if (latch.cancelled || outcome.stopReason === "cancelled") throw Object.assign(new Error("Operation cancelled by user"), { code: "CANCELLED" });
    if (outcome.stopReason) throw Object.assign(new Error(`The archive tool was stopped (${outcome.stopReason})`), { code: outcome.stopReason === "deadline" ? "DEADLINE_EXCEEDED" : outcome.stopReason });
    if (outcome.spawnError) throw Object.assign(new Error(`The archive tool could not start (${outcome.spawnError.code || "error"})`), { code: "ARCHIVE_TOOL_UNAVAILABLE" });
    if (outcome.code !== 0) throw Object.assign(new Error(outcome.stderr || `The archive tool exited with code ${outcome.code}`), { code: "ARCHIVE_TOOL_FAILED" });
    return { latch };
  }

  @rpcMethod({ loses: { onConflict: "replace" }, paths: { "paths[]": "read-tree", archivePath: "write" }, permission: "files.readwrite",
    description: "Compress files or directories into a NEW archive. Never replaces an existing archive unless onConflict is replace; the archive is written under a hidden temporary name by an owned bsdtar process and published atomically after its confirmed exit.",
    schema: z.object({
      paths: z.array(z.string()).min(1).max(512),
      archivePath: z.string(),
      format: z.enum(["zip", "tar.gz", "tar.xz"]),
      onConflict: z.enum(["refuse", "replace"]).optional().default("refuse")
    })
  })
  async compressPaths({ paths, archivePath, format, onConflict = "refuse" }) {
    const { taskRunner, user } = await this.getServices();
    const resolvedPaths = paths.map(p => this.resolvePathSecurely(user, p));
    const resolvedArchive = this.resolvePathSecurely(user, archivePath);
    const suffix = `.${format}`;
    if (!resolvedArchive.endsWith(suffix)) throw Object.assign(new Error(`The archive name must end with ${suffix}`), { code: "INVALID_ARCHIVE_NAME" });
    const commonParent = path.dirname(resolvedPaths[0]);
    if (resolvedPaths.some(item => path.dirname(item) !== commonParent)) throw Object.assign(new Error("All items must be in the same folder"), { code: "INVALID_ARGUMENT" });
    const places = new OpenPlaces(); // open until the archive is there
    try { return await this.compressInto(places, { taskRunner, user, resolvedPaths, resolvedArchive, commonParent, suffix, onConflict }); }
    catch (error) { await places.close(); throw error; }
  }

  async compressInto(places, { taskRunner, user, resolvedPaths, resolvedArchive, commonParent, suffix, onConflict }) {
    let inputEntries = 0;
    let inputBytes = 0;
    const uses = { files: [], read: [], list: [], write: [] };
    let from = null;
    for (const item of resolvedPaths) {
      const place = await places.entry(item).catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; });
      const pinned = place && await places.pin(place.at, { linkIsFine: true }).catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; });
      if (!pinned) throw Object.assign(new Error("A source path does not exist"), { code: "SOURCE_MISSING" });
      if (item === resolvedArchive) throw Object.assign(new Error("The archive cannot contain itself"), { code: "INVALID_ARGUMENT" });
      from ||= place.folder;
      if (place.folder !== from) throw Object.assign(new Error("All items must be in the same folder"), { code: "INVALID_ARGUMENT" });
      const info = await pinned.handle.stat();
      if (info.isDirectory()) uses.read.push(pinned.at); else if (info.isFile()) uses.files.push(pinned.at);
      const measured = await measureTree(place.at, { maxEntries: 200_000 - inputEntries, maxBytes: 20 * 1024 ** 3 - inputBytes });
      if (measured.exceeded) throw Object.assign(new Error("The selection is too large to archive in one operation"), { code: measured.exceeded });
      inputEntries += measured.entries;
      inputBytes += measured.bytes;
    }
    const target = await places.target(resolvedArchive);
    uses.list.push(from); uses.write.push(target.folder);

    const t = await serverText(this.appServer);
    const task = taskRunner.createTask("compress", t("Creating \"{name}\"", { name: path.basename(resolvedArchive) }), { onConflict });
    task.status = "running";
    taskRunner.broadcastTasks();

    const completion = (async () => {
      const label = path.basename(resolvedArchive);
      const temporary = `${target.folder}/.${randomUUID()}.part${suffix}`;
      let result = { path: label, state: "failed", code: "ARCHIVE_FAILED" };
      let cleanup = null;
      let end = null;
      try {
        const relatives = resolvedPaths.map(item => path.relative(commonParent, item));
        // option-shaped names are safe: argv array, and "--" ends option parsing before any member
        const { latch } = await this.runArchiveTool(task, ["-acf", temporary, "-C", from, "--", ...relatives], {
          uses,
          expectedUid: user.uid ?? null,
          monitor: async () => {
            try { return (await stat(temporary)).size > 20 * 1024 ** 3 ? "TOO_LARGE" : null; }
            catch (error) { if (error.code === "ENOENT") return null; throw error; }   // not created yet is fine; any other failure fails closed
          }
        });
        if (latch.cancelled) throw Object.assign(new Error("Operation cancelled by user"), { code: "CANCELLED" });
        // a fast tool can finish between two monitor passes: the output limit is checked once more before publication
        if ((await stat(temporary)).size > 20 * 1024 ** 3) throw Object.assign(new Error("The archive exceeds the size limit"), { code: "TOO_LARGE" });
        const { publishEntry } = await import("../helpers/file-entry-publication.js");
        const helperPath = process.env.APPMAGE_TEST_ENV === "1" ? process.env.APPMAGE_TEST_FILE_ENTRY_HELPER : undefined;
        if (this.archiveBeforeCommit) await this.archiveBeforeCommit("compress");
        // COMMIT BOUNDARY: synchronously, with no await between the check and the retirement. A cancel admitted before this
        // line has set the latch and prevents the commit; afterwards the hook is gone and cancel is not actionable.
        if (latch.cancelled) throw Object.assign(new Error("Operation cancelled by user"), { code: "CANCELLED" });
        task.onCancel = null;
        taskRunner.broadcastTasks();
        await (this.archivePublish || publishEntry)(temporary, target.at, { onConflict, ...(helperPath ? { helperPath } : {}) });
        const info = await lstat(target.at);
        result = { path: label, state: "created", code: null, bytes: info.size, entries: relatives.length };
        end = { status: "completed", progress: 100, message: fileOutcomeText(t, "compress", fileOutcome([result])) };
      } catch (error) {
        try { await rm(temporary, { force: true }); } catch (cleanupError) { cleanup = { ok: false, code: cleanupError.code || "CLEANUP_FAILED" }; }
        result = { path: label, state: error.code === "CANCELLED" ? "cancelled" : "failed", code: error.code || "ARCHIVE_FAILED" };
        if (error.code === "CANCELLED") { task.message = "Operation cancelled by user"; }
        else { task.onCancel = null; const error = fileOutcomeText(t, "compress", fileOutcome([result])); end = { status: "failed", error, message: error }; }
      }
      await places.close().catch((error) => this.log.warn("An archive task could not close a folder", { code: error.code }));
      if (cleanup) result.cleanup = cleanup;
      task.metadata = { ...(task.metadata || {}), results: [result] };
      endArchiveTask(task, end);
      task.endTime = Date.now();
      taskRunner.updateTask(task, {});
      taskRunner.broadcastTasks();
      return task;
    })();
    taskRunner.transferCompletions?.set?.(task.id, completion);

    return { success: true, taskId: task.id, archivePath: resolvedArchive, onConflict };
  }

  @rpcMethod({ loses: { onConflict: "replace" }, paths: { archivePath: "read", targetPath: "write-into" }, permission: "files.readwrite",
    intents: ["unzip the file", "extract the archive", "unpack the zip"],
    description: "Extract an archive into a folder. An owned bsdtar process extracts into a hidden staging folder; after its confirmed exit every top-level entry is published with the conflict policy and reports its own result. For a name that is there already: refuse (default, that entry fails), replace, keep-both (the new one gets a number) or skip.",
    schema: z.object({
      archivePath: z.string(),
      targetPath: z.string(),
      onConflict: z.enum(["refuse", "replace", "keep-both", "skip"]).optional().default("refuse")
    })
  })
  async extractArchive({ archivePath, targetPath, onConflict = "refuse" }) {
    const { taskRunner, user } = await this.getServices();
    const resolvedArchive = this.resolvePathSecurely(user, archivePath);
    const resolvedTarget = this.resolvePathSecurely(user, targetPath);
    const places = new OpenPlaces(); // open until everything is extracted
    try { return await this.extractInto(places, { taskRunner, user, resolvedArchive, resolvedTarget, onConflict }); }
    catch (error) { await places.close(); throw error; }
  }

  async extractInto(places, { taskRunner, user, resolvedArchive, resolvedTarget, onConflict }) {
    const archive = await places.file(resolvedArchive).catch((error) => { throw error.code?.startsWith("PLACE_") ? error : Object.assign(new Error("The archive does not exist"), { code: "SOURCE_MISSING" }); });
    const target = await places.folder(resolvedTarget, { make: {} }).catch((error) => { throw ["ENOTDIR", "EEXIST"].includes(error.code) ? Object.assign(new Error("The target is not a folder"), { code: "INVALID_ARGUMENT" }) : error; });

    const t = await serverText(this.appServer);
    const task = taskRunner.createTask("extract", t("Extracting \"{name}\"", { name: path.basename(resolvedArchive) }), { onConflict });
    task.status = "running";
    taskRunner.broadcastTasks();

    const completion = (async () => {
      const stage = `${target.at}/.appmage-extract-${randomUUID()}.part`;
      const results = [];
      let cleanup = null;
      let end = null;
      try {
        await mkdir(stage, { mode: 0o700 });
        const { at } = await places.pin(stage); // the one just made, whatever gets its name later
        const inside = `${at}/.`;
        // work limits are enforced on what is actually being written, never on parsed listing text
        const { latch } = await this.runArchiveTool(task, ["-xf", archive.at, "--no-same-owner", "-C", at], {
          uses: { files: [archive.at], write: [at] }, holder: secludedTool, // it sets modes and times by name at the end
          expectedUid: user.uid ?? null,
          monitor: async () => {
            const measured = await measureTree(inside, this.archiveLimits || { maxEntries: 200_000, maxBytes: 20 * 1024 ** 3 });
            return measured.exceeded || null;
          }
        });
        if (latch.cancelled) throw Object.assign(new Error("Operation cancelled by user"), { code: "CANCELLED" });
        // the work limits are checked once more on the finished output, because a fast tool can finish between monitor passes
        const finalMeasure = await measureTree(inside, this.archiveLimits || { maxEntries: 200_000, maxBytes: 20 * 1024 ** 3 });
        if (finalMeasure.exceeded) throw Object.assign(new Error("The archive exceeds the extraction limits"), { code: finalMeasure.exceeded });
        const entries = await readdir(inside, { withFileTypes: true }), top = entries.map(({ name }) => name).sort();
        const folders = new Set(entries.filter((entry) => entry.isDirectory()).map(({ name }) => name));
        if (top.length > 256) throw Object.assign(new Error("The archive has more than 256 top-level entries"), { code: "TOO_MANY_ENTRIES" });
        const { publishEntry } = await import("../helpers/file-entry-publication.js");
        const helperPath = process.env.APPMAGE_TEST_ENV === "1" ? process.env.APPMAGE_TEST_FILE_ENTRY_HELPER : undefined;
        if (this.archiveBeforeCommit) await this.archiveBeforeCommit("extract");
        // COMMIT BOUNDARY: one synchronous check-and-retire before the first publication. Every publication below belongs to
        // the commit phase, so a later cancel is reported as not actionable instead of being acknowledged while entries land.
        if (latch.cancelled) throw Object.assign(new Error("Operation cancelled by user"), { code: "CANCELLED" });
        task.onCancel = null;
        taskRunner.broadcastTasks();
        await withRenames(places, async (renames) => {
          const publish = (name, as) => (this.archivePublish || publishEntry)(`${at}/${name}`, `${target.at}/${as}`, { onConflict: onConflict === "replace" ? "replace" : "refuse", renames, ...(helperPath ? { helperPath } : {}) });
          for (const name of top) {
            for (let number = 1; ; number += 1) {
              const as = numbered(name, number, folders.has(name));
              try {
                await publish(name, as);
                results.push({ path: name, state: "extracted", code: null, ...(as === name ? {} : { as }) });
              } catch (error) {
                if (error.code === "TARGET_EXISTS" && onConflict === "keep-both" && number < 99) continue;
                if (error.code === "TARGET_EXISTS" && onConflict === "skip") results.push({ path: name, state: "skipped", code: null });
                else results.push({ path: name, state: "failed", code: error.code || "PUBLISH_FAILED" });
              }
              break;
            }
          }
        });
        const failed = results.filter(item => !["extracted", "skipped"].includes(item.state)), said = fileOutcomeText(t, "extract", fileOutcome(results.filter(item => item.state !== "skipped")));
        if (!results.length) end = { status: "failed", error: t("The archive lists no entries") };
        else if (failed.length) end = { status: failed.every(item => item.state === "cancelled") ? "cancelled" : "failed", error: said };
        else end = { status: "completed", progress: 100, message: said };
        end.message ||= end.error;
      } catch (error) {
        const state = error.code === "CANCELLED" ? "cancelled" : "failed";
        results.length = 0;
        results.push({ path: path.basename(resolvedArchive), state, code: error.code || "ARCHIVE_FAILED" });
        // a cancelled task keeps its status for the service's cancel transition (setting it here races cancelTask)
        if (state === "cancelled") { task.message = "Operation cancelled by user"; }
        else { task.onCancel = null; const error = `${t("The archive could not be extracted")}. ${t("The reason: {reason}.", { reason: fileReason(t, results[0].code) })}`; end = { status: "failed", error, message: error }; }
      } finally {
        try { await removeTree(stage, { force: true }); } catch (error) { cleanup = { ok: false, code: error.code || "CLEANUP_FAILED" }; }
        await places.close().catch((error) => this.log.warn("An archive task could not close a folder", { code: error.code }));
      }
      if (cleanup && results.length) results[results.length - 1].cleanup = cleanup;
      // never slice the results: more than 256 entries failed the task above instead of being cut off here
      task.metadata = { ...(task.metadata || {}), results };
      endArchiveTask(task, end);
      task.endTime = Date.now();
      taskRunner.updateTask(task, {});
      taskRunner.broadcastTasks();
      return task;
    })();
    taskRunner.transferCompletions?.set?.(task.id, completion);

    return { success: true, taskId: task.id, onConflict };
  }

  // --- Streaming & Fast Native Search ---

  @rpcMethod({ risk: "read", paths: { directoryPath: "read" }, permission: "files.read",
    description: "Admit a bounded native search for plain text (in a name search, * stands for any characters) on this event connection. Read search status for completion; admission is not success.",
    schema: z.object({
      searchId: z.string().regex(/^search-[a-zA-Z0-9-]{1,100}$/u),
      query: z.string().min(1).max(512).refine(value => !value.includes("\0")),
      directoryPath: z.string().min(1).max(4096).refine(value => !value.includes("\0")),
      searchContent: z.boolean(),
      recursive: z.boolean().optional().default(true),
      filters: z.object({
        extension: z.string().regex(/^[a-zA-Z0-9]{1,24}$/u).optional()
      }).strict().optional()
    }).strict()
  })
  async searchFiles({ searchId, query, directoryPath, searchContent, recursive = true, filters = {} }, context = {}) {
    const { user } = await this.getServices();
    const resolvedDir = this.resolvePathSecurely(user, directoryPath);
    // A search in Files is the person's own; the Assistant's and an installed app's leave private stores out.
    const byPerson = Boolean(context?.identity) && trustOf(context.identity) === SYSTEM_TRUST && !currentActor() && !actorFrom(context.actor);
    return fileSearchSession(this.appServer, this.socket).start({ searchId, query, directoryPath: resolvedDir, searchContent, recursive, filters, byPerson });
  }

  @rpcMethod({ permission: "files.read",
    description: "Cancel active search subprocess.",
    schema: z.object({
      searchId: z.string().regex(/^search-[a-zA-Z0-9-]{1,100}$/u)
    }).strict()
  })
  async cancelSearch({ searchId }) {
    return fileSearchSession(this.appServer, this.socket).cancel(searchId);
  }

  @rpcMethod({ risk: "read", permission: "files.read",
    description: "Read one exact connection-owned search's terminal status and a bounded result page. File contents require explicit includeContent.",
    schema: z.object({
      searchId: z.string().regex(/^search-[a-zA-Z0-9-]{1,100}$/u),
      offset: z.number().int().min(0).max(500).optional().default(0),
      limit: z.number().int().min(0).max(10).optional().default(0),
      includeContent: z.boolean().optional().default(false)
    }).strict()
  })
  async getSearchStatus({ searchId, ...options }) {
    return fileSearchSession(this.appServer, this.socket).read(searchId, options);
  }

  @rpcMethod({ paths: { directoryPath: "read" }, permission: "files.read", risk: "read",
    description: "Free and total space of the disk a folder is on, measured now. Both are null when the disk does not say (some cloud drives).",
    schema: z.object({ directoryPath: z.string().min(1).max(4096) }).strict()
  })
  async getFreeSpace({ directoryPath }) {
    const { user } = await this.getServices();
    const resolved = this.resolvePathSecurely(user, directoryPath);
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, SPACE_TIMEOUT_MS, null); });
    const space = await Promise.race([usingPlaces(async (places) => freeSpaceAt((await places.folder(resolved)).at)).catch(() => null), late]).finally(() => clearTimeout(timer));
    const known = space && space.totalBytes > 0 && space.totalBytes < UNKNOWN_SIZE;
    return { availableBytes: known ? space.availableBytes : null, totalBytes: known ? space.totalBytes : null };
  }

  // --- Directory Watching ---

  @rpcMethod({ risk: "read", paths: { directoryPath: "read" }, permission: "files.read",
    description: "Start watching active directory changes.",
    schema: z.object({
      directoryPath: z.string()
    })
  })
  async watchDirectory({ directoryPath }) {
    const { fileManager, user } = await this.getServices();
    const resolved = this.resolvePathSecurely(user, directoryPath);
    
    if (forAnApp()) {
      const places = new OpenPlaces();
      try { await fileManager.watchDirectory(this.socket?.id, resolved, { pinned: { places, at: (await places.folder(resolved)).at } }); }
      catch (error) { await places.close(); throw error; }
    } else {
      await this.openOwnTrash(user, resolved);
      await fileManager.watchDirectory(this.socket?.id, resolved);
    }
    this.setupDisconnectListener(this.socket, fileManager);
    return { success: true };
  }

  @rpcMethod({ paths: { directoryPath: "read" }, permission: "files.read",
    risk: "read",
    description: "Stop watching active directory changes.",
    schema: z.object({
      directoryPath: z.string()
    })
  })
  async unwatchDirectory({ directoryPath }) {
    const { fileManager, user } = await this.getServices();
    const resolved = this.resolvePathSecurely(user, directoryPath);
    fileManager.unwatchDirectory(this.socket?.id, resolved);
    return { success: true };
  }

  @rpcMethod({ loses: { onConflict: "replace" }, paths: { "sourcePaths[]": "read-tree, write-tree if isMove", "replacePaths[]": "read-tree, write-tree if isMove", targetDirectory: "write, named sourcePaths[]" }, permission: "files.readwrite", check: "FileManagerRpc.listDirectory",
    description: "Copy or move files/directories in the background. Never replaces an existing entry unless onConflict is replace; each source ends with its own result on the task.",
    schema: z.object({
      sourcePaths: z.array(z.string()).min(1).max(5000),
      targetDirectory: z.string(),
      isMove: z.boolean().optional().default(false),
      onConflict: z.enum(["refuse", "replace"]).optional().default("refuse"),
      replacePaths: z.array(z.string()).max(5000).optional().default([]).describe("With onConflict replace: only these sourcePaths, which the person agreed to, may replace an existing item; every other one is refused when its name exists")
    })
  })
  async copyOrMove({ sourcePaths, targetDirectory, isMove = false, onConflict = "refuse", replacePaths = [] }) {
    const { taskRunner, user } = await this.getServices();
    const resolvedSources = sourcePaths.map(p => this.resolvePathSecurely(user, p));
    const resolvedTarget = this.resolvePathSecurely(user, targetDirectory);
    // Whatever may replace something says so in onConflict, which is what the permission question looks at.
    if (replacePaths.length && onConflict !== "replace") throw Object.assign(new Error("replacePaths needs onConflict: replace"), { code: "INVALID_ARGUMENT" });
    const result = await taskRunner.runCopyOrMoveTask(resolvedSources, resolvedTarget, isMove, { onConflict: replacePaths.length ? "refuse" : onConflict, replacePaths: replacePaths.map(p => this.resolvePathSecurely(user, p)) });
    // What was cut leaves the clipboard once it has really been moved. A quick move is over before the service answers.
    const ended = isMove && taskRunner.transferCompletion(result.taskId);
    if (isMove) void this.appServer.getService("ClipboardService").then(clipboard => clipboard.cutPasted(resolvedSources, resolvedTarget, ended))
      .catch(error => this.log?.warn?.("The clipboard could not be cleared after a move", { code: error?.code, error: error?.message }));
    return { success: true, taskId: result.taskId, onConflict };
  }

  @rpcMethod({ paths: { "paths[]": "write-tree" }, permission: "files.readwrite", evidence: "result",
    description: "Move one or multiple paths to the Trash. An item on another disk is copied there by a background task: it is `pending` with a taskId until that task ends.",
    schema: z.object({
      paths: z.array(z.string())
    })
  })
  async trashPaths({ paths }) {
    const { user, fileManager, taskRunner } = await this.getServices();
    const resolvedPaths = paths.map(p => this.resolvePathSecurely(user, p));
    this.refuseProtectedRemoval(user, fileManager, resolvedPaths);
    const { results, taskId } = await trashAll(user.home, resolvedPaths, { named: true, taskRunner });
    return { success: results.every(item => item.trashed || item.pending), results, ...(taskId ? { taskId } : {}) };
  }

  @rpcMethod({ loses: { onConflict: "replace" }, paths: { "paths[]": "write, from trash" }, permission: "files.readwrite", evidence: "result",
    description: "Restore one or multiple paths from the Trash to their original locations. Never replaces an existing entry unless onConflict is replace; each path reports its own outcome. An item from another disk goes back by a background task: it is `pending` with a taskId.",
    schema: z.object({
      paths: z.array(z.string()),
      onConflict: z.enum(["refuse", "replace"]).optional().default("refuse")
    })
  })
  async restorePaths({ paths, onConflict = "refuse" }, { identity } = {}) {
    return usingPlaces((places) => withRenames(places, (renames) => this.restoreAll(places, renames, { paths, onConflict, identity })));
  }

  /** For an installed app: where a restored item goes is written in the Trash, so the app must be allowed to write there. */
  async allowedDestination(identity, file, run) {
    if (!forAnApp()) return run();
    const answer = await permissionGate.authorize(identity, { metadata: { permission: "files.readwrite", paths: { to: "write" } } }, { to: file });
    if (!answer.ok) throw Object.assign(new Error("This app may not write to the item's original folder"), { code: "PLACE_NOT_APPROVED" });
    return withApprovedPlaces(answer.places, run);
  }

  async restoreAll(places, renames, { paths, onConflict, identity }) {
    const { user, taskRunner } = await this.getServices();
    const trashFilesDir = path.join(user.home, ".local/share/Trash/files");
    const trashInfoDir = path.join(user.home, ".local/share/Trash/info");

    const infos = (await places.ownFolder(trashInfoDir, { make: {} })).at;
    const results = [];
    for (const p of paths) {
      const resolved = this.resolvePathSecurely(user, p);
      // exactly one level inside the Trash files folder: a prefix match is not containment
      if (path.dirname(resolved) !== trashFilesDir) {
        results.push({ path: resolved, restored: false, code: "NOT_IN_TRASH" });
        continue;
      }
      const from = await places.entry(resolved).catch((error) => { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; });
      if (!from || !(await lstat(from.at).catch(() => null))) {
        results.push({ path: resolved, restored: false, code: "SOURCE_MISSING" });
        continue;
      }

      const base = path.basename(resolved);
      const infoPath = `${infos}/${base}.trashinfo`;
      // metadata that is unreadable or not absolute never silently turns into a different destination
      const { hadNote: hadInfo, place: originalPath } = await wayBack(infos, base, user.home);
      if (!originalPath) {
        results.push({ path: resolved, restored: false, code: "TRASH_METADATA_INVALID" });
        continue;
      }

      try {
        const to = await this.allowedDestination(identity, originalPath, () => places.entry(originalPath, { make: {} }));
        // Back to another disk is a copy that can take long: a background task, checked before the Trash gives the item up.
        if (!forAnApp() && (await lstat(from.at)).dev !== (await stat(to.folder)).dev) {
          const { taskId } = await taskRunner.runCopyOrMoveTask([resolved], path.dirname(originalPath), true, { onConflict, names: new Map([[resolved, path.basename(originalPath)]]),
            onResults: async ([result]) => { if (hadInfo && ["moved", "moved-not-confirmed"].includes(result?.state)) await this.dropTrashInfo(user.home, base); } });
          results.push({ path: resolved, restored: false, pending: true, taskId, restoredTo: originalPath });
          continue;
        }
        const moved = await moveEntry(from.at, to.at, { onConflict, renames });
        if (hadInfo) await unlink(infoPath).catch(() => {});
        results.push({ path: resolved, restored: true, restoredTo: originalPath, replaced: moved.replaced });
      } catch (error) {
        results.push({ path: resolved, restored: false, code: error.code || "RESTORE_FAILED", message: error.message, restoredTo: originalPath });
      }
    }

    return { success: results.every(item => item.restored || item.pending), results };
  }

  /** The note of an item that left the Trash. */
  async dropTrashInfo(home, name) {
    await usingPlaces(async (places) => {
      const infos = await places.ownFolder(path.join(home, ".local/share/Trash/info"));
      await unlink(`${infos.at}/${name}.trashinfo`).catch(() => {});
    });
  }

  @rpcMethod({ permission: "system-only", evidence: "result",
    intents: ["empty the trash", "empty the bin"],
    description: "Permanently empty all items in the Trash.",
    schema: z.object({}).optional()
  })
  async emptyTrash() {
    const { user } = await this.getServices();
    const trashFilesDir = path.join(user.home, ".local/share/Trash/files");
    const trashInfoDir = path.join(user.home, ".local/share/Trash/info");

    if (await fileExistsSafe(trashFilesDir)) {
      await rm(trashFilesDir, { recursive: true, force: true });
      await mkdir(trashFilesDir, { recursive: true });
    }
    if (await fileExistsSafe(trashInfoDir)) {
      await rm(trashInfoDir, { recursive: true, force: true });
      await mkdir(trashInfoDir, { recursive: true });
    }

    return { success: true };
  }

  setupDisconnectListener(socket, fileManager) {
    if (!socket || socket._fileManagerCleanupRegistered) return;
    socket._fileManagerCleanupRegistered = true;
    socket.on("disconnect", () => {
      this.log.info(`FileManagerRpc: Socket ${socket.id} disconnected. Cleaning up watchers.`);
      fileManager.unwatchAllForClient(socket.id);
    });
  }
}
