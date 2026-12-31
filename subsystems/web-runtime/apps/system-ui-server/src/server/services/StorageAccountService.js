import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "child_process";
import { promisify } from "util";
import { refuseAgentWithoutYes } from "../helpers/agent-actor.js";
const run = promisify(execFile);

export default class StorageAccountService extends BaseService {
  async onServerStart() {
    this.appServer?.getEventManager?.()?.local?.on?.("online-accounts-changed", async (event) => {
      try {
        if (event?.action === "removed" && event?.accountId) {
          await this.notifyAccountRemoved(event.accountId);
        } else if (event?.action === "updated" && event?.account?.accountId) {
          const action = event.account.paused ? "paused" : "resumed";
          await this.syncAccountState({ accountId: event.account.accountId, action });
        }
      } catch (err) {
        this.log?.warn?.(`Error handling online-accounts-changed event in Storage: ${err.message}`);
      }
    });
  }

  async read(args) {
    const { stdout } = await run("/usr/lib/appmage/appmage-rootctl", args, { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  list() { return this.read(["storage-account-list"]); }
  get(id) { return this.read(["storage-account-get", id]); }

  async mutate(args) {
    const root = await this.appServer.getService("Root1ClientService");
    return root.run(args, { timeout: 60_000, domain: "Storage" });
  }

  add(payload) { return this.mutate(["storage-account-add", JSON.stringify(payload)]); }
  importStaged(importId) { return this.mutate(["storage-account-import", importId]); }
  validate(id) { return this.mutate(["storage-account-validate", id]); }
  revoke(id) { return this.mutate(["storage-account-revoke", id]); }

  async syncAccountState(payload) {
    try {
      return await this.mutate(["storage-account-sync-state", JSON.stringify(payload)]);
    } catch (err) {
      this.log?.warn?.(`Failed to sync storage account state to Root1: ${err.message}`);
      return { success: false, reason: err.message };
    }
  }

  // The session agent accepts these two fields only.
  async notifyAccountRemoved(accountId) {
    return this.syncAccountState({ accountId, action: "removed" });
  }

  listDrives() { return this.read(["storage-drive-list"]); }
  getDrive(id) { return this.read(["storage-drive-get", id]); }
  refreshDrive(id) { return this.read(["storage-drive-refresh", id]); }

  /** What of these items (paths inside the drive) is waiting for its upload, and what the service has: drive_uploads.py. */
  async driveUploads(id, items) {
    const asking = this._driveQuestions ||= new Map(); // Root1 answers one question for a drive at a time: two moves take turns
    const mine = (asking.get(id) || Promise.resolve()).catch(() => {}).then(() => this.askDriveUploads(id, items));
    asking.set(id, mine);
    try { return await mine; } finally { if (asking.get(id) === mine) asking.delete(id); }
  }

  async askDriveUploads(id, items) {
    const { stdout } = await run("/usr/lib/appmage/appmage-rootctl", ["storage-drive-uploads", id, JSON.stringify(items)], { timeout: 100_000, maxBuffer: 2 * 1024 * 1024 });
    return JSON.parse(stdout);
  }

  async refreshDriveForPath(targetPath) {
    const drives = await this.listDrives();
    const normalized = String(targetPath || "");
    const drive = drives.find(item => Object.values(item.mountPaths || { legacy: item.mountPath }).some(path => path && (normalized === path || normalized.startsWith(`${path}/`))));
    return drive ? this.refreshDrive(drive.driveId) : { success: false, reason: "not-cloud-drive" };
  }

  createDrive(payload) { return this.mutate(["storage-drive-create", JSON.stringify(payload)]); }
  setDriveAssignments(id, payload) { return this.mutate(["storage-drive-assign", id, JSON.stringify(payload)]); }
  setDriveEnabled(id, enabled) { return this.mutate([enabled ? "storage-drive-enable" : "storage-drive-disable", id]); }

  /** How many files are not uploaded yet: of a drive ({ driveId }), or of an account of this computer ({ uid }). */
  uploadsWaiting(query) {
    const mine = (this._counting || Promise.resolve()).catch(() => {}).then(() => this.read(["storage-uploads-waiting", JSON.stringify(query)])); // Root1 counts for a person once at a time
    this._counting = mine;
    return mine.then(({ files }) => files);
  }

  /** The files that wait would be lost with the drive, so it stays while there are any (Root1 refuses it too). */
  async refuseWhileUploading(driveId) {
    const files = await this.uploadsWaiting({ driveId });
    if (files) throw Object.assign(new Error(`${files} files are still waiting to be uploaded and would be lost. Only the person can decide that, in Settings › Cloud Drives.`), { code: "UPLOADS_WAITING", files });
  }

  async removeDrive(id) {
    await this.refuseWhileUploading(id);
    return this.mutate(["storage-drive-remove", id]);
  }

  /** Files that wait for their upload are lost: the person's decision only. */
  async removeDriveAnyway(id) {
    refuseAgentWithoutYes("StorageRpc.removeDriveAnyway");
    return this.mutate(["storage-drive-remove-anyway", id]);
  }

  listSyncPolicies() { return this.read(["sync-policy-list"]); }
  getSyncPolicy(id) { return this.read(["sync-policy-get", id]); }
  createSyncPolicy(payload) { return this.mutate(["sync-policy-create", JSON.stringify(payload)]); }
  createSyncPolicies(payload) { return this.mutate(["sync-policy-create-batch", JSON.stringify(payload)]); }
  initializeSyncPolicy(id) { return this.mutate(["sync-policy-initialize", id]); }
  runSyncPolicy(id) { return this.mutate(["sync-policy-run", id]); }

  async setSyncPolicyEnabled(id, enabled) {
    const result = await this.mutate([enabled ? "sync-policy-enable" : "sync-policy-disable", id]);
    this.appServer?.io?.emit("storage-sync-policies-changed", await this.listSyncPolicies());
    return result;
  }

  removeSyncPolicy(id) { return this.mutate(["sync-policy-remove", id]); }

  listHomeSync() { return this.read(["home-sync-list"]); }
  getHomeSync(id) { return this.read(["home-sync-get", id]); }
  createHomeSync(payload) { return this.mutate(["home-sync-create", JSON.stringify(payload)]); }
  initializeHomeSync(id) { return this.mutate(["home-sync-initialize", id]); }
  runHomeSync(id) { return this.mutate(["home-sync-run", id]); }
  setHomeSyncEnabled(id, enabled) { return this.mutate([enabled ? "home-sync-enable" : "home-sync-disable", id]); }

  listBackups() { return this.read(["backup-list"]); }
  getBackup(id) { return this.read(["backup-get", id]); }
  createBackup(payload) { return this.mutate(["backup-create", JSON.stringify(payload)]); }
  /** restic key add of a person-held passphrase (over the agent socket, never argv). */
  addBackupRecoveryKey(id, recoveryPassphrase) { return this.mutate(["backup-add-recovery-key", id, JSON.stringify({ recoveryPassphrase })]); }
  initializeBackup(id) { return this.mutate(["backup-initialize", id]); }
  runBackup(id) { return this.mutate(["backup-run", id]); }
  setBackupEnabled(id, enabled) { return this.mutate([enabled ? "backup-enable" : "backup-disable", id]); }
  removeBackup(id) { return this.mutate(["backup-remove", id]); }
  refreshBackupSnapshots(id) { return this.mutate(["backup-refresh-snapshots", id]); }
  maintainBackup(id) { return this.mutate(["backup-maintain", id]); }
  checkBackup(id) { return this.mutate(["backup-check", id]); }
  stageBackupRestore(id, snapshotId) { return this.mutate(["backup-restore-stage", id, snapshotId]); }
  releaseBackupRestore(restoreId, mode) { return this.mutate(["backup-restore-release", restoreId, mode]); }
  openBackupBrowser(id) { return this.mutate(["backup-browse-open", id]); }
  closeBackupBrowser(id) { return this.mutate(["backup-browse-close", id]); }
}
