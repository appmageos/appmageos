import { BaseRpc, rpcMethod, writeAtomic, z, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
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
  open,
  link
} from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
// Linux O_PATH (asm-generic value); node and bun do not export it in fs.constants
const O_PATH = 0o10000000;
import { moveEntry, runOwnedTool, measureTree } from "../services/FileManagerService.js";
import { fileSearchSession } from "../helpers/file-search-session.js";
import { moveToTrash } from "../helpers/trash.js";
import { confinedTool, secludedTool } from "../helpers/confined-tool.js";
import { OpenPlaces, forChild, openFile, placeChanged, removeTree, usingPlaces } from "../helpers/open-places.js";
import { forAnApp, withApprovedPlaces } from "../permissions/ApprovedPlaces.js";
import { actorFrom, currentActor } from "../helpers/agent-actor.js";
import { permissionGate, trustOf, SYSTEM_TRUST, appDataFolder } from "../permissions/PermissionGate.js";
import { createFilePicker } from "../permissions/FilePicker.js";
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

/** Gives an archive task its end. Its results are written before this: who sees that a task has ended may read them. */
function endArchiveTask(task, end) {
  if (end && task.status !== "cancelled") Object.assign(task, end);
}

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
    if (!inputPath) throw new Error("Path is required");
    // A relative path is in the person's home: "Documents/AppMageTest" was made at
    // /Documents/AppMageTest, the service's own working folder (2026-12-08 run 041554,
    // g.files.mkdir2: ENOENT, then the folder was made in the wrong place).
    return path.resolve(user.home, String(inputPath).replace(/^~(?=$|\/)/u, user.home));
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
    const [drives, inventory] = await Promise.all([
      Promise.resolve(this.appServer.getService("StorageAccountService")).then(service => service.listDrives()).catch(() => []),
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
      return device.removable || device.hotplug || normalized.startsWith("/media/") || normalized.startsWith("/run/media/") || normalized.startsWith("/mnt/") || !normalized.startsWith("/var/");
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

    const mountedDriveCandidates = (Array.isArray(inventory?.devices) ? inventory.devices : []).flatMap(device =>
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
          icon: device.removable || device.hotplug ? "usb-drive" : "device-hdd",
          kind: device.removable || device.hotplug ? "removable" : "mounted",
          available
        };
      })
    );

    return { places, cloudDrives, mountedDrives };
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
    const canonical = await Promise.all(paths.map(async input => {
      const resolved = this.resolvePathSecurely(user, input);
      if (mode === "save-file") {
        const name = path.basename(resolved);
        if (!name || name === "." || name === ".." || name.includes("\0")) throw new Error("Choose a valid file name.");
        const parent = await realpath(path.dirname(resolved));
        const st = await stat(parent);
        if (!st.isDirectory()) throw new Error("The save location is not a directory.");
        await access(parent, constants.W_OK | constants.X_OK);
        return path.join(parent, name);
      }
      const real = await realpath(resolved);
      const st = await stat(real);
      if (mode === "open-folder" && !st.isDirectory()) throw new Error("Only folders can be selected here.");
      if (mode === "open-file" && !st.isFile()) throw new Error("Only files can be selected here.");
      await access(real, mode === "open-folder" ? constants.R_OK | constants.X_OK : constants.R_OK);
      return real;
    }));
    return { paths: canonical, path: canonical[0] };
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

    return usingPlaces((places) => this.listFolder(places, resolved, showHidden));
  }

  async listFolder(places, resolved, showHidden) {
    const folder = await places.folder(resolved).catch((error) => {
      if (["PLACE_CHANGED", "PLACE_NOT_APPROVED", "EACCES"].includes(error.code)) throw error;
      throw new Error(error.code === "ENOTDIR" ? `Path is not a directory: ${resolved}` : `Directory does not exist: ${resolved}`);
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

  @rpcMethod({ paths: { parentPath: "write" }, permission: "files.readwrite",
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
        await mkdir(target);
      } catch (error) {
        if (error.code === "EEXIST") throw new Error("Directory already exists");
        throw error;
      }
      if (process.getuid?.() === 0 && Number.isInteger(Number(user?.uid)) && Number.isInteger(Number(user?.gid))) {
        await lchown(target, Number(user.uid), Number(user.gid)).catch(() => {});
      }
      return { success: true, path: path.join(parent, name) };
    });
  }

  @rpcMethod({ paths: { parentPath: "write" }, permission: "files.readwrite",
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
        await (await open(target, "wx")).close();
      } catch (error) {
        if (error.code === "EEXIST") throw new Error("File already exists");
        throw error;
      }
      if (process.getuid?.() === 0 && Number.isInteger(Number(user?.uid)) && Number.isInteger(Number(user?.gid))) {
        await lchown(target, Number(user.uid), Number(user.gid)).catch(() => {});
      }
      return { success: true, path: path.join(parent, name) };
    });
  }

  @rpcMethod({ paths: { sourcePath: "write-tree", targetPath: "write" }, permission: "files.readwrite", evidence: "result",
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
      if (error.code === "TARGET_EXISTS" || error.code === "SOURCE_MISSING" || error.code === "SAME_PATH"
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

    // Handle asynchronously via TaskRunner
    const task = taskRunner.createTask("delete", `Deleting ${paths.length} items...`);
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
          task.message = `Deleting: ${path.basename(target)}`;
          const label = path.basename(target);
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

        task.metadata = { ...(task.metadata || {}), results: results.slice(0, 256) };
        const bad = results.filter(item => item.state === "failed" || item.state === "cancelled");
        if (bad.length === 0) {
          task.status = "completed";
          task.message = "Deletion completed successfully";
        } else if (bad.every(item => item.state === "cancelled")) {
          task.status = "cancelled";
          task.message = "Operation cancelled by user";
        } else {
          task.status = "failed";
          task.error = `${bad.length} of ${results.length} items were not deleted (${bad[0].code})`;
          task.message = `Failed: ${task.error}`;
        }
        taskRunner.updateTask(task, {});
        taskRunner.broadcastTasks();
      } catch (err) {
        if (task.status !== "cancelled") {
          task.status = "failed";
          task.error = err.message;
          taskRunner.updateTask(task, {});
          taskRunner.broadcastTasks();
        }
      } finally { await places.close(); }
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
      throw new Error(`File not found: ${resolved}`);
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

  @rpcMethod({ destinations: { content: "none" }, paths: { filePath: "write" }, permission: "files.readwrite",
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
    return usingPlaces(async (places) => {
      const handle = await openFile((await places.target(resolved)).at, constants.O_WRONLY | constants.O_CREAT);
      try { await handle.truncate(0); await handle.writeFile(content, encoding); } finally { await handle.close(); }
      return { success: true };
    });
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

  @rpcMethod({ risk: "read", paths: { filePath: "read" }, permission: "files.read", description: "Read a bounded regular file's SHA-256 and size without returning private contents. A regular member of a supported archive (a virtual path) is hashed from its identity-checked private cache copy; links, folders, ambiguous and oversize members are refused.", schema: z.object({ filePath: z.string().min(1).max(4096) }) })
  async getFileDigest({ filePath }) {
    const { user, fileManager } = await this.getServices();
    return usingPlaces((places) => this.readDigest(places, fileManager, this.resolvePathSecurely(user, filePath)));
  }

  async readDigest(places, fileManager, resolved) {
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
    return this.hashFile((await places.target(resolved)).at);
  }

  @rpcMethod({ paths: { filePath: "write" }, permission: "files.readwrite", description: "Atomically write verified bounded base64 bytes as the current Unix user and check on-disk SHA-256. Optional createOnly rejects an existing destination without replacement; ordinary saves preserve existing mode.", schema: z.object({
    filePath: z.string().min(1).max(4096), contentBase64: z.string().min(1).max(11 * 1024 * 1024),
    expectedSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/u), createOnly: z.boolean().optional()
  }) })
  async writeFileVerified({ filePath, contentBase64, expectedSha256, createOnly = false }) {
    const { user } = await this.getServices();
    if (contentBase64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(contentBase64)) {
      throw Object.assign(new Error("File content must be canonical base64"), { code: "INVALID_BASE64" });
    }
    const bytes = Buffer.from(contentBase64, "base64");
    if (!bytes.length || bytes.length > 8 * 1024 * 1024 || bytes.toString("base64") !== contentBase64) {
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
   * 0600, implicit parents 0700 and left in place on a later failure, hard-link publication without a fallback).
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
      // link is an atomic no-replace publication; EEXIST also rejects symlinks.
      try { await link(temporary, at); } catch (error) { throw stage(error, "publish"); }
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
      const parent = await open(`${directory}/.`, "r");
      try { await parent.sync(); } finally { await parent.close(); }
    } catch { throw afterPublish("PUBLISHED_NOT_DURABLE"); }
  }

  // ---- chunked uploads: large content written piece by piece, published atomically at the end -------------
  get uploadSessions() { return this._uploadSessions || uploadSessions; }
  set uploadSessions(value) { this._uploadSessions = value; }

  @rpcMethod({ paths: { filePath: "write" }, permission: "files.readwrite", agent: false, risk: "local-write",
    description: "Open a chunked upload of a file inside your home folder, for content larger than one verified write (such as a long recording). Pieces go to a private temporary file; nothing appears under the final name until finishUpload. Fails with NO_SPACE when free disk space is short.",
    schema: z.object({
      filePath: z.string().min(1).max(4096),
      createOnly: z.boolean().optional(),
      maxBytes: z.number().int().positive().max(UPLOAD_MAX_BYTES).optional(),
      expectedBytes: z.number().int().nonnegative().max(UPLOAD_MAX_BYTES).optional()
    })
  })
  async beginUpload({ filePath, createOnly = true, maxBytes, expectedBytes = 0 }, { identity } = {}) {
    const { user } = await this.getServices();
    return this.uploadSessions.begin({ home: user.home, resolved: this.resolvePathSecurely(user, filePath), appId: String(identity?.appId || ""), maxBytes, expectedBytes, createOnly });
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
    description: "Finish a chunked upload: flush it, publish it atomically under its name (or the given filePath; a create-only upload never replaces anything) and read its SHA-256 back from disk. On FILE_EXISTS the upload stays open so it can be finished under another name or aborted.",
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
    description: "Abort a chunked upload and remove its temporary file. Nothing is published.",
    schema: z.object({ uploadId: z.string().uuid() })
  })
  async abortUpload({ uploadId }, { identity } = {}) {
    return this.uploadSessions.abort({ uploadId, appId: String(identity?.appId || "") });
  }

  @rpcMethod({ paths: { filePath: "write" }, permission: "files.readwrite", check: "FileManagerRpc.getFileMetadata",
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

  @rpcMethod({ paths: { "paths[]": "read-tree", archivePath: "write" }, permission: "files.readwrite",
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

    const task = taskRunner.createTask("compress", `Archiving to ${path.basename(resolvedArchive)}...`, { onConflict });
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
        end = { status: "completed", progress: 100, message: "Archive created successfully" };
      } catch (error) {
        try { await rm(temporary, { force: true }); } catch (cleanupError) { cleanup = { ok: false, code: cleanupError.code || "CLEANUP_FAILED" }; }
        result = { path: label, state: error.code === "CANCELLED" ? "cancelled" : "failed", code: error.code || "ARCHIVE_FAILED" };
        if (error.code === "CANCELLED") { task.message = "Operation cancelled by user"; }
        else { task.onCancel = null; const error = `The archive was not created (${result.code})`; end = { status: "failed", error, message: `Failed: ${error}` }; }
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

  @rpcMethod({ paths: { archivePath: "read", targetPath: "write" }, permission: "files.readwrite",
    description: "Extract an archive into a folder. An owned bsdtar process extracts into a hidden staging folder; after its confirmed exit every top-level entry is published with the conflict policy (refuse by default) and reports its own result.",
    schema: z.object({
      archivePath: z.string(),
      targetPath: z.string(),
      onConflict: z.enum(["refuse", "replace"]).optional().default("refuse")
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

    const task = taskRunner.createTask("extract", `Extracting ${path.basename(resolvedArchive)}...`, { onConflict });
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
        const top = (await readdir(inside)).sort();
        if (top.length > 256) throw Object.assign(new Error("The archive has more than 256 top-level entries"), { code: "TOO_MANY_ENTRIES" });
        const { publishEntry } = await import("../helpers/file-entry-publication.js");
        const helperPath = process.env.APPMAGE_TEST_ENV === "1" ? process.env.APPMAGE_TEST_FILE_ENTRY_HELPER : undefined;
        if (this.archiveBeforeCommit) await this.archiveBeforeCommit("extract");
        // COMMIT BOUNDARY: one synchronous check-and-retire before the first publication. Every publication below belongs to
        // the commit phase, so a later cancel is reported as not actionable instead of being acknowledged while entries land.
        if (latch.cancelled) throw Object.assign(new Error("Operation cancelled by user"), { code: "CANCELLED" });
        task.onCancel = null;
        taskRunner.broadcastTasks();
        for (const name of top) {
          try {
            await (this.archivePublish || publishEntry)(`${at}/${name}`, `${target.at}/${name}`, { onConflict, ...(helperPath ? { helperPath } : {}) });
            results.push({ path: name, state: "extracted", code: null });
          } catch (error) {
            results.push({ path: name, state: "failed", code: error.code || "PUBLISH_FAILED" });
          }
        }
        const failed = results.filter(item => item.state !== "extracted");
        if (!results.length) end = { status: "failed", error: "The archive contained no entries" };
        else if (failed.length) end = { status: failed.every(item => item.state === "cancelled") ? "cancelled" : "failed", error: `${failed.length} of ${results.length} entries were not extracted (${failed[0].code})` };
        else end = { status: "completed", progress: 100, message: "Archive extracted successfully" };
        end.message ||= `Failed: ${end.error}`;
      } catch (error) {
        const state = error.code === "CANCELLED" ? "cancelled" : "failed";
        results.length = 0;
        results.push({ path: path.basename(resolvedArchive), state, code: error.code || "ARCHIVE_FAILED" });
        // a cancelled task keeps its status for the service's cancel transition (setting it here races cancelTask)
        if (state === "cancelled") { task.message = "Operation cancelled by user"; }
        else { task.onCancel = null; const error = `The archive was not extracted (${results[0].code})`; end = { status: "failed", error, message: `Failed: ${error}` }; }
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
    description: "Admit a bounded native regex search on this event connection. Read search status for completion; admission is not success.",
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
    return fileSearchSession(this.appServer, this.socket).status(searchId, options);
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
    } else await fileManager.watchDirectory(this.socket?.id, resolved);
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

  @rpcMethod({ paths: { "sourcePaths[]": "read-tree", targetDirectory: "write" }, permission: "files.readwrite", check: "FileManagerRpc.listDirectory",
    description: "Copy or move files/directories in the background. Never replaces an existing entry unless onConflict is replace; each source ends with its own result on the task.",
    schema: z.object({
      sourcePaths: z.array(z.string()).min(1).max(512),
      targetDirectory: z.string(),
      isMove: z.boolean().optional().default(false),
      onConflict: z.enum(["refuse", "replace"]).optional().default("refuse")
    })
  })
  async copyOrMove({ sourcePaths, targetDirectory, isMove = false, onConflict = "refuse" }) {
    const { taskRunner, user } = await this.getServices();
    const resolvedSources = sourcePaths.map(p => this.resolvePathSecurely(user, p));
    const resolvedTarget = this.resolvePathSecurely(user, targetDirectory);
    const result = await taskRunner.runCopyOrMoveTask(resolvedSources, resolvedTarget, isMove, { onConflict });
    return { success: true, taskId: result.taskId, onConflict };
  }

  @rpcMethod({ paths: { "paths[]": "write-tree" }, permission: "files.readwrite", evidence: "result",
    description: "Move one or multiple paths to the Trash.",
    schema: z.object({
      paths: z.array(z.string())
    })
  })
  async trashPaths({ paths }) {
    const { user, fileManager } = await this.getServices();
    const resolvedPaths = paths.map(p => this.resolvePathSecurely(user, p));
    this.refuseProtectedRemoval(user, fileManager, resolvedPaths);
    const results = [];
    for (const resolved of resolvedPaths) results.push(await moveToTrash(user.home, resolved, { named: true }));
    return { success: results.every(item => item.trashed), results };
  }

  @rpcMethod({ paths: { "paths[]": "write" }, permission: "files.readwrite", evidence: "result",
    description: "Restore one or multiple paths from the Trash to their original locations. Never replaces an existing entry unless onConflict is replace; each path reports its own outcome.",
    schema: z.object({
      paths: z.array(z.string()),
      onConflict: z.enum(["refuse", "replace"]).optional().default("refuse")
    })
  })
  async restorePaths({ paths, onConflict = "refuse" }, { identity } = {}) {
    return usingPlaces((places) => this.restoreAll(places, { paths, onConflict, identity }));
  }

  /** For an installed app: where a restored item goes is written in the Trash, so the app must be allowed to write there. */
  async allowedDestination(identity, file, run) {
    if (!forAnApp()) return run();
    const answer = await permissionGate.authorize(identity, { metadata: { permission: "files.readwrite", paths: { to: "write" } } }, { to: file });
    if (!answer.ok) throw Object.assign(new Error("This app may not write to the item's original folder"), { code: "PLACE_NOT_APPROVED" });
    return withApprovedPlaces(answer.places, run);
  }

  async restoreAll(places, { paths, onConflict, identity }) {
    const { user } = await this.getServices();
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
      let originalPath = "";
      let hadInfo = false;
      if (await fileExistsSafe(infoPath)) {
        hadInfo = true;
        try {
          const raw = await readFile(infoPath, "utf8");
          for (const line of raw.split("\n")) {
            if (line.startsWith("Path=")) {
              originalPath = line.substring(5).trim();
              try { originalPath = decodeURIComponent(originalPath); } catch { /* keep the literal path */ }
              break;
            }
          }
        } catch (err) {
          this.log.error(`Failed to read trashinfo for ${base}: ${err.message}`);
        }
      }
      // metadata that is unreadable or not absolute never silently turns into a different destination
      if (hadInfo && !path.isAbsolute(originalPath)) {
        results.push({ path: resolved, restored: false, code: "TRASH_METADATA_INVALID" });
        continue;
      }
      if (!originalPath) originalPath = path.join(user.home, base);

      try {
        const to = await this.allowedDestination(identity, originalPath, () => places.entry(originalPath, { make: {} }));
        const moved = await moveEntry(from.at, to.at, { onConflict });
        if (hadInfo) await unlink(infoPath).catch(() => {});
        results.push({ path: resolved, restored: true, restoredTo: originalPath, replaced: moved.replaced });
      } catch (error) {
        results.push({ path: resolved, restored: false, code: error.code || "RESTORE_FAILED", message: error.message, restoredTo: originalPath });
      }
    }

    return { success: results.every(item => item.restored), results };
  }

  @rpcMethod({ permission: "system-only", evidence: "result",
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
