import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "child_process";
import { promisify } from "util";
import OSIdentityService from "./OSIdentityService.js";
import { readLinkedLogins } from "../helpers/linked-login.js";
import { IncusProvider } from "./machines/providers/IncusProvider.js";

const execFileAsync = promisify(execFile);

// Homes are homed "subvolume" homes sharing the drive (0.2 machines may still have "directory"
// homes). Encryption is the computer's, not the home's (disk-encryption-and-home-storage.md §4).
const ROOT1 = ["org.appmage.Root1", "/org/appmage/Root1", "org.appmage.Root1"];

// Root1's error names are stable and carry no secret; never pass homed's or cryptsetup's text on.
const RESET_ERRORS = {
  BadSecret: "That recovery key doesn't open this computer's drive.",
  RateLimited: "Too many attempts. Wait a few minutes, then try again.",
  Busy: "This account is busy. Try again in a moment.",
  NotAuthorized: "Only an administrator's password can be reset with this computer's recovery key, from the login screen.",
  NotEncrypted: "This computer isn't encrypted, so it has no recovery key.",
  InvalidArgument: "That isn't a recovery key.",
};

export default class HomedUserService extends BaseService {
  async list() {
    const { stdout } = await execFileAsync("getent", ["passwd"], { timeout: 10000 });
    const users = stdout.trim().split("\n").map(line => {
      const [username, , uid, gid, gecos, home, shell] = line.split(":");
      return { username, uid: Number(uid), gid: Number(gid), realName: gecos || "", home, shell, managedByHomed: false };
    }).filter(user => user.uid > 0
      && user.uid < 65534
      && !["nologin", "false"].includes(user.shell.split("/").pop())
      && (user.uid >= 1000 || user.home.endsWith(".homedir")));
    for (const user of users) {
      try {
        const { stdout: record } = await execFileAsync("homectl", ["inspect", user.username, "--json=short"], { timeout: 10000 });
        const parsed = JSON.parse(record);
        user.managedByHomed = true;
        user.isAdmin = (parsed.memberOf || []).includes("wheel");
        user.storage = parsed.storage;
        // A home folder limit (§5.7): homed applies diskSize as the subvolume's quota. Off (no
        // diskSize) by default; usage comes from homed's own status.
        if (Number.isFinite(parsed.diskSize)) user.homeLimit = parsed.diskSize;
        const usage = parsed.status?.diskUsage ?? parsed.diskUsage;
        if (Number.isFinite(usage)) user.diskUsage = usage;
        user.state = parsed.status?.state || parsed.state || "unknown";
        user.home = parsed.homeDirectory || parsed.home || user.home;
        if (parsed.realName) {
          user.realName = parsed.realName;
        }
      } catch {
        user.isAdmin = await this.inGroup(user.username, "wheel");
        user.storage = "classic";
        user.state = "active";
      }
    }
    return users;
  }

  create(username, options) { return this.mutate("create", username, options); }

  /** Delete an account. Its data is kept, root only, unless `erase` is exactly true
   * (user-home-persistence.md, "When an account is deleted").
   * Answers {data: "none" | "kept" | "erased" | "erasing"}. */
  remove(username, { erase = false } = {}) { return this.mutate("remove", username, { erase: erase === true }); }

  /** What stays after USERNAME is deleted, for the confirmation: whether this computer is joined to
   * an AppMage Account while this person has a login in one, and its virtual machines (null: unknown). canErase: erasing the data may be offered. */
  async removalNotes(username) {
    const { stdout } = await execFileAsync("getent", ["passwd", "--", username], { timeout: 10000 });
    const uid = Number(stdout.split(":")[2]);
    const [linked, supernet, virtualMachines, kept] = await Promise.all([
      readLinkedLogins(),
      this.appServer.getService("OSSupernet").catch(() => null),
      this.virtualMachines(),
      this.appServer.getService("DiskService").then(disk => disk.listKeptAccounts()).catch(() => null),
    ]);
    return { joined: supernet?.enrolled === true && linked.some(login => login.uid === uid), virtualMachines, canErase: kept?.canErase === true };
  }

  async virtualMachines(incus = new IncusProvider()) {
    try {
      let timer;
      const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Incus did not answer")), 5000); });
      const list = await Promise.race([incus.listInstancesStrict(), late]).finally(() => clearTimeout(timer));
      return list.filter(instance => instance.type === "virtual-machine").length;
    } catch {
      return null;
    }
  }

  updateProfile(username, options) { return this.mutate("profile", username, options); }
  updatePrivileges(username, isAdmin) { return this.mutate("privilege", username, { isAdmin }); }
  updatePassword(username, password, currentPassword = "") { return this.mutate("password", username, { password, currentPassword }); }
  /**
   * Forgot password on the login screen, for an administrator (disk-encryption-and-home-storage.md
   * §5.8, Q5): this computer's recovery key proves they may set a new password. Called straight on
   * the system bus, not through the session agent: the login screen's server has no desktop session
   * (so no agent), and Root1 admits only the greeter's UID, checks the key with cryptsetup over
   * stdin, backs off on wrong keys and audits without the key. Nothing travels in argv.
   */
  async resetWithRecoveryKey(username, { recoveryKey, password }) {
    if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(username)) throw new Error("Invalid username.");
    const { systemInterface } = await import("../helpers/system-bus.js");
    try {
      // cryptsetup derives the key on purpose slowly, and Root1 waits longer after wrong keys.
      const root = await systemInterface(...ROOT1, { timeoutMs: 180_000 });
      const reply = await root.DiskRecoveryPasswordReset(username, JSON.stringify({ recoveryKey, password }));
      return JSON.parse(reply || "{}");
    } catch (error) {
      const reason = String(error?.type || error?.name || "").split(".").pop();
      const failure = new Error(RESET_ERRORS[reason] || "The password could not be reset.");
      failure.code = RESET_ERRORS[reason] ? reason : "OperationFailed";
      throw failure;
    } finally {
      OSIdentityService.forgetLookups();
    }
  }

  /** Whether this computer's drive is encrypted, and its protection state (no secret in it). */
  async diskProtection() {
    const { systemInterface } = await import("../helpers/system-bus.js");
    const root = await systemInterface(...ROOT1);
    return JSON.parse((await root.DiskProtectionStatus()) || "{}");
  }

  /** An administrator sets or clears a home folder limit (§5.7); null clears it. */
  async setHomeLimit(username, bytes) {
    if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(username)) throw new Error("Invalid username.");
    const root = await this.appServer.getService("Root1ClientService");
    try {
      return await root.run(["user-home-limit", username, JSON.stringify({ bytes })], { domain: "User" });
    } finally {
      OSIdentityService.forgetLookups();
    }
  }

  updateMembership(username, group, enabled) { return this.mutate("membership", username, { group, enabled }); }

  async mutate(action, username, payload) {
    if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(username)) throw new Error("Invalid username.");
    const root = await this.appServer.getService("Root1ClientService");
    try {
      // Making or deleting an account waits for its programs, drives and home to be let go.
      const timeout = ["create", "remove"].includes(action) ? 900_000 : 180_000;
      return await root.run(["user-manage", action, username, JSON.stringify(payload)], { domain: "User", timeout });
    } finally {
      OSIdentityService.forgetLookups(); // users and admin rights read fresh after a change
    }
  }

  async manageGroup(action, groupName) {
    if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(groupName)) throw new Error("Invalid group name.");
    const root = await this.appServer.getService("Root1ClientService");
    try {
      return await root.run(["group-manage", action, groupName], { domain: "Group" });
    } finally {
      OSIdentityService.forgetLookups();
    }
  }

  async inGroup(username, group) {
    try { const { stdout } = await execFileAsync("id", ["-nG", username]); return stdout.trim().split(/\s+/).includes(group); } catch { return false; }
  }
}
