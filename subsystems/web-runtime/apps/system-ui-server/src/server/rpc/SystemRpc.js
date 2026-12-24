import { BaseRpc, rpcMethod, z, writeAtomic, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { parseOsRelease } from "../helpers/os-release.js";
import { assertAvailable } from "../helpers/availability.js";
import { execFile, spawn } from "node:child_process";
import { execCommand } from "../helpers/desktop-exec.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import fs, { createWriteStream, constants } from "node:fs";
import { readFile, writeFile, readdir, mkdir, copyFile, unlink, chmod, access, stat, open, link } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { buildGrimArgs, runScreenshotProcess, verifyPngFile, describeCaptureGeometry, ensureOwnedOutputDirectory } from "../helpers/screenshot-capture.js";
import { SegmentedRecording } from "../helpers/recording-segments.js";
import { nextCaptureFile, readCaptureSettings } from "../helpers/capture-files.js";
import { readUserDirectories } from "../helpers/user-dirs.js";
import { viewForApp } from "../helpers/assistant-actions.js";
import { ScreencastRecorder, recordArguments, recordingTarget, compactRecording, outputsFromCompositorState, verifyMp4File, RECORDER_COMMAND } from "../helpers/screencast-session.js";
import { appExecLine, startupEntry } from "../desktop/StartupEntries.js";
import { readSystemTimeZone } from "../helpers/system-time-zone.js";
import { runSystemControlCommand } from "../helpers/system-control-command.js";
import { changePrinters, discoverPrinters } from "../helpers/printers.js";
import * as recoveryKeys from "../helpers/recovery-key-vault.js";
import { verifyOwnPassword } from "../helpers/own-password.js";
import { readTimezoneTable } from "../helpers/timezone-table.js";
import { actorFrom, currentActor, humanOnlyError } from "../helpers/agent-actor.js";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readFileSafe(targetPath, encoding = "utf8") {
  try {
    return await readFile(targetPath, encoding);
  } catch {
    return null;
  }
}
import os from "os";

function getTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timeStr = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return `${dateStr}_${timeStr}`;
}

/** A person's name is shown everywhere (sign-in screen, panels, other accounts): plain characters only. */
export const DISPLAY_NAME = /^[^<>"\p{Cc}]*$/u;
const displayName = () => z.string().max(256).regex(DISPLAY_NAME, "A name can't contain <, >, \" or line breaks.");
const GREETD_CONFIG_PATH = "/etc/greetd/config.toml";
let systemControlsCache = null;
let systemControlsPromise = null;
const lastRadioStatus = { wifi: null, bluetooth: null };

const SERVICE_NAME = /^[A-Za-z0-9_][A-Za-z0-9:_.@\\-]*\.service$/u;
/** Without these the person's session ends or stops working, so they are not stopped or restarted from a list. */
const NEEDED_SERVICES = /^(?:dbus|init|systemd-|wayland-|uwsm|user-session|appmage-(?:desktop|session|log-keeper))/u;

export default class SystemRpc extends BaseRpc {
  static agentScope = "global";
  static ownerApps = ["org.appmage.Settings"];
  static screencastRecorder = null;

  constructor(appServer, config = {}) {
    super(appServer, config);
    this.appServer?.eventManager?.on?.("power-state-changed", () => {
      systemControlsCache = null;
    });
  }

  _execFile(command, args = [], timeout = 10000) {
    return new Promise((resolve, reject) => execFile(command, args, { env: childEnvironment(), timeout }, (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim())));
  }

  _getWaylandEnv() {
    const runtimeDir = process.env.XDG_RUNTIME_DIR || "/run/user/1000";
    let waylandDisplay = process.env.WAYLAND_DISPLAY;

    if (!waylandDisplay) {
      waylandDisplay = "wayland-1";
    }

    return childEnvironment({ XDG_RUNTIME_DIR: runtimeDir, WAYLAND_DISPLAY: waylandDisplay });
  }

  @rpcMethod({ permission: "system-only",
    description: "Lock the current desktop session.",
    schema: z.object({}).optional()
  })
  async lockSession() {
    this.log.info("session lock triggered.");
    const elevation = await this.appServer.getService("OSElevationService");
    await elevation.revokeAllForCurrentUser();
    // Wallet's show/copy grace ends with the session lock.
    await Promise.resolve().then(() => this.appServer.getService("KeyringService")).then((keyring) => keyring?.endRevealGrants?.("session-lock")).catch(() => {});
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const result = await registry.runUserCommand(["systemctl", "--user", "start", "os-shell-lock.service"]);
    if (!result.success) this.log.warn("The lock screen could not be started", { code: result.code, detail: result.stderr?.slice(0, 300) });
    return true;
  }

  @rpcMethod({ permission: "system-only",
    risk: "privileged",
    description: "Shutdown / power off the system.",
    schema: z.object({}).optional()
  })
  async powerOff() {
    // Through the session-end gate, so busy work is shown to the person first.
    const origin = this.appServer.jobGrants?.current?.() ? "assistant" : "desktop";
    const result = await (await this.appServer.getService("DesktopSessionService")).requestAction("poweroff", { origin });
    return result.accepted ? true : result;
  }

  @rpcMethod({ permission: "system-only",
    risk: "privileged",
    description: "Reboot / restart the system.",
    schema: z.object({}).optional()
  })
  async reboot() {
    // Through the session-end gate, so busy work is shown to the person first.
    const origin = this.appServer.jobGrants?.current?.() ? "assistant" : "desktop";
    const result = await (await this.appServer.getService("DesktopSessionService")).requestAction("reboot", { origin });
    return result.accepted ? true : result;
  }

  @rpcMethod({ permission: "system-only", risk: "outward", runsCode: true,
    description: "Execute a native command on the system.",
    schema: z.object({
      command: z.string()
    })
  })
  async executeCommand({ command }) {
    if (!command) throw new Error("Command is required");
    if (process.env.APPMAGE_ALLOW_UNSAFE_COMMAND_RPC !== "1") {
      throw new Error("SystemRpc.executeCommand is disabled. Use fixed OS action RPCs instead.");
    }
    const processes = await this.appServer.getService("OSProcessService");
    return (await processes.launchUserCommand(execCommand(command))).success;
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get Greetd autologin configuration status.",
    schema: z.object({}).optional()
  })
  async getAutologinStatus() {
    if (!(await fileExistsSafe(GREETD_CONFIG_PATH))) {
      throw new Error(`Greetd config not found at ${GREETD_CONFIG_PATH}`);
    }
    const content = await readFile(GREETD_CONFIG_PATH, "utf8");
    const lines = content.split("\n");
    let inInitialSession = false;
    let enabled = false;
    let user = null;
    let command = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "[initial_session]") {
        inInitialSession = true;
        enabled = true;
      } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        inInitialSession = false;
      } else if (inInitialSession) {
        if (trimmed.startsWith("user")) {
          const match = trimmed.match(/user\s*=\s*"(.*)"/);
          if (match) user = match[1];
        } else if (trimmed.startsWith("command")) {
          const match = trimmed.match(/command\s*=\s*"(.*)"/);
          if (match) command = match[1];
        }
      }
    }

    let commentedUser = null;
    let inCommentedSession = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "# [initial_session]" || trimmed === "#[initial_session]") {
        inCommentedSession = true;
      } else if (trimmed.startsWith("# [") || trimmed.startsWith("#[")) {
        inCommentedSession = false;
      } else if (inCommentedSession) {
        if (trimmed.startsWith("# user") || trimmed.startsWith("#user")) {
          const match = trimmed.match(/#\s*user\s*=\s*"(.*)"/);
          if (match) commentedUser = match[1];
        }
      }
    }

    return {
      enabled: enabled && !!user,
      user: user || commentedUser || "appmage",
      command: command || "/usr/local/bin/appmage-start-session"
    };
  }

  @rpcMethod({ permission: "system-only",
    description: "Enable automatic login for a specific user.",
    schema: z.object({
      username: z.string().regex(/^[A-Za-z0-9_-]+$/)
    })
  })
  async enableAutologin({ username }, context) {
    if (!username) throw new Error("Username is required");
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required to modify autologin settings.");
    }

    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["autologin-config", JSON.stringify({ enabled: true, username })], { domain: "Autologin" });
  }

  @rpcMethod({ permission: "system-only",
    description: "Disable automatic login.",
    schema: z.object({}).optional()
  })
  async disableAutologin(params, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required to modify autologin settings.");
    }

    const root = await this.appServer.getService("Root1ClientService");
    return root.run(["autologin-config", JSON.stringify({ enabled: false })], { domain: "Autologin" });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get the profile and details of the currently logged-in user without requiring elevation.",
    schema: z.object({}).optional()
  })
  async getMyAccount(params, context) {
    const identityService = await this.appServer.getService("OSIdentityService");
    const user = identityService.getCurrentUser();
    if (!user) throw new Error("No active user session.");

    let realName = user.realName || user.displayName || user.username;
    let isAdmin = Boolean(user.isAdmin);
    let managedByHomed = false;
    let storage = "directory";

    try {
      const homedService = await this.appServer.getService("HomedUserService");
      const allUsers = await homedService.list();
      const match = allUsers.find(u => u.username === user.username || u.uid === user.uid);
      if (match) {
        realName = match.realName || realName;
        isAdmin = Boolean(match.isAdmin !== undefined ? match.isAdmin : isAdmin);
        managedByHomed = Boolean(match.managedByHomed);
        storage = match.storage || storage;
      }
    } catch {}

    const homeDir = user.home || os.homedir();
    const facePath = path.join(homeDir, ".face");
    const faceIconPath = path.join(homeDir, ".face.icon");
    const [faceExists, faceIconExists] = await Promise.all([
      fileExistsSafe(facePath),
      fileExistsSafe(faceIconPath)
    ]);
    const hasAvatar = faceExists || faceIconExists;

    return {
      username: user.username,
      uid: user.uid,
      gid: user.gid,
      realName,
      displayName: realName || user.username,
      home: homeDir,
      shell: user.shell || "/bin/bash",
      isAdmin,
      managedByHomed,
      storage,
      hasAvatar,
      avatarPath: hasAvatar ? (faceExists ? facePath : faceIconPath) : null,
      groups: user.groups || []
    };
  }

  // A password change is the person's own act: hidden from the Assistant (agent: false).
  @rpcMethod({ permission: "system-only", agent: false, sensitive: true,
    risk: "privileged",
    description: "Change the password for the current user (requires verifying current password). Human-only.",
    schema: z.object({
      currentPassword: z.string(),
      newPassword: z.string().min(1)
    })
  })
  async changeMyPassword({ currentPassword, newPassword }, context) {
    await assertAvailable("feature:accountSecurity"); // The live account's password is the one the medium states
    const identityService = await this.appServer.getService("OSIdentityService");
    const user = identityService.getCurrentUser();
    if (!user) throw new Error("No active user session.");

    if (!currentPassword) {
      throw new Error("Current password is required.");
    }
    if (!newPassword || newPassword.length < 1) {
      throw new Error("New password cannot be empty.");
    }

    // The password goes to the PAM helper on stdin (helpers/own-password.js), never in argv.
    if (!(await verifyOwnPassword(this.appServer, currentPassword))) {
      throw new Error("Current password verification failed. Please check your password and try again.");
    }
    const homedService = await this.appServer.getService("HomedUserService");
    await homedService.updatePassword(user.username, newPassword, currentPassword);

    this.log?.info?.(`Password successfully changed for current user '${user.username}'`);
    return { success: true, message: "Password changed successfully." };
  }

  @rpcMethod({ permission: "system-only",
    description: "Update the display name or login shell of the currently logged-in user without requiring elevation.",
    schema: z.object({
      realName: displayName().optional(),
      shell: z.string().optional()
    })
  })
  async updateMyProfile({ realName, shell }, context) {
    const identityService = await this.appServer.getService("OSIdentityService");
    const user = identityService.getCurrentUser();
    if (!user) throw new Error("No active user session.");

    if (shell && !["/bin/bash", "/bin/sh", "/bin/zsh", "/usr/bin/zsh"].includes(shell)) {
      throw new Error("Invalid shell path selected.");
    }

    const homedService = await this.appServer.getService("HomedUserService");
    await homedService.updateProfile(user.username, {
      realName: realName !== undefined ? realName.trim() : undefined,
      shell: shell || undefined
    });

    this.log?.info?.(`Profile updated for user '${user.username}' (realName="${realName}")`);
    return { success: true };
  }

  @rpcMethod({ paths: { imagePath: "read", avatarPath: "read" }, permission: "system-only",
    description: "Set or remove the profile avatar image for the currently logged-in user.",
    schema: z.object({
      imagePath: z.string().optional(),
      avatarPath: z.string().optional(),
      remove: z.boolean().optional()
    })
  })
  async setMyAvatar({ imagePath, avatarPath, remove = false }, context) {
    const identityService = await this.appServer.getService("OSIdentityService");
    const user = identityService.getCurrentUser();
    if (!user) throw new Error("No active user session.");

    const selectedPath = imagePath || avatarPath;
    const homeDir = user.home || os.homedir();
    const facePath = path.join(homeDir, ".face");
    const faceIconPath = path.join(homeDir, ".face.icon");

    if (remove) {
      try { await fs.promises.unlink(facePath); } catch {}
      try { await fs.promises.unlink(faceIconPath); } catch {}
      this.appServer?.io?.emit?.("user-avatar-changed", { username: user.username, hasAvatar: false, avatarPath: null });
      return { success: true, hasAvatar: false, avatarPath: null };
    }

    if (!selectedPath) {
      throw new Error("Selected image path is required.");
    }

    try {
      await fs.promises.access(selectedPath);
    } catch {
      throw new Error("Selected image file does not exist.");
    }

    await fs.promises.copyFile(selectedPath, facePath);
    await fs.promises.copyFile(selectedPath, faceIconPath);

    this.appServer?.io?.emit?.("user-avatar-changed", { username: user.username, hasAvatar: true, avatarPath: facePath });
    return { success: true, hasAvatar: true, avatarPath: facePath };
  }

  @rpcMethod({ permission: "system-only", loginScreen: true,
    description: "List all regular login users on the system with admin status.",
    schema: z.object({}).optional()
  })
  async listUsersWithDetails(params, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }

    return (await this.appServer.getService("HomedUserService")).list();
  }

  @rpcMethod({ permission: "system-only",
    description: "Create a new user account. Its home folder shares the drive with everyone else's (no size to choose); on an encrypted computer it is encrypted with the rest of the drive.",
    schema: z.object({
      username: z.string(),
      password: z.string(),
      realName: displayName().optional(),
      shell: z.string().optional(),
      isAdmin: z.boolean().optional()
    })
  })
  async createUser({ username, password, realName = "", shell = "/bin/bash", isAdmin = false }, context) {
    await assertAvailable("feature:users"); // Accounts added on the install drive are gone after restart
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }

    if (!username || !/^[a-z_][a-z0-9_-]*[$]?$/i.test(username)) {
      throw new Error("Invalid username format.");
    }

    if (shell && !["/bin/bash", "/bin/sh", "/bin/zsh", "/usr/bin/zsh"].includes(shell)) {
      throw new Error("Invalid shell path selected.");
    }

    // Every new home is a homed subvolume home with no size (disk-encryption-and-home-storage.md §5.5).
    return (await this.appServer.getService("HomedUserService")).create(username, { password, realName, shell, isAdmin, storage: "subvolume" });
  }

  @rpcMethod({ permission: "system-only", loginScreen: true, agent: false, sensitive: true, risk: "privileged",
    description: "Forgot password on the login screen: set a new password for an administrator, proven by this computer's recovery key (encrypted computers only; Root1 admits only the login screen and checks the key). Human-only.",
    schema: z.object({ username: z.string(), recoveryKey: z.string().max(256), newPassword: z.string().min(1).max(4096) })
  })
  async resetPasswordWithRecoveryKey({ username, recoveryKey, newPassword }) {
    const key = recoveryKeys.normalizeRecoveryKey(recoveryKey);
    if (!key) throw new Error("That is not a recovery key. It has 64 letters in 8 groups.");
    const homed = await this.appServer.getService("HomedUserService");
    await homed.resetWithRecoveryKey(username, { recoveryKey: key, password: newPassword });
    this.log?.info?.("Password reset with this computer's recovery key", { username });
    return { success: true };
  }

  // Home folder limits are off by default and an administrator's choice in Settings › Users
  // (disk-encryption-and-home-storage.md §5.7). Not an Assistant action for 0.3 (Q9).
  @rpcMethod({ permission: "system-only", agent: false, risk: "privileged", check: "SystemRpc.listUsersWithDetails",
    description: "Set or clear (bytes: null) the limit on how much of the drive one person's home folder may use. Administrator, Settings › Users. Human-only.",
    schema: z.object({
      username: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/),
      bytes: z.number().int().min(1024 ** 3).max(64 * 1024 ** 4).nullable()
    })
  })
  async setHomeLimit({ username, bytes }, context) {
    await assertAvailable("feature:users");
    const elevationService = await this.appServer.getService("OSElevationService");
    if (!elevationService.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["settings.system"] })) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }
    try {
      return await (await this.appServer.getService("HomedUserService")).setHomeLimit(username, bytes);
    } catch (error) {
      if (String(error?.message || "").includes("Error.HomeLimitsUnavailable")) {
        throw Object.assign(new Error("Home folder limits aren't available on this computer."), { code: "HOME_LIMITS_UNAVAILABLE" });
      }
      throw error;
    }
  }

  @rpcMethod({ permission: "system-only", check: "SystemRpc.listUsersWithDetails",
    description: "Delete a user account. The person's files, Boxes and app data are kept on this computer (Settings, Storage lists them) unless erase is true. Only a person can choose erase: the Assistant and automations are refused.",
    schema: z.object({
      username: z.string(),
      erase: z.boolean().optional().describe("Also erase their files, Boxes and app data for good. Missing means keep.")
    })
  })
  async deleteUser({ username, erase = false }, context) {
    if (erase === true && (currentActor() || actorFrom(context?.actor))) throw humanOnlyError("SystemRpc.deleteUser");
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }

    if (username === "appmage" || username === "root") {
      throw new Error("Protected system account cannot be deleted.");
    }

    return (await this.appServer.getService("HomedUserService")).remove(username, { erase: erase === true });
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "What stays on this computer when a user account is deleted: whether the computer stays joined to an AppMage Account, how many virtual machines it has (null when unknown), and whether erasing the person's data can be offered.",
    schema: z.object({ username: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/) })
  })
  async userRemovalNotes({ username }) {
    return (await this.appServer.getService("HomedUserService")).removalNotes(username);
  }

  @rpcMethod({ permission: "system-only",
    description: "Update Unix user group privileges (Admin status).",
    schema: z.object({
      username: z.string(),
      isAdmin: z.boolean()
    })
  })
  async updateUserPrivileges({ username, isAdmin }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }

    if (username === "appmage" || username === "root") {
      throw new Error("Protected system account privileges cannot be changed.");
    }

    return (await this.appServer.getService("HomedUserService")).updatePrivileges(username, isAdmin);
  }

  @rpcMethod({ permission: "system-only",
    description: "List all groups on the system.",
    schema: z.object({}).optional()
  })
  async listGroups(params, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required.");
    }

    try {
      const content = await this._execFile("getent", ["group"]);
      return content.split("\n")
        .filter(Boolean)
        .map(line => {
          const [groupName, , gid, members = ""] = line.split(":");
          return {
            groupName,
            gid: Number(gid),
            members: members ? members.split(",") : []
          };
        })
        .filter(g => g.gid >= 1000 || ["wheel", "users", "audio", "video", "render"].includes(g.groupName));
    } catch (err) {
      throw new Error(`Failed to read system groups: ${err.message}`);
    }
  }

  @rpcMethod({ permission: "system-only",
    description: "Create a new system group.",
    schema: z.object({
      groupName: z.string()
    })
  })
  async createGroup({ groupName }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) throw new Error("Permission Denied: Administrator elevation is required.");

    if (!groupName || !/^[a-z_][a-z0-9_-]*$/i.test(groupName)) {
      throw new Error("Invalid group name format.");
    }

    return (await this.appServer.getService("HomedUserService")).manageGroup("create", groupName);
  }

  @rpcMethod({ permission: "system-only", check: "SystemRpc.listGroups",
    description: "Delete an existing system group.",
    schema: z.object({
      groupName: z.string()
    })
  })
  async deleteGroup({ groupName }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) throw new Error("Permission Denied: Administrator elevation is required.");

    if (["wheel", "users", "root"].includes(groupName)) {
      throw new Error("Protected system groups cannot be deleted.");
    }

    return (await this.appServer.getService("HomedUserService")).manageGroup("remove", groupName);
  }

  @rpcMethod({ permission: "system-only",
    description: "Add a user to a group.",
    schema: z.object({
      username: z.string(),
      groupName: z.string()
    })
  })
  async addUserToGroup({ username, groupName }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) throw new Error("Permission Denied: Administrator elevation is required.");

    return (await this.appServer.getService("HomedUserService")).updateMembership(username, groupName, true);
  }

  @rpcMethod({ permission: "system-only", check: "SystemRpc.listGroups",
    description: "Remove a user from a group.",
    schema: z.object({
      username: z.string(),
      groupName: z.string()
    })
  })
  async removeUserFromGroup({ username, groupName }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) throw new Error("Permission Denied: Administrator elevation is required.");

    if (groupName === "wheel" && (username === "appmage" || username === "root")) {
      throw new Error("Cannot remove root or default appmage user from wheel group.");
    }

    return (await this.appServer.getService("HomedUserService")).updateMembership(username, groupName, false);
  }

  @rpcMethod({ permission: "system-only",
    description: "Update user profile details (Real Name/Shell).",
    schema: z.object({
      username: z.string(),
      realName: displayName().optional(),
      shell: z.string().optional()
    })
  })
  async updateUserProfile({ username, realName, shell }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) throw new Error("Permission Denied: Administrator elevation is required.");

    return (await this.appServer.getService("HomedUserService")).updateProfile(username, { realName, shell });
  }

  @rpcMethod({ permission: "system-only",
    description: "Update any user's password.",
    schema: z.object({
      username: z.string(),
      password: z.string()
    })
  })
  async updateUserPassword({ username, password }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) throw new Error("Permission Denied: Administrator elevation is required.");

    if (!username || !password) throw new Error("Username and password are required.");

    return (await this.appServer.getService("HomedUserService")).updatePassword(username, password);
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "privileged",
    description: "Set a user's password (admin alias for updateUserPassword).",
    schema: z.object({
      username: z.string(),
      password: z.string()
    })
  })
  async setUserPassword(params, context) {
    return this.updateUserPassword(params, context);
  }

  @rpcMethod({ permission: "system-only", loginScreen: true,
    risk: "read",
    description: "Current system control states: volume, mic, brightness, Wi-Fi, Bluetooth, battery and power, and whether the camera or microphone is in use right now (cameraInUse/cameraUsers, microphoneInUse/microphoneCaptureSources: which apps).",
    intents: ["is my camera on", "which app is using my camera", "is anything using my microphone", "is my mic being recorded"],
    schema: z.object({}).optional()
  })
  async getSystemControls() {
    const configService = await this.appServer.getService("OSConfigurationService");
    const audioHelper = configService?.helpers?.Audio;
    const now = Date.now();
    let value;

    if (systemControlsCache && now - systemControlsCache.updatedAt < 1_000) {
      value = { ...systemControlsCache.value };
    } else {
      if (systemControlsPromise) return systemControlsPromise;

      systemControlsPromise = this._readSystemControls();
      try {
        const fresh = await systemControlsPromise;
        systemControlsCache = { value: fresh, updatedAt: Date.now() };
        value = { ...fresh };
      } finally {
        systemControlsPromise = null;
      }
    }

    if (audioHelper) {
      value.microphoneInUse = Boolean(audioHelper.getMicrophoneInUse?.());
      value.microphoneCaptureSources = audioHelper.getMicrophoneCaptureSources?.() || [];
      value.microphoneCaptureCount = value.microphoneCaptureSources.length;
      value.remoteStreamingActive = Boolean(audioHelper.getRemoteStreamingActive?.());
    }

    // Suspend from the one source every surface uses (DesktopSessionService), hidden when
    // it cannot be read; the power mode from power-profiles-daemon; the battery percentage (Settings > Power).
    value.canSuspend = false;
    try {
      const session = await this.appServer.getService("DesktopSessionService");
      value.canSuspend = (await session.suspendAvailability()).canSuspend === true;
    } catch {}
    try {
      const power = await this.appServer.getService("PowerService");
      const [settings, modes] = await Promise.all([power.settings(), power.powerModes().catch(() => ({}))]);
      value.showBatteryPercent = settings.showBatteryPercent === true;
      if (modes.available && modes.active) value.powerMode = modes.active;
    } catch {}

    // Online/offline for the network indicator comes from the one connectivity signal;
    // Wi-Fi and wired details above stay link facts.
    try {
      value.connectivity = await (await this.appServer.getService("PlatformCapabilityService")).getConnectivity();
    } catch {}

    try {
      const remoteService = await this.appServer.getService("RemoteSessionService");
      if (remoteService?.listActive?.()?.length > 0) {
        value.remoteStreamingActive = true;
      }
    } catch {}

    try {
      const audioEngine = await this.appServer.getService("AudioEngineService");
      value.categoryVolumes = audioEngine?.getCategoryVolumes?.() || {
        media: value.volume,
        notification: 80,
        communication: 90,
        voice: 85
      };
    } catch {
      value.categoryVolumes = {
        media: value.volume,
        notification: 80,
        communication: 90,
        voice: 85
      };
    }

    return value;
  }

  async _readSystemControls() {
    const processService = await this.appServer.getService("OSProcessService");
    const configService = await this.appServer.getService("OSConfigurationService");
    const quickSettings = (await configService.getSettings("quicksettings")) || {};
    const networkService = await this.appServer.getService("NetworkService");
    const bluetoothService = await this.appServer.getService("BluetoothService");
    const audioHelper = configService.helpers?.Audio;

    const runAsUser = (argv, timeoutMs = 800) => new Promise(res => {
      const resolved = processService.buildUserCommand(argv);
      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          this.log.warn(`Command timed out after ${timeoutMs}ms: ${argv.join(" ")}`);
          res("");
        }
      }, timeoutMs);

      execFile(resolved.file, resolved.args, { env: resolved.env }, (err, out) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          res(err ? "" : out.trim());
        }
      });
    });

    const [
      volStr,
      micStr,
      briVal,
      briMax,
      nlActive,
      briDevices
    ] = await Promise.all([
      runAsUser(["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"]),
      runAsUser(["wpctl", "get-volume", "@DEFAULT_AUDIO_SOURCE@"]),
      runAsUser(["brightnessctl", "g"]),
      runAsUser(["brightnessctl", "m"]),
      runAsUser(["systemctl", "--user", "is-active", "wlsunset.service"]).catch(() => ""),
      runAsUser(["brightnessctl", "l"])
    ]);

    // A failed or slow radio read must not report the radio as off: during a
    // burst of volume changes these reads overlap and occasionally fail, and
    // Quick Settings then flipped its Wi-Fi/Bluetooth toggles on and off.
    // Keep the last state actually read instead.
    const [wifiStatus, bluetoothStatus] = await Promise.all([
      networkService.getWifiStatus()
        .then(status => (lastRadioStatus.wifi = status))
        .catch(() => lastRadioStatus.wifi || { available: false, enabled: false }),
      bluetoothService.getBluetoothStatus()
        .then(status => (lastRadioStatus.bluetooth = status))
        .catch(() => lastRadioStatus.bluetooth || { available: false, enabled: false })
    ]);

    let volume = 50;
    let isMuted = false;
    if (volStr) {
      const match = volStr.match(/Volume:\s+([\d.]+)/i);
      if (match) volume = Math.min(100, Math.round(parseFloat(match[1]) * 100));
      isMuted = /\[MUTED\]/i.test(volStr);
    }

    let micVolume = 50;
    let isMicMuted = false;
    if (micStr) {
      const match = micStr.match(/Volume:\s+([\d.]+)/i);
      if (match) micVolume = Math.min(100, Math.round(parseFloat(match[1]) * 100));
      isMicMuted = /\[MUTED\]/i.test(micStr);
    }

    let brightness = 70;
    if (briVal && briMax) {
      brightness = Math.round((parseInt(briVal) / parseInt(briMax)) * 100) || 70;
    }

    let wifi = Boolean(wifiStatus.enabled);
    let bluetooth = Boolean(bluetoothStatus.enabled);
    let airplane = quickSettings.airplane !== undefined ? Boolean(quickSettings.airplane) : false;
    let nightLight = quickSettings.nightLight !== undefined ? Boolean(quickSettings.nightLight) : (nlActive === "active");
    let powerMode = quickSettings.powerMode || "balanced";

    let wifiAvailable = Boolean(wifiStatus.available);
    let bluetoothAvailable = Boolean(bluetoothStatus.available);
    let brightnessAvailable = briDevices && !briDevices.includes("No devices found") && briDevices.trim().length > 0;

    let wiredConnected = false;
    let wiredAvailable = false;
    let battery = { available: false, percentage: null, charging: false, status: "Unknown", level: "full" };
    let externalPower = { available: false, online: false };
    try {
      const netEntries = await readdir("/sys/class/net").catch(() => []);
      const physicalWiredInterfaces = (await Promise.all(
        netEntries.map(async (name) => {
          if (name === "lo" || name.startsWith("wl") || name.startsWith("ww")) return null;
          if (/^(incus|virbr|docker|tailscale|wt|veth|br-|vnet|tap|tun|dummy|sit|ip6tnl)/i.test(name)) return null;
          const isPhysical = await fileExistsSafe(`/sys/class/net/${name}/device`);
          return isPhysical ? name : null;
        })
      )).filter(Boolean);

      wiredAvailable = physicalWiredInterfaces.length > 0;
      const carrierChecks = await Promise.all(
        physicalWiredInterfaces.map(async (name) => {
          const carrier = await readFileSafe(`/sys/class/net/${name}/carrier`);
          return carrier ? carrier.trim() === "1" : false;
        })
      );
      wiredConnected = carrierChecks.some(Boolean);

      const metrics = await this.appServer.getService("SystemMetricsService").catch(() => null);
      if (metrics?.getPowerState) {
        const pState = metrics.getPowerState();
        if (pState.battery) battery = pState.battery;
        if (pState.externalPower) externalPower = pState.externalPower;
      }
    } catch {}

    return {
      volume,
      micVolume,
      brightness,
      isMuted,
      isMicMuted,
      wifi,
      bluetooth,
      airplane,
      powerMode,
      nightLight,
      wifiAvailable,
      bluetoothAvailable,
      brightnessAvailable,
      wifiStatus,
      bluetoothStatus,
      wiredAvailable,
      wiredConnected,
      battery,
      externalPower,
      microphoneInUse: Boolean(audioHelper?.getMicrophoneInUse?.()),
      microphoneCaptureSources: audioHelper?.getMicrophoneCaptureSources?.() || [],
      microphoneCaptureCount: audioHelper?.getMicrophoneCaptureSources?.().length || 0,
      remoteStreamingActive: Boolean(audioHelper?.getRemoteStreamingActive?.()),
      cameraInUse: Boolean(configService?.helpers?.CameraPrivacy?.getCameraInUse?.()),
      cameraUsers: configService?.helpers?.CameraPrivacy?.getCameraUsers?.() || []
    };
  }

  @rpcMethod({ returns: "own", permission: "system-only", everyday: true, risk: "local-write",
    description: "Set the volume, microphone or screen brightness to a level (value: 0-100, volume up to 150) or turn it up or down by an amount (by: +10 louder or brighter, -10 quieter or dimmer); reads the level back and returns from and to.",
    schema: z.object({ type: z.enum(["volume", "micVolume", "brightness"]), by: z.number().finite().min(-100).max(100).optional(), value: z.number().finite().min(0).max(150).optional() })
      .refine((input) => (input.by === undefined) !== (input.value === undefined), { message: "give value (a level) or by (a change)" }),
    intents: ["louder please", "turn it up a bit", "it's too quiet", "a bit quieter", "turn the volume down a little", "brighter please", "make the screen dimmer", "a little brighter"],
    example: { type: "volume", by: 10 },
    verifies: true
  })
  async adjustSystemControl({ type, by, value }) {
    systemControlsCache = null;
    const before = await this.getSystemControls();
    const from = Number(before?.[type]);
    if (!Number.isFinite(from)) return { ok: false, code: "NOT_AVAILABLE", error: `Could not read the ${type} level.` };
    const max = type === "brightness" ? 100 : 150;
    const to = Math.max(0, Math.min(max, Math.round(value !== undefined ? value : from + by)));
    await this.setSystemControl({ type, value: to });
    systemControlsCache = null;
    const after = Number((await this.getSystemControls())?.[type]);
    // A device steps in its own increments (a backlight with 20 levels), so close is confirmed.
    const ok = Number.isFinite(after) && Math.abs(after - to) <= 5;
    return { ok, verified: ok, type, from, to: after, asked: to, ...(ok ? {} : { error: `The ${type} is at ${after}, not ${to}.` }) };
  }

  @rpcMethod({ returns: "own", permission: "system-only",
    // "Turn my mic off" ran micMute false, which unmutes (2026-12-08 run 041554, g.ctl.mic-mute2).
    description: "Set one system control: volume, micVolume (0-150) or brightness (0-100); wifi, bluetooth, airplane, nightLight (true = on); mute and micMute are MUTE switches, so true mutes (sound or mic off) and false unmutes (on again); powerMode; categoryVolume for one sound category.",
    schema: z.discriminatedUnion("type", [
      z.object({ type: z.literal("volume"), value: z.number().finite().min(0).max(150) }),
      z.object({ type: z.literal("micVolume"), value: z.number().finite().min(0).max(150) }),
      z.object({ type: z.literal("brightness"), value: z.number().finite().min(0).max(100) }),
      z.object({ type: z.literal("mute"), value: z.boolean() }),
      z.object({ type: z.literal("micMute"), value: z.boolean() }),
      z.object({ type: z.literal("wifi"), value: z.boolean() }),
      z.object({ type: z.literal("bluetooth"), value: z.boolean() }),
      z.object({ type: z.literal("airplane"), value: z.boolean() }),
      z.object({ type: z.literal("nightLight"), value: z.boolean() }),
      z.object({ type: z.literal("powerMode"), value: z.enum(["balanced", "power-saver", "performance"]) }),
      z.object({ type: z.literal("categoryVolume"),
        category: z.enum(["media", "notification", "communication", "voice"]).optional(),
        value: z.union([z.number().finite().min(0).max(100), z.object({
          category: z.enum(["media", "notification", "communication", "voice"]),
          value: z.number().finite().min(0).max(100)
        })])
      })
    ]).refine(input => input.type !== "categoryVolume" || Boolean(input.category || input.value?.category), { message: "categoryVolume requires a category" })
  })
  async setSystemControl({ type, value, category }) {
    this.log.info(`setSystemControl type=${type} value=${value}`);
    systemControlsCache = null;
    const processService = await this.appServer.getService("OSProcessService");
    const configService = await this.appServer.getService("OSConfigurationService");
    const quickSettings = (await configService.getSettings("quicksettings")) || {};

    let cmd = null;

    if (type === "categoryVolume") {
      const cat = category || value?.category;
      const val = value?.value !== undefined ? value.value : value;
      const audioEngine = await this.appServer.getService("AudioEngineService");
      const res = await audioEngine.setCategoryVolume(cat, val);
      this.appServer.io?.emit("system-controls-changed", { type, value: val, category: cat });
      this.appServer.eventManager?.emit("system-controls-changed", { type, value: val, category: cat });
      return res;
    } else if (type === "volume") {
      const val = (Math.max(0, Math.min(150, Number(value))) / 100).toFixed(2);
      cmd = ["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", val];
    } else if (type === "micVolume") {
      const val = (Math.max(0, Math.min(150, Number(value))) / 100).toFixed(2);
      cmd = ["wpctl", "set-volume", "@DEFAULT_AUDIO_SOURCE@", val];
    } else if (type === "brightness") {
      cmd = ["brightnessctl", "s", `${Number(value)}%`];
    } else if (type === "mute") {
      cmd = ["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", value ? "1" : "0"];
    } else if (type === "micMute") {
      cmd = ["wpctl", "set-mute", "@DEFAULT_AUDIO_SOURCE@", value ? "1" : "0"];
    } else if (type === "wifi") {
      const enabled = Boolean(value);
      quickSettings.wifi = enabled;
      await configService.saveSettings("quicksettings", quickSettings);
      const networkService = await this.appServer.getService("NetworkService");
      const res = await networkService.setWifiPower({ enabled });
      systemControlsCache = null;
      this.appServer.io?.emit("system-controls-changed", { type: "wifi", value: enabled });
      this.appServer.io?.emit("SETTINGS_CHANGED", { name: "quicksettings", settings: quickSettings });
      this.appServer.eventManager?.emit("system-controls-changed", { type: "wifi", value: enabled });
      return res;
    } else if (type === "bluetooth") {
      const enabled = Boolean(value);
      quickSettings.bluetooth = enabled;
      await configService.saveSettings("quicksettings", quickSettings);
      const bluetoothService = await this.appServer.getService("BluetoothService");
      const res = await bluetoothService.setBluetoothPower({ enabled });
      systemControlsCache = null;
      this.appServer.io?.emit("system-controls-changed", { type: "bluetooth", value: enabled });
      this.appServer.io?.emit("SETTINGS_CHANGED", { name: "quicksettings", settings: quickSettings });
      this.appServer.eventManager?.emit("system-controls-changed", { type: "bluetooth", value: enabled });
      return res;
    } else if (type === "airplane") {
      quickSettings.airplane = !!value;
      const enabled = !value;
      const [wifiResult, bluetoothResult] = await Promise.allSettled([
        (await this.appServer.getService("NetworkService")).setWifiPower({ enabled }),
        (await this.appServer.getService("BluetoothService")).setBluetoothPower({ enabled })
      ]);
      if (wifiResult.status === "rejected" && bluetoothResult.status === "rejected") {
        throw new Error(`Unable to change airplane mode: ${wifiResult.reason?.message || bluetoothResult.reason?.message}`);
      }
      quickSettings.wifi = enabled;
      quickSettings.bluetooth = enabled;
      await configService.saveSettings("quicksettings", quickSettings);
      systemControlsCache = null;
      this.appServer.io?.emit("system-controls-changed", { type: "airplane", value: !!value });
      this.appServer.io?.emit("SETTINGS_CHANGED", { name: "quicksettings", settings: quickSettings });
      this.appServer.eventManager?.emit("system-controls-changed", { type: "airplane", value: !!value });
      return true;
    } else if (type === "powerMode") {
      // Through power-profiles-daemon (PowerService), not cpupower.
      const result = await (await this.appServer.getService("PowerService")).setPowerMode(value);
      systemControlsCache = null;
      return result;
    } else if (type === "nightLight") {
      quickSettings.nightLight = !!value;
      cmd = ["sh", "-c", value ? "systemctl --user start wlsunset.service || true" : "systemctl --user stop wlsunset.service || true; killall wlsunset 2>/dev/null || true"];
    }

    if (type === "nightLight") {
      await configService.saveSettings("quicksettings", quickSettings);
    }

    if (!cmd) {
      systemControlsCache = null;
      this.appServer.io?.emit("system-controls-changed", { type, value });
      this.appServer.io?.emit("SETTINGS_CHANGED", { name: "quicksettings", settings: quickSettings });
      this.appServer.eventManager?.emit("system-controls-changed", { type, value });
      return true;
    }

    {
      const resolved = processService.buildUserCommand(cmd);
      return runSystemControlCommand([resolved.file, ...resolved.args], { env: resolved.env }, async () => {
        systemControlsCache = null;
        let categoryVolumes = null;
        try {
          const audioEngine = await this.appServer.getService("AudioEngineService");
          if (type === "volume" && audioEngine?.categoryVolumes) {
            audioEngine.categoryVolumes.media = Math.min(100, Math.round(Number(value)));
            audioEngine.mediaVolume = Number(value) / 100;
            // The volume tick, once the slider stops (feedback sounds; off by default).
            audioEngine.playEvent?.("audio-volume-change").catch?.(() => {});
          }
          categoryVolumes = audioEngine?.getCategoryVolumes?.();
        } catch {}
        this.appServer.io?.emit("system-controls-changed", { type, value, categoryVolumes });
        this.appServer.io?.emit("SETTINGS_CHANGED", { name: "quicksettings", settings: quickSettings });
        this.appServer.eventManager?.emit("system-controls-changed", { type, value, categoryVolumes });
      });
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List network interfaces and their configuration states.",
    schema: z.object({}).optional()
  })
  async getNetworkInterfaces() {
    const run = (...args) => new Promise(res => execFile("networkctl", args, { env: childEnvironment() }, (err, out) => res(err ? "" : out.trim())));
    const listOut = await run("list", "--no-legend");
    const lines = listOut.split("\n").filter(Boolean);
    const interfaces = [];

    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const idx = parts[0];
      const name = parts[1];
      const type = parts[2];
      const opState = parts[3];
      const setupState = parts[4];

      if (name === "lo") continue;

      const statusOut = await run("status", "--", name);
      const statusLines = statusOut.split("\n");
      let address = "";
      let gateway = "";
      let dns = "";
      let dhcp = true;

      for (const sLine of statusLines) {
        const trimmed = sLine.trim();
        if (trimmed.startsWith("Address:")) {
          address = trimmed.replace("Address:", "").trim();
        } else if (trimmed.startsWith("Gateway:")) {
          gateway = trimmed.replace("Gateway:", "").trim();
        } else if (trimmed.startsWith("DNS:")) {
          dns = trimmed.replace("DNS:", "").trim();
        } else if (trimmed.startsWith("Network File:")) {
          const netFile = trimmed.replace("Network File:", "").trim();
          if (await fileExistsSafe(netFile)) {
            try {
              const content = await readFile(netFile, "utf8");
              dhcp = content.includes("DHCP=yes");
            } catch (e) {
              this.log.warn("Failed to read network file:", netFile, e.message);
            }
          }
        }
      }

      interfaces.push({
        idx: parseInt(idx),
        name,
        type,
        operationalState: opState,
        setupState,
        address,
        gateway,
        dns,
        dhcp
      });
    }

    return interfaces;
  }

  @rpcMethod({ permission: "system-only",
    description: "Save network configuration for a network interface.",
    schema: z.object({
      name: z.string(),
      dhcp: z.boolean(),
      address: z.string().optional(),
      gateway: z.string().optional(),
      dns: z.string().optional()
    })
  })
  async saveNetworkInterfaceConfig({ name, dhcp, address, gateway, dns }, context) {
    const elevationService = await this.appServer.getService("OSElevationService");
    const verified = elevationService.verifyElevationToken(context?.elevationToken, {
      appId: this.appId,
      scopes: ["settings.system"]
    });
    if (!verified) {
      throw new Error("Permission Denied: Administrator elevation is required to modify network configuration.");
    }

    const root = await this.appServer.getService("Root1ClientService");
    return root.run([
      "network-config",
      name,
      JSON.stringify({ dhcp, address, gateway, dns })
    ], { domain: "Network" });
  }

  async _getAutostartDir() {
    const identity = await this.appServer.getService("OSIdentityService");
    const homedir = identity.requireCurrentUser().home;
    const dir = `${homedir}/.config/autostart`;
    if (!(await fileExistsSafe(dir))) {
      await mkdir(dir, { recursive: true });
    }
    return dir;
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all startup applications.",
    ownerApps: ["org.appmage.Settings", "org.appmage.TaskManager"],
    schema: z.object({}).optional()
  })
  async listStartupApps() {
    const dir = await this._getAutostartDir();
    const rawFiles = await readdir(dir).catch(cause => {
      throw Object.assign(new Error("Unable to read startup applications", { cause }), { code: "STARTUP_QUERY_FAILED" });
    });
    const files = rawFiles.filter(f => f.endsWith(".desktop"));
    const list = [];
    
    for (const file of files) {
      const filePath = path.join(dir, file);
      try {
        const content = await readFile(filePath, "utf8");
        const lines = content.split("\n");
        let name = file.replace(".desktop", "");
        let execCmd = "";
        let comment = "";
        
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("Name=")) {
            name = trimmed.replace("Name=", "").trim();
          } else if (trimmed.startsWith("Exec=")) {
            execCmd = trimmed.replace("Exec=", "").trim();
          } else if (trimmed.startsWith("Comment=")) {
            comment = trimmed.replace("Comment=", "").trim();
          }
        }
        
        list.push({
          id: file,
          name,
          exec: execCmd,
          comment
        });
      } catch (err) {
        this.log.warn(`Failed to parse autostart file ${file}:`, err.message);
        throw Object.assign(new Error("Unable to read a startup application", { cause: err }), { code: "STARTUP_QUERY_FAILED" });
      }
    }
    return list;
  }

  @rpcMethod({ permission: "system-only", risk: "outward", runsCode: true, // a program that runs at every login
    description: "Add a new startup application.",
    schema: z.object({
      name: z.string(),
      exec: z.string(),
      comment: z.string().optional()
    })
  })
  async addStartupApp({ name, exec: execCmd, comment = "" }) {
    if (!name || !execCmd) throw new Error("Name and Exec command are required");
    const dir = await this._getAutostartDir();
    
    const slug = name.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-");
    const filename = `${slug}.desktop`;
    const filePath = path.join(dir, filename);
    
    const content = startupEntry({ name, exec: execCmd, comment });
    await writeFile(filePath, content, "utf8");
    
    try {
      await chmod(filePath, 0o755);
    } catch (e) {}
    
    return { success: true, id: filename };
  }

  @rpcMethod({ permission: "system-only",
    description: "Remove a startup application.",
    schema: z.object({
      id: z.string()
    })
  })
  async removeStartupApp({ id }) {
    if (typeof id !== "string" || id.length > 248 || !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N} ._:+@()~-]*\.desktop$/u.test(id)) throw Object.assign(new Error("Invalid startup entry identity"), { code: "INVALID_COMMAND_INPUT" });
    const dir = await this._getAutostartDir();
    const filePath = path.join(dir, id);
    
    if (await fileExistsSafe(filePath)) {
      await unlink(filePath);
      return { success: true };
    }
    throw new Error("Startup application not found");
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Check whether a registry app id currently has a startup-apps entry.",
    schema: z.object({ appId: z.string() })
  })
  async isAppAutostart({ appId }) {
    if (typeof appId !== "string" || appId.length > 240 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(appId)) throw Object.assign(new Error("Invalid startup app identity"), { code: "INVALID_COMMAND_INPUT" });
    const dir = await this._getAutostartDir();
    try { await access(path.join(dir, `${appId}.desktop`)); return true; }
    catch (cause) {
      if (cause.code === "ENOENT") return false;
      throw Object.assign(new Error("Startup entry state unavailable", { cause }), { code: "STATE_UNAVAILABLE" });
    }
  }

  @rpcMethod({ returns: "own", permission: "system-only",
    description: "Start an app automatically when the user logs in (enable true), or stop that (enable false): its startup-apps entry. Read back with isAppAutostart.",
    schema: z.object({ appId: z.string(), enable: z.boolean() }),
    everyday: true, check: "SystemRpc.isAppAutostart",
    intents: ["start automatically when I log in", "open at login", "launch on startup", "stop it starting at login", "startup apps"]
  })
  async toggleAppAutostart({ appId, enable }) {
    if (typeof appId !== "string" || appId.length > 240 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(appId) || typeof enable !== "boolean") throw Object.assign(new Error("Invalid startup app identity or state"), { code: "INVALID_COMMAND_INPUT" });
    const dir = await this._getAutostartDir();
    const filePath = path.join(dir, `${appId}.desktop`);

    if (!enable) {
      try { await unlink(filePath); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      return { success: true };
    }

    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const apps = await registry.getApps();
    const app = apps.find(a => a.id === appId);
    if (!app) throw new Error(`Unknown app id: ${appId}`);

    const content = startupEntry({
      name: app.name, icon: app.icon || "application-x-executable",
      exec: appExecLine(appId, registry.resolveAppRoute(app.route || "/"))
    });
    await writeAtomic(filePath, content, { mode: 0o644, preserveMode: false });

    return { success: true, id: `${appId}.desktop` };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The computer's timezone now (e.g. Asia/Kolkata), its UTC offset and the local date and time.",
    schema: z.object({}).optional(),
    intents: ["what time zone am I in", "which timezone is set", "what time is it here", "today's date"]
  })
  async getTimezone() {
    // /etc/localtime is what the system clock uses; the JS runtime may have been started with
    // another TZ, so the zone name comes from the link, the offset from the zone itself.
    // A link that names no zone we know falls back to the runtime's.
    const timezone = await readSystemTimeZone() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const now = new Date();
    const local = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, dateStyle: "full", timeStyle: "short" }).format(now);
    const offset = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value || "GMT";
    const name = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "long" }).formatToParts(now).find((p) => p.type === "timeZoneName")?.value || timezone;
    return { timezone, name, utcOffset: offset.replace("GMT", "UTC"), local };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all system timezones.",
    schema: z.object({}).optional()
  })
  async listTimezones() {
    // The system's own tz database (zone.tab), read once and async: the time zone picker
    // (OsTimezonePicker) searches it by city and country. countryCode/countryName stay for callers
    // that read one country; countryCodes and city are what the picker uses. File order is kept
    // (grouped by country, as the tz database lists them).
    const rows = await readTimezoneTable();
    let regionNames = null;
    try { regionNames = new Intl.DisplayNames(["en"], { type: "region" }); } catch { regionNames = null; }
    const countryName = (code) => { try { return regionNames?.of(code) || ""; } catch { return ""; } };
    return rows.map(({ zone, countryCodes, city }) => ({
      zone, city, countryCodes: [...countryCodes],
      countryCode: countryCodes[0] || "",
      countryName: countryCodes[0] ? countryName(countryCodes[0]) : "",
    }));
  }

  // The installer may use Ubuntu's location lookup for the time zone guess.
  // RegionService asks only while the connectivity signal is `available` (First-Run spec §2).
  @rpcMethod({ permission: "system-only", risk: "read", agent: false,
    description: "A rough guess of where this computer is, for suggesting a time zone and regional formats: { timezone, countryCode } from Ubuntu's location lookup (one request a boot, only while online, 5 s deadline), or null when offline or unknown.",
    schema: z.object({}).strict().optional()
  })
  async guessLocation() {
    return (await this.appServer.getService("RegionService")).guessLocation();
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The regional format locales this system has (dates, numbers, currency, units), e.g. en_IN.UTF-8.",
    schema: z.object({}).strict().optional()
  })
  async listFormatLocales() {
    return { locales: await (await this.appServer.getService("RegionService")).formatLocales() };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "What the computer is using now: CPU and memory use, free disk space (the data pool and mounted drives, and whether space is low), uptime, and the apps using the most memory and CPU (what's using the most memory, what's slowing it down).",
    intents: ["what is using the most memory", "what is eating my memory", "what is using my CPU", "why is my computer slow", "how much memory is free", "which app uses the most RAM", "how much disk space is left", "is my disk full"],
    schema: z.object({}).optional()
  })
  async getSystemPerformance() {
    const metrics = await this.appServer.getService("SystemMetricsService");
    // Sampled now when no one is subscribed: the subscribed sampler's last snapshot can be empty
    // or hours old, and a read must say what is so now (2026-12-09 voice "what's using the most memory?").
    const snapshot = metrics?.sampleNow ? await metrics.sampleNow({ processes: true }) : metrics?.getSnapshot?.();
    if (snapshot?.summary?.memory) {
      const summary = snapshot.summary;
      const top = metrics.topConsumers ? metrics.topConsumers(snapshot) : { byMemory: [], byCpu: [] };
      // Disk space from the one storage model (system-monitor-widgets.md, One resource monitor), as the panel shows it.
      const space = await metrics.getStorage?.().catch(() => null);
      const gb = bytes => Math.round((bytes || 0) / 1073741824 * 10) / 10;
      const storage = space?.data ? {
        freeGB: gb(space.data.availableBytes), totalGB: gb(space.data.totalBytes), low: Boolean(space.lowSpace?.low),
        drives: (space.volumes || []).filter(v => v.kind !== "data" && v.totalBytes != null).map(v => ({ name: v.name, kind: v.kind, freeGB: gb(v.availableBytes), totalGB: gb(v.totalBytes) }))
      } : null;
      return {
        storage,
        cpuUsage: Math.round(summary.cpuUsage || 0),
        totalMem: Math.round((summary.memory.totalBytes || 0) / 1048576),
        usedMem: Math.round((summary.memory.usedBytes || 0) / 1048576),
        memUsage: summary.memory.totalBytes ? Math.round((summary.memory.usedBytes / summary.memory.totalBytes) * 100) : 0,
        uptime: summary.uptimeSeconds || 0,
        topMemory: top.byMemory,
        topCpu: top.byCpu
      };
    }
    // 1. Memory stats from /proc/meminfo (extremely fast, zero process spawning)
    let totalMem = 0;
    let freeMem = 0;
    let availMem = 0;
    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const lines = meminfo.split("\n");
      for (const line of lines) {
        if (line.startsWith("MemTotal:")) {
          totalMem = Math.round(parseInt(line.match(/\d+/)[0]) / 1024);
        } else if (line.startsWith("MemFree:")) {
          freeMem = Math.round(parseInt(line.match(/\d+/)[0]) / 1024);
        } else if (line.startsWith("MemAvailable:")) {
          availMem += Math.round(parseInt(line.match(/\d+/)[0]) / 1024);
        } else if (line.startsWith("GPUReclaim:")) {
          availMem += Math.round(parseInt(line.match(/\d+/)[0]) / 1024); // Freed graphics pages: see memoryTotals.
        }
      }
    } catch (e) {
      this.log.error("Failed to read /proc/meminfo:", e);
    }
    const usedMem = Math.max(0, totalMem - (availMem || freeMem));
    const memUsage = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0;

    // 2. CPU usage from /proc/stat
    if (!this._prevCpuTicks) {
      this._prevCpuTicks = { idle: 0, total: 0 };
    }
    
    let cpuUsage = 0;
    try {
      const statContent = await readFile("/proc/stat", "utf8");
      const firstLine = statContent.split("\n")[0]; // "cpu  user nice system idle iowait..."
      const parts = firstLine.split(/\s+/).slice(1).map(Number);
      const user = parts[0] || 0;
      const nice = parts[1] || 0;
      const system = parts[2] || 0;
      const idle = parts[3] || 0;
      const iowait = parts[4] || 0;
      const irq = parts[5] || 0;
      const softirq = parts[6] || 0;
      const steal = parts[7] || 0;

      const currentIdle = idle + iowait;
      const currentNonIdle = user + nice + system + irq + softirq + steal;
      const currentTotal = currentIdle + currentNonIdle;

      const prev = this._prevCpuTicks;
      const totalDelta = currentTotal - prev.total;
      const idleDelta = currentIdle - prev.idle;

      if (totalDelta > 0) {
        cpuUsage = Math.round(((totalDelta - idleDelta) / totalDelta) * 100);
      }
      
      this._prevCpuTicks = { idle: currentIdle, total: currentTotal };
    } catch (e) {
      this.log.error("Failed to read /proc/stat:", e);
    }

    // 3. Uptime
    let uptime = 0;
    try {
      const uptimeStr = await readFile("/proc/uptime", "utf8");
      uptime = Math.round(parseFloat(uptimeStr.split(/\s+/)[0]) || 0);
    } catch (e) {
      this.log.error("Failed to read /proc/uptime:", e);
    }

    return {
      cpuUsage,
      totalMem,
      usedMem,
      memUsage,
      uptime
    };
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all running system and user processes, sampled now (busiest CPU first).",
    schema: z.object({}).optional()
  })
  async listProcesses() {
    const metrics = await this.appServer.getService("SystemMetricsService");
    return (metrics.sampleNow ? await metrics.sampleNow({ processes: true }) : metrics.getSnapshot()).processes || [];
  }

  @rpcMethod({ permission: "system-only",
    description: "Subscribe a desktop consumer to the shared, demand-driven metrics stream.",
    ownerApps: ["org.appmage.Settings", "org.appmage.TaskManager"],
    schema: z.object({
      consumerId: z.string().min(1).max(128),
      intervalMs: z.number().int().min(1000).max(10000).optional(),
      processes: z.boolean().optional(),
      allProcesses: z.boolean().optional()
    })
  })
  async subscribeSystemMetrics(params, context) {
    if (params.allProcesses) {
      const elevation = await this.appServer.getService("OSElevationService");
      if (!elevation.verifyElevationToken(context?.elevationToken, { appId: "org.appmage.TaskManager", scopes: ["system.monitor.all"] })) throw new Error("Administrator elevation is required to inspect all users' processes.");
    }
    return (await this.appServer.getService("SystemMetricsService")).subscribe(params);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Release a shared system-metrics subscription.",
    ownerApps: ["org.appmage.Settings", "org.appmage.TaskManager"],
    schema: z.object({ consumerId: z.string().min(1).max(128) })
  })
  async unsubscribeSystemMetrics({ consumerId }) {
    return (await this.appServer.getService("SystemMetricsService")).unsubscribe(consumerId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Return the latest shared metrics snapshot and retained summary history.",
    ownerApps: ["org.appmage.Settings", "org.appmage.TaskManager"],
    schema: z.object({}).optional()
  })
  async getSystemMetricsSnapshot() {
    return (await this.appServer.getService("SystemMetricsService")).getSnapshot();
  }

  @rpcMethod({ permission: "system-only", check: "SystemRpc.listProcesses",
    description: "Terminate a running process.",
    ownerApps: ["org.appmage.Settings", "org.appmage.TaskManager"],
    schema: z.object({
      pid: z.number().int().min(2),
      signal: z.number().int().optional(),
      expectedKey: z.string().max(64).regex(/^[0-9]+:[0-9]+$/u).optional()
    })
  })
  async killProcess({ pid, signal = 15, expectedKey }, context) {
    this.log.info(`killProcess triggered for PID ${pid} with signal ${signal}`);
    if (![1, 2, 9, 15, 18, 19].includes(signal)) return { success: false, error: "Unsupported signal" };
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const targetUid = Number(status.match(/^Uid:\s+(\d+)/m)?.[1]);
      const ownUid = typeof process.getuid === "function" ? process.getuid() : os.userInfo().uid;
      if (targetUid !== ownUid) {
        const elevation = await this.appServer.getService("OSElevationService");
        if (!elevation.verifyElevationToken(context?.elevationToken, { appId: "org.appmage.TaskManager", scopes: ["system.monitor.all"] })) return { success: false, error: "Administrator elevation is required." };
        return await (await this.appServer.getService("SubsystemService")).run(expectedKey
          ? ["kill-process-verified", String(pid), String(signal), expectedKey]
          : ["kill-process", String(pid), String(signal)]);
      }
      if (expectedKey) return await new Promise((resolve, reject) => {
        execFile("/usr/bin/python3", ["/usr/lib/appmage/appmage_process_identity.py", String(pid), String(signal), expectedKey],
          { env: childEnvironment(), timeout: 5000, maxBuffer: 8192 }, (error, stdout) => {
            if (error) return reject(error);
            try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Invalid process helper response")); }
          });
      });
      process.kill(pid, signal);
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  @rpcMethod({ permission: "system-only",
    description: "List systemd user services, or authorized system services.",
    ownerApps: ["org.appmage.Settings", "org.appmage.TaskManager"],
    schema: z.object({ all: z.boolean().optional() }).optional()
  })
  async listServices({ all = false } = {}, context) {
    if (all) {
      const elevation = await this.appServer.getService("OSElevationService");
      if (!elevation.verifyElevationToken(context?.elevationToken, { appId: "org.appmage.TaskManager", scopes: ["system.monitor.all"] })) throw new Error("Administrator elevation is required to inspect system services.");
    }
    const listManager = (scope) => new Promise((resolve, reject) => {
      execFile("systemctl", [...(scope === "user" ? ["--user"] : []), "list-units", "--type=service", "--all", "--no-legend", "--plain"], { timeout: 10000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(Object.assign(new Error(`Unable to query ${scope} services`), { code: "SERVICE_QUERY_FAILED" }));
        const lines = stdout.split("\n").filter(Boolean);
        const list = [];
        for (const line of lines) {
          const trimmed = line.trim();
          const parts = trimmed.split(/\s+/);
          if (parts.length >= 4) {
            const name = parts[0];
            const load = parts[1];
            const active = parts[2];
            const sub = parts[3];
            const desc = parts.slice(4).join(" ");
            list.push({ name, load, active, sub, desc, scope });
          }
        }
        resolve(list);
      });
    });
    const user = await listManager("user");
    if (!all) return user;
    const system = await listManager("system");
    return [...user, ...system].sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
  }

  @rpcMethod({ permission: "system-only", check: "SystemRpc.listServices",
    risk: "destructive",
    description: "Start, stop or restart one of the person's own services (scope user in listServices). Services the desktop session needs are refused. The answer says how the service stands afterwards.",
    schema: z.object({
      name: z.string().max(256),
      action: z.enum(["start", "stop", "restart"])
    })
  })
  async controlService({ name, action }) {
    if (!SERVICE_NAME.test(name)) throw Object.assign(new Error("Invalid service name"), { code: "INVALID_COMMAND_INPUT" });
    if (NEEDED_SERVICES.test(name)) throw Object.assign(new Error("The desktop needs this service"), { code: "SERVICE_NEEDED" });
    this.log.info(`controlService name=${name} action=${action}`);
    try { await this._execFile("systemctl", ["--user", action, "--", name], 20_000); }
    catch (cause) { throw Object.assign(new Error("The service did not do that", { cause }), { code: "SERVICE_CONTROL_FAILED" }); }
    const active = await this._execFile("systemctl", ["--user", "show", "--property=ActiveState", "--value", "--", name]);
    return { name, action, active };
  }

  @rpcMethod({ permission: "system-only",
    description: "Reload a specific interface target (desktop, login, lock, or all).",
    schema: z.object({
      target: z.enum(["desktop", "login", "lock", "all"])
    })
  })
  async reloadTarget({ target }) {
    if (this.appServer?.io) {
      if (target === "all") {
        this.appServer.io.emit("reload-page");
      } else {
        // events: reload-desktop, reload-login, reload-lock
        this.appServer.io.emit(`reload-${target}`);
      }
      return { success: true };
    }
    return { success: false, error: "Socket server not initialized" };
  }

  @rpcMethod({ returns: "own", permission: "system-only",
    description: "Take a screenshot (type screen for the whole screen, window with app for one app's window, or selection with a region): saves a checked PNG in ~/Pictures/Screenshots and copies it to the clipboard.",
    everyday: true, intents: ["take a screenshot", "screenshot", "capture the screen", "grab a picture of my screen", "screenshot this window", "screenshot just the files window"],
    ownerApps: ["org.appmage.Screenshot"],
    schema: z.object({
      type: z.enum(["screen", "selection", "window"]),
      region: z.object({
        x: z.number().int().min(-1000000).max(1000000),
        y: z.number().int().min(-1000000).max(1000000),
        width: z.number().int().min(1).max(1000000),
        height: z.number().int().min(1).max(1000000)
      }).optional(),
      output: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u).optional().describe("type screen: only this monitor (its connector name, as HDMI-A-1); without it, all monitors in one picture"),
      app: z.string().min(1).max(256).optional().describe("type window: the app whose window to capture (app id or name); with neither app nor region, the window in front"),
      showCursor: z.boolean().default(false),
      copyToClipboard: z.boolean().default(true),
      notify: z.boolean().default(true).describe("false when the caller shows its own after-capture thumbnail")
    })
  })
  async captureScreenshot({ type, region, output, app, showCursor, copyToClipboard = true, notify = true }) {
    // A window shot names the window, like a person clicking it; its rectangle is looked up here
    // (2026-12-06: "screenshot just the files window" left the model computing the geometry).
    if (type === "window" && !region) {
      const views = await (await this.appServer.getService("AppMageCompositorService"))?.listViews?.().catch(() => null);
      const view = viewForApp(views, app || null);
      if (!view) return { success: false, code: "WINDOW_NOT_FOUND", error: app ? `No open ${app} window to capture; nothing was taken.` : "No window in front to capture; nothing was taken." };
      region = { x: Math.round(view.x ?? view.localX ?? 0), y: Math.round(view.y ?? view.localY ?? 0), width: Math.round(view.width), height: Math.round(view.height) };
    }
    const identity = await this.appServer.getService("OSIdentityService");
    // the person's save folder and file name pattern (CaptureRpc settings)
    let filePath;
    try {
      ({ file: filePath } = await nextCaptureFile({ home: identity.requireCurrentUser().home, settings: await readCaptureSettings(this.appServer), kind: "screenshot" }));
    } catch (error) {
      return { success: false, code: error.code || "SCREENSHOT_PATH_FAILED", error: error.message };
    }
    const env = this._getWaylandEnv();
    let args;
    try {
      args = buildGrimArgs({ type, region, output, showCursor, filePath });
    } catch (error) {
      return { success: false, code: error.code || "SCREENSHOT_REGION_INVALID", error: error.message };
    }
    this.log.info("captureScreenshot requested", { type, showCursor, hasRegion: Boolean(region) });
    const capture = await runScreenshotProcess("grim", args, { env });
    if (!capture.success) {
      return { success: false, code: "SCREENSHOT_CAPTURE_FAILED", error: capture.error || "Failed to capture screenshot" };
    }

    let verified;
    try {
      verified = await verifyPngFile(filePath);
    } catch (error) {
      await unlink(filePath).catch(() => {});
      return { success: false, code: error.code || "SCREENSHOT_VERIFY_FAILED", error: error.message };
    }
    let displays = null;
    try {
      displays = await (await this.appServer.getService("OSConfigurationService")).getDisplays();
    } catch { displays = null; }
    const geometry = describeCaptureGeometry({ region, pixelWidth: verified.width, pixelHeight: verified.height, displays });
    const clipboard = copyToClipboard
      ? await runScreenshotProcess("wl-copy", ["-t", "image/png"], { env, stdinFile: filePath })
      : { success: false };

    if (notify && this.appServer?.io) {
      this.appServer.io.emit("notification-received", {
        title: "Screenshot Captured",
        text: clipboard.success ? `Saved to ${path.basename(path.dirname(filePath))} and copied to clipboard.` : `Saved to ${path.basename(path.dirname(filePath))}.`,
        appName: "Screenshot Tool",
        icon: "bi-camera-fill"
      });
    }
    return { success: true, filepath: filePath, bytes: verified.bytes, clipboardCopied: clipboard.success, ...geometry };
  }

  /** A running screen recording is cut off by a logout/restart/shutdown; say so first. */
  static _recordingBusy(appServer, running, ok = true) {
    Promise.resolve(appServer?.getService?.("SessionEndService")).then((service) => {
      if (!service?.register) return;
      if (running) service.register({ id: "screen-recording", app: "org.appmage.Screenshot", label: "Screen recording", kind: "interrupts", policy: "lost" });
      else service.release("screen-recording", { outcome: ok ? "done" : "failed" });
    }).catch(() => {});
  }

  _screencastRecorder() {
    if (!SystemRpc.screencastRecorder) {
      const appServer = this.appServer;
      SystemRpc.screencastRecorder = new ScreencastRecorder({
        onChange: (event, snapshot) => {
          const io = appServer?.io;
          if (!io) return;
          // a pause or resume swaps recorder pieces: the recording itself goes on (SegmentedRecording)
          const pieces = SystemRpc.recordingPieces;
          if (pieces?.transitioning) return;
          const session = pieces?.session;
          const own = Boolean(session && session.childId === snapshot.recordingId);
          // a joined recording reports its stop after the join, under its own identity (stopScreencast)
          if (own && event === "stopped" && session.pieces.length) return;
          if (event !== "started") pieces?.forget(snapshot.recordingId);
          if (own) snapshot = { ...snapshot, recordingId: session.id };
          if (event !== "started") SystemRpc._recordingBusy(appServer, false, event === "stopped");
          if (event === "started") io.emit("screencast-started", { recordingId: snapshot.recordingId, filepath: snapshot.filepath, startedAt: snapshot.startedAt });
          else io.emit("screencast-stopped", { recordingId: snapshot.recordingId, ok: event === "stopped", error: snapshot.error || null });
        }
      });
    }
    return SystemRpc.screencastRecorder;
  }

  /** The everyday recording with pause and resume: pieces of the one recorder, joined on stop. */
  _recording() {
    if (!SystemRpc.recordingPieces) {
      const recorder = this._screencastRecorder();
      SystemRpc.recordingPieces = new SegmentedRecording({ recorder, verify: (file) => verifyMp4File(file) });
    }
    return SystemRpc.recordingPieces;
  }

  @rpcMethod({ permission: "system-only",
    description: "The everyday recorder: record the screen (a video in Videos/Screencasts), with the microphone (your voice) and/or desktop sound when audio lists them; or with video \"none\" and audio [\"mic\"], record just your voice (sound only, saved in Music/Recordings). Stop it with stopScreencast. Returns an opaque recording identity once the recorder is running with its output file.",
    ownerApps: ["org.appmage.Screenshot"],
    schema: z.object({
      region: z.object({
        x: z.number().int().min(-1000000).max(1000000),
        y: z.number().int().min(-1000000).max(1000000),
        width: z.number().int().min(1).max(16384),
        height: z.number().int().min(1).max(16384)
      }).optional(),
      output: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u).optional().describe("The monitor to record (its connector name, as HDMI-A-1); without it, the main one"),
      video: z.enum(["screen", "none"]).optional().describe("\"screen\" (default) or \"none\" for sound only (a voice recording)"),
      audio: z.array(z.enum(["mic", "desktop"])).max(2).optional().describe("Sound to record: \"mic\" (your voice), \"desktop\" (what the computer plays)")
    }).optional()
  })
  async startScreencast(payload = {}) {
    const region = payload?.region;
    const video = payload?.video === "none" ? "none" : "screen";
    const audio = [...new Set(payload?.audio || (video === "none" ? ["mic"] : []))];
    // bound the pixel budget before anything is spawned
    if (region && region.width * region.height > 8192 * 8192) {
      return { success: false, code: "SCREENSHOT_REGION_INVALID", error: "Recording region is too large" };
    }
    const identity = await this.appServer.getService("OSIdentityService");
    const home = identity.requireCurrentUser().home;
    const dirs = await readUserDirectories(home);
    let target = recordingTarget({ home, dirs, video, stamp: getTimestamp(), id: randomUUID() });
    if (video !== "none") {
      try {
        const next = await nextCaptureFile({ home, dirs, settings: await readCaptureSettings(this.appServer), kind: "recording" });
        target = { ...target, dir: next.dir, file: next.file };
      } catch (error) {
        return { success: false, code: error.code || "RECORDING_PATH_FAILED", error: error.message };
      }
    }
    const saveDir = target.dir;
    const filePath = target.file;
    await ensureOwnedOutputDirectory(saveDir);

    this.log.info("startScreencast requested", { hasRegion: Boolean(region) });
    try {
      // Same capture backend as streaming and Studio: screen-share portal -> PipeWire -> GPU encoder.
      let outputs = [];
      if (region && video !== "none") {
        const compositor = await this.appServer.getService("AppMageCompositorService");
        outputs = outputsFromCompositorState(await compositor.call("appmage/get-state"));
      }
      const args = recordArguments({ region: video === "none" ? null : region, output: payload?.output, outputs, cursor: "embedded", fps: 60, video, audio });
      const started = await this._recording().start({ command: RECORDER_COMMAND, args, env: this._getWaylandEnv(), filePath });
      SystemRpc._recordingBusy(this.appServer, true);
      return { success: true, recordingId: started.recordingId, filepath: started.filepath, startedAt: started.startedAt };
    } catch (error) {
      return { success: false, code: error.code || "RECORDING_START_FAILED", error: error.message, recordingId: error.recordingId || null };
    }
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop the owned screen recording identified by recordingId and return the finalized, verified file.",
    ownerApps: ["org.appmage.Screenshot"],
    schema: z.object({ recordingId: z.string().uuid() })
  })
  async stopScreencast({ recordingId }) {
    try {
      const pieces = this._recording();
      const stopped = pieces.owns(recordingId) ? await pieces.stop({ recordingId }) : await this._screencastRecorder().stop({ recordingId });
      // a recording that was ever paused: the recorder's own "stopped" was held back, so the recording's is sent here
      if (stopped.wasPaused) this.appServer?.io?.emit("screencast-stopped", { recordingId, ok: true, error: null });
      SystemRpc._recordingBusy(this.appServer, false, true);
      // A voice recording: drop the recorder's reserved header space (tens of MB) for seconds of sound.
      if (String(stopped.filepath || "").endsWith(".m4a")) stopped.bytes = (await compactRecording(stopped.filepath)).bytes || stopped.bytes;
      if (this.appServer?.io) {
        this.appServer.io.emit("notification-received", {
          title: String(stopped.filepath || "").endsWith(".m4a") ? "Recording Saved" : "Screencast Saved",
          text: String(stopped.filepath || "").endsWith(".m4a") ? "Sound saved to Music/Recordings." : "Video saved to Videos/Screencasts directory.",
          appName: "Screencast Tool",
          icon: "bi-record-circle-fill"
        });
      }
      return { success: true, recordingId: stopped.recordingId, filepath: stopped.filepath, bytes: stopped.bytes, durationMs: stopped.durationMs ?? (stopped.endedAt - stopped.startedAt) };
    } catch (error) {
      // a join that failed still ends the recording (its pieces stay on disk): the panel must not keep a stale timer
      if (Array.isArray(error.pieces)) this.appServer?.io?.emit("screencast-stopped", { recordingId, ok: false, error: error.message });
      if (Array.isArray(error.pieces)) SystemRpc._recordingBusy(this.appServer, false, false);
      return { success: false, code: error.code || "RECORDING_STOP_FAILED", error: error.message, recordingId: error.recordingId || recordingId, pieces: error.pieces };
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Read-only state of this user's screen recording: idle, recording, paused, finished, failed or unknown; recordingNow is true only while the screen is being recorded (finished or failed is the last recording, over).",
    ownerApps: ["org.appmage.Screenshot"],
    schema: z.object({}).optional()
  })
  async getScreencastStatus() {
    const pieces = this._recording();
    const status = pieces.state() || pieces.translate(await this._screencastRecorder().status());
    // "Is my screen being recorded right now?" with the last recording "finished" was answered
    // "yes, it was recording earlier" (2026-12-08 run 041554, g.today.rec.idle): say it plainly.
    if (!status || typeof status !== "object") return status;
    return { ...status, recordingNow: status.state === "recording" };
  }

  @rpcMethod({ permission: "system-only", evidence: "result",
    risk: "local-write",
    description: "Pause the screen recording identified by recordingId: nothing is recorded until resumeScreencast; the pause is not in the video.",
    intents: ["pause the recording", "pause screen recording"],
    ownerApps: ["org.appmage.Screenshot"],
    schema: z.object({ recordingId: z.string().uuid() })
  })
  async pauseScreencast({ recordingId }) {
    try {
      const state = await this._recording().pause({ recordingId });
      this.appServer?.io?.emit("screencast-paused", state);
      return { success: true, ...state };
    } catch (error) {
      return { success: false, code: error.code || "RECORDING_PAUSE_FAILED", error: error.message, recordingId };
    }
  }

  @rpcMethod({ permission: "system-only", evidence: "result",
    risk: "local-write",
    description: "Resume a paused screen recording identified by recordingId; it continues in the same video file.",
    intents: ["resume the recording", "continue recording"],
    ownerApps: ["org.appmage.Screenshot"],
    schema: z.object({ recordingId: z.string().uuid() })
  })
  async resumeScreencast({ recordingId }) {
    try {
      const state = await this._recording().resume({ recordingId });
      this.appServer?.io?.emit("screencast-resumed", state);
      return { success: true, ...state };
    } catch (error) {
      return { success: false, code: error.code || "RECORDING_RESUME_FAILED", error: error.message, recordingId };
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,
    description: "Scan visible Wi-Fi networks.",
    schema: z.object({}).optional()
  })
  async scanWifiNetworks() {
    const service = await this.appServer.getService("NetworkService");
    return service.scanWifiNetworks();
  }

  @rpcMethod({ permission: "system-only", loginScreen: true,
    description: "Connect to a visible Wi-Fi network (a saved one needs no password). Waits for the join, at most 30 s. Fails with a code and a plain sentence: WIFI_WRONG_PASSWORD, WIFI_PASSWORD_NEEDED, WIFI_PASSWORD_FORMAT, WIFI_TIMEOUT, WIFI_NOT_FOUND, WIFI_BUSY, WIFI_NOT_SUPPORTED, WIFI_CANCELED, WIFI_NO_ADAPTER or WIFI_FAILED.",
    schema: z.object({
      ssid: z.string(),
      password: z.string().optional()
    })
  })
  async connectWifi({ ssid, password }) {
    const service = await this.appServer.getService("NetworkService");
    return service.connectWifi({ ssid, password });
  }

  @rpcMethod({ permission: "system-only",
    description: "Disconnect active Wi-Fi connection.",
    schema: z.object({}).optional()
  })
  async disconnectWifi() {
    const service = await this.appServer.getService("NetworkService");
    return service.disconnectWifi();
  }

  @rpcMethod({ risk: "read", permission: "system-only", loginScreen: true,
    description: "Wi-Fi status: { available, enabled, connected, ssid, signal, state (iwd), connecting, connectingSsid (a join in progress), failure ({ ssid, code, problem, at } of the last join that failed) }.",
    schema: z.object({}).optional()
  })
  async getWifiStatus() {
    const service = await this.appServer.getService("NetworkService");
    return service.getWifiStatus();
  }

  // Retired onto the one connectivity signal: the answer is PlatformRpc.getConnectivity's
  // state plus `online` for callers that still read a boolean. "unknown" is not offline; a network
  // sign-in page ("blocked") is. New code reads PlatformRpc.getConnectivity or the client helper.
  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Whether the machine can reach the internet, from the one connectivity signal: { online, state, reason, captivePortalUrl, clockSuspect, since, generation }. Prefer PlatformRpc.getConnectivity.",
    schema: z.object({}).optional()
  })
  async checkConnectivity() {
    const connectivity = await (await this.appServer.getService("PlatformCapabilityService")).getConnectivity();
    return { online: connectivity.state !== "unavailable" && connectivity.state !== "blocked", ...connectivity };
  }

  @rpcMethod({ permission: "system-only", loginScreen: true,
    description: "Set Wi-Fi adapter power state through iwd.",
    schema: z.object({ enabled: z.boolean() })
  })
  async setWifiPower({ enabled }) {
    return (await this.appServer.getService("NetworkService")).setWifiPower({ enabled });
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List networks persisted by iwd.", schema: z.object({}).optional() })
  async getKnownWifiNetworks() {
    return (await this.appServer.getService("NetworkService")).getKnownNetworks();
  }

  @rpcMethod({ permission: "system-only", description: "Forget an iwd known network.", schema: z.object({ ssid: z.string() }) })
  async forgetWifiNetwork({ ssid }) {
    return (await this.appServer.getService("NetworkService")).forgetKnownNetwork({ ssid });
  }

  @rpcMethod({ permission: "system-only", description: "Set iwd automatic connection policy.", schema: z.object({ ssid: z.string(), enabled: z.boolean() }) })
  async setWifiAutoConnect({ ssid, enabled }) {
    return (await this.appServer.getService("NetworkService")).setKnownNetworkAutoConnect({ ssid, enabled });
  }

  @rpcMethod({ permission: "system-only", loginScreen: true, description: "Join a hidden Wi-Fi network through the iwd agent.", schema: z.object({ ssid: z.string(), password: z.string() }) })
  async connectHiddenWifi({ ssid, password }) {
    return (await this.appServer.getService("NetworkService")).connectHiddenWifi({ ssid, password });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get Bluetooth adapter status.",
    schema: z.object({}).optional()
  })
  async getBluetoothStatus() {
    const service = await this.appServer.getService("BluetoothService");
    return service.getBluetoothStatus();
  }

  @rpcMethod({ permission: "system-only",
    description: "Set Bluetooth power state.",
    schema: z.object({
      enabled: z.boolean()
    })
  })
  async setBluetoothPower({ enabled }) {
    const service = await this.appServer.getService("BluetoothService");
    return service.setBluetoothPower({ enabled });
  }

  @rpcMethod({ permission: "system-only",
    description: "Start Bluetooth device discovery.",
    schema: z.object({}).optional()
  })
  async startBluetoothDiscovery() {
    const service = await this.appServer.getService("BluetoothService");
    return service.startBluetoothDiscovery();
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop Bluetooth device discovery.",
    schema: z.object({}).optional()
  })
  async stopBluetoothDiscovery() {
    const service = await this.appServer.getService("BluetoothService");
    return service.stopBluetoothDiscovery();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get discovered and paired Bluetooth devices.",
    schema: z.object({}).optional()
  })
  async getBluetoothDevices() {
    const service = await this.appServer.getService("BluetoothService");
    return service.getBluetoothDevices();
  }

  @rpcMethod({ permission: "system-only",
    description: "Pair a Bluetooth device.",
    schema: z.object({
      address: z.string()
    })
  })
  async pairBluetoothDevice({ address }) {
    const service = await this.appServer.getService("BluetoothService");
    return service.pairBluetoothDevice({ address });
  }

  @rpcMethod({ permission: "system-only",
    description: "Connect to a Bluetooth device.",
    schema: z.object({
      address: z.string()
    })
  })
  async connectBluetoothDevice({ address }) {
    const service = await this.appServer.getService("BluetoothService");
    return service.connectBluetoothDevice({ address });
  }

  @rpcMethod({ permission: "system-only",
    description: "Disconnect from a Bluetooth device.",
    schema: z.object({
      address: z.string()
    })
  })
  async disconnectBluetoothDevice({ address }) {
    const service = await this.appServer.getService("BluetoothService");
    return service.disconnectBluetoothDevice({ address });
  }

  @rpcMethod({ permission: "system-only",
    description: "Remove a paired Bluetooth device.",
    schema: z.object({
      address: z.string()
    })
  })
  async removeBluetoothDevice({ address }) {
    const service = await this.appServer.getService("BluetoothService");
    return service.removeBluetoothDevice({ address });
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List configured CUPS destinations.", ownerApps: ["org.appmage.PrintQueue", "org.appmage.Settings"], schema: z.object({}).optional() })
  async getPrinters() {
    const output = await this._execFile("lpstat", ["-p", "-d"]).catch(error => error.message);
    const defaultMatch = output.match(/system default destination:\s*(\S+)/);
    return output.split("\n").filter(line => line.startsWith("printer ")).map(line => {
      const match = line.match(/^printer\s+(\S+)\s+(.+)$/);
      return { name: match?.[1], state: match?.[2] || "unknown", isDefault: match?.[1] === defaultMatch?.[1] };
    });
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List CUPS not-completed and completed jobs with their queried category, not a terminal print outcome.", ownerApps: ["org.appmage.PrintQueue", "org.appmage.Settings"], schema: z.object({}).optional() })
  async getPrintJobs() {
    return (await this._printJobSnapshot()).jobs;
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read CUPS jobs with per-filter query availability for deterministic verification.", ownerApps: ["org.appmage.PrintQueue", "org.appmage.Settings"], schema: z.object({}).optional() })
  async getPrintJobSnapshot() {
    return this._printJobSnapshot();
  }

  async _printJobSnapshot() {
    const [notCompletedQuery, completedQuery] = await Promise.allSettled([
      this._execFile("lpstat", ["-W", "not-completed", "-o"]),
      this._execFile("lpstat", ["-W", "completed", "-o"])
    ]);
    const queries = { notCompleted: { ok: notCompletedQuery.status === "fulfilled" }, completed: { ok: completedQuery.status === "fulfilled" } };
    const notCompleted = queries.notCompleted.ok ? notCompletedQuery.value : "";
    const completed = queries.completed.ok ? completedQuery.value : "";
    const jobs = new Map();
    for (const [output, queueState] of [[notCompleted, "not-completed"], [completed, "completed"]]) {
      for (const line of output.split("\n").filter(Boolean)) {
        const parts = line.trim().split(/\s+/); const id = parts[0] || "";
        if (!id) continue;
        const existing = jobs.get(id);
        if (existing) { existing.queueState = "ambiguous"; continue; }
        jobs.set(id, { id, printer: id.replace(/-\d+$/, ""), owner: parts[1] || "", size: Number(parts[2]) || 0,
          submitted: parts.slice(3).join(" "), queueState });
      }
    }
    return { queries, jobs: [...jobs.values()] };
  }

  /** Whether the queue lists this job as someone else's. CUPS decides; this only picks who asks it. */
  async _isJobOfAnotherAccount(id) {
    const job = (await this._printJobSnapshot()).jobs.find((item) => item.id === id);
    return Boolean(job?.owner) && job.owner !== os.userInfo().username;
  }

  @rpcMethod({ permission: "system-only", description: "Cancel a CUPS print job. Someone else's needs an administrator's approval.", ownerApps: ["org.appmage.PrintQueue", "org.appmage.Settings"], schema: z.object({ id: z.string().max(255).regex(/^[^-\s/#][^\s/#]*-\d+$/u) }) })
  async cancelPrintJob({ id }, context) {
    if (await this._isJobOfAnotherAccount(id)) return changePrinters(this.appServer, context, { action: "cancel-job", job: id }, this.log);
    await this._execFile("cancel", [id]);
    return { success: true };
  }

  @rpcMethod({ permission: "system-only", description: "Restart a retained CUPS print job. Someone else's needs an administrator's approval.", ownerApps: ["org.appmage.PrintQueue", "org.appmage.Settings"], schema: z.object({ id: z.string().max(255).regex(/^[^-\s/#][^\s/#]*-\d+$/u) }) })
  async retryPrintJob({ id }, context) {
    if (await this._isJobOfAnotherAccount(id)) return changePrinters(this.appServer, context, { action: "restart-job", job: id }, this.log);
    await this._execFile("lp", ["-i", id, "-H", "restart"]);
    return { success: true };
  }

  @rpcMethod({ permission: "system-only", description: "Pause or resume a printer for everyone on this computer. Needs an administrator's approval.", ownerApps: ["org.appmage.PrintQueue", "org.appmage.Settings"], schema: z.object({ printer: z.string().max(255).regex(/^[^-\s/#][^\s/#]*$/u), paused: z.boolean() }) })
  async setPrinterPaused({ printer, paused }, context) {
    return changePrinters(this.appServer, context, { action: paused ? "pause" : "resume", name: printer }, this.log);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Discover local and network printer device URIs.", schema: z.object({}).optional() })
  async discoverPrinters() {
    return discoverPrinters(this.appServer).catch((error) => { this.log.warn("printers.discover.failed", { error: error.message }); return []; });
  }

  @rpcMethod({ destinations: { uri: "fetch" }, permission: "system-only", description: "Add a driverless printer for everyone on this computer. Needs an administrator's approval. makeDefault makes it this person's own default.", schema: z.object({ name: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/), uri: z.string().max(1024).regex(/^(?:ipps?|usb|dnssd|socket|lpd|https?):[^\s]+$/u), makeDefault: z.boolean().optional() }) })
  async addPrinter({ name, uri, makeDefault = false }, context) {
    await changePrinters(this.appServer, context, { action: "add", name, uri }, this.log);
    if (makeDefault) await this.setDefaultPrinter({ name });
    return { success: true, name };
  }

  @rpcMethod({ permission: "system-only", description: "Remove a printer for everyone on this computer. Needs an administrator's approval.", schema: z.object({ name: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/) }) })
  async removePrinter({ name }, context) { return changePrinters(this.appServer, context, { action: "remove", name }, this.log); }

  @rpcMethod({ permission: "system-only", description: "Set this person's own default printer. Other accounts keep theirs.", schema: z.object({ name: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/) }) })
  async setDefaultPrinter({ name }) { await this._execFile("lpoptions", ["-d", name]); return { success: true }; }

  @rpcMethod({ permission: "system-only", description: "Print the standard CUPS test page.", schema: z.object({ name:z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/) }) })
  async printTestPage({name}) { await this._execFile("lp",["-d",name,"/usr/share/cups/data/testprint"]); return {success:true}; }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Return normalized hardware and graphics inventory.", schema: z.object({}).optional() })
  async getHardwareInventory() {
    const [pci,usb,drm,graphics] = await Promise.all([
      this._execFile("lspci",["-Dnnk"]).catch(()=>""), this._execFile("lsusb",[]).catch(()=>""),
      this._execFile("sh",["-c","for d in /sys/class/drm/card*; do [ -e \"$d/device\" ] && printf '%s|%s|%s\\n' \"${d##*/}\" \"$(readlink -f \"$d/device/driver\" 2>/dev/null | xargs basename 2>/dev/null)\" \"$(cat \"$d/device/vendor\" 2>/dev/null):$(cat \"$d/device/device\" 2>/dev/null)\"; done"]).catch(()=>""),
      this._execFile("sh",["-c","eglinfo -B 2>/dev/null | sed -n 's/^OpenGL core profile renderer: //p' | head -n1"]).catch(()=>"")
    ]);
    const pciDevices=[]; let current=null;
    for(const line of pci.split("\n")){ if(!/^\s/.test(line)){const m=line.match(/^(\S+)\s+(.+?)(?:\s+\[([0-9a-fA-F]{4}:[0-9a-fA-F]{4})\])?$/);if(m){current={bus:m[1],name:m[2],id:m[3]||"",driver:""};pciDevices.push(current)}} else if(current&&/Kernel driver in use:/.test(line)) current.driver=line.split(":").slice(1).join(":").trim(); }
    return { hostname:os.hostname(), kernel:os.release(), architecture:os.arch(), renderer:graphics.trim()||"Unavailable", drm:drm.split("\n").filter(Boolean).map(line=>{const [card,driver,id]=line.split("|");return{card,driver,id}}), pci:pciDevices, usb:usb.split("\n").filter(Boolean).map(line=>({description:line})) };
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Return accurate host and operating system information: computer model, processor (CPU), cores, memory (RAM), hostname, OS version (the release, osVersion) and build (osBuild), kernel, graphics.", schema: z.object({}).optional(),
    intents: ["what processor do I have", "which cpu", "how much memory", "how much ram", "what is this computer called", "computer model", "graphics card"] })
  async getSystemInfo() {
    let { osName, osVersion, prettyName, osBuild } = parseOsRelease("");
    
    if (await fileExistsSafe("/etc/os-release")) {
      try {
        ({ osName, osVersion, prettyName, osBuild } = parseOsRelease(await readFile("/etc/os-release", "utf8")));
      } catch (err) {
        this.log.warn("Failed to parse /etc/os-release:", err);
      }
    }

    let hostModel = "Physical Machine";
    try {
      if (await fileExistsSafe("/sys/class/dmi/id/product_name")) {
        const vendor = (await fileExistsSafe("/sys/class/dmi/id/sys_vendor")) ? ((await readFileSafe("/sys/class/dmi/id/sys_vendor")) || "").trim() : "";
        const product = ((await readFileSafe("/sys/class/dmi/id/product_name")) || "").trim();
        hostModel = vendor ? `${vendor} ${product}` : product;
      }
    } catch {}

    const cpus = os.cpus() || [];
    const cpuModel = cpus[0]?.model || "Generic Multi-Core Processor";
    const cpuCores = cpus.length;
    const totalRamBytes = os.totalmem();
    const totalRamGb = (totalRamBytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";

    let renderer = "Software / Generic";
    try {
      const gl = await this._execFile("sh", ["-c", "eglinfo -B 2>/dev/null | sed -n 's/^OpenGL core profile renderer: //p' | head -n1"]).catch(() => "");
      if (gl.trim()) renderer = gl.trim();
    } catch {}

    return {
      osName,
      osVersion,
      osBuild,
      prettyName,
      kernelVersion: os.release(),
      arch: os.arch(),
      hostModel,
      cpuModel,
      cpuCores,
      totalRam: totalRamGb,
      hostname: os.hostname(),
      renderer
    };
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read user session environment overrides.", schema: z.object({}).optional() })
  async getEnvironmentOverrides() {
    const file = `${os.homedir()}/.config/environment.d/90-appmage.conf`;
    const values = {};
    if (await fileExistsSafe(file)) {
      const raw = await readFileSafe(file);
      if (raw) {
        for (const line of raw.split("\n")) {
          const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
          if (m) values[m[1]] = m[2];
        }
      }
    }
    return { values, path: file };
  }

  @rpcMethod({ permission: "system-only", description: "Write user session environment overrides.", schema: z.object({ values: z.record(z.string()) }) })
  async saveEnvironmentOverrides({ values }) {
    const dir = `${os.homedir()}/.config/environment.d`;
    await mkdir(dir, { recursive: true });
    const clean = Object.entries(values).filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
    await writeFile(`${dir}/90-appmage.conf`, clean.map(([key, value]) => `${key}=${String(value).replace(/[\r\n]/g, "")}`).join("\n") + "\n", { mode: 0o600 });
    return { success: true, reloginRequired: true };
  }

  @rpcMethod({ permission: "system-only", check: "SystemRpc.getSystemInfo", description: "Set the static system hostname through systemd-hostnamed.", schema: z.object({ hostname: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$/) }) })
  async setHostname({ hostname }) { return (await this.appServer.getService("SystemBusSettingsService")).setHostname(hostname); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List SANE scanners, excluding webcam pseudo-scanners.", ownerApps: ["org.appmage.Scanner", "org.appmage.Settings"], schema: z.object({}).optional() })
  async getScanners() {
    const output = await this._execFile("scanimage", ["-f", "%d|%v|%m|%t%n"]).catch(() => "");
    return output.split("\n").filter(Boolean).map(line => { const [device, vendor, model, type] = line.split("|"); return { device, vendor, model, type }; }).filter(scanner => !scanner.device.startsWith("v4l:"));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", description: "Scan one page to the user's Pictures/Scans directory.", ownerApps: ["org.appmage.Scanner", "org.appmage.Settings"], schema: z.object({ device: z.string(), resolution: z.number().int().min(75).max(1200), mode: z.enum(["Color", "Gray", "Lineart"]) }) })
  async scanDocument({ device, resolution, mode }) {
    return this._scanToDirectory({ device, resolution, mode }, path.join((await readUserDirectories(os.homedir())).pictures, "Scans"));
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Read back one Scanner-created PNG in the current user's Pictures/Scans directory.", ownerApps: ["org.appmage.Scanner", "org.appmage.Settings"], schema: z.object({ fileName: z.string().regex(/^Scan-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-[0-9a-f-]{36}\.png$/) }) })
  async getScanArtifactStatus({ fileName }) {
    return this._scanArtifactStatus(path.join((await readUserDirectories(os.homedir())).pictures, "Scans"), fileName);
  }

  async _scanArtifactStatus(directory, fileName) {
    const filePath = path.join(directory, fileName);
    let image;
    try {
      image = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (error.code === "ENOENT") return { exists: false, fileBytes: 0, validPngHeader: false };
      throw error;
    }
    try {
      const header = Buffer.alloc(8);
      const read = await image.read(header, 0, header.length, 0);
      const details = await image.stat();
      return {
        exists: details.isFile(),
        fileBytes: details.isFile() ? details.size : 0,
        validPngHeader: details.isFile() && details.size > 8 && read.bytesRead === 8 && header.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      };
    } finally {
      await image.close();
    }
  }

  async _scanToDirectory({ device, resolution, mode }, directory, spawnScan = spawn) {
    await mkdir(directory, { recursive: true });
    const filePath = path.join(directory, `Scan-${getTimestamp()}-${randomUUID()}.png`);
    const partialPath = `${filePath}.partial`;
    let published = false;
    try {
      const child = spawnScan("scanimage", [`--device-name=${device}`, "--resolution", String(resolution), "--mode", mode, "--format=png"], { env: childEnvironment() });
      const output = createWriteStream(partialPath, { mode: 0o600, flags: "wx" });
      let stderr = "";
      child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(0, 4096); });
      const exited = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", code => code === 0 ? resolve() : reject(new Error(stderr || `scanimage exited ${code}`)));
      });
      const results = await Promise.allSettled([pipeline(child.stdout, output), exited]);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
      const image = await open(partialPath, "r");
      let fileBytes;
      try {
        const header = Buffer.alloc(8);
        const read = await image.read(header, 0, header.length, 0);
        fileBytes = (await image.stat()).size;
        if (read.bytesRead !== 8 || !header.equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || fileBytes <= 8) {
          throw new Error("scanimage did not produce a complete PNG header and image body");
        }
      } finally {
        await image.close();
      }
      const durable = await open(partialPath, "r");
      try { await durable.sync(); } finally { await durable.close(); }
      await link(partialPath, filePath);
      published = true;
      await unlink(partialPath);
      return { success: true, path: filePath, fileBytes };
    } catch (error) {
      if (!published) await unlink(partialPath).catch(cleanupError => {
        if (cleanupError.code !== "ENOENT") throw cleanupError;
      });
      throw error;
    }
  }
}

