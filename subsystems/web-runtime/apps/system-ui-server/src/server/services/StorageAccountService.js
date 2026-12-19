import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { execFile } from "child_process";
import { promisify } from "util";
const run = promisify(execFile);

export default class StorageAccountService extends BaseService {
  async onServerStart() {
    this.appServer?.getEventManager?.()?.local?.on?.("online-accounts-changed", async (event) => {
      try {
        if (event?.action === "removed" && event?.accountId) {
          await this.notifyAccountRemoved(event.accountId, { force: true });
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

  async notifyAccountRemoved(accountId, options = {}) {
    return this.syncAccountState({ accountId, action: "removed", force: Boolean(options.force) });
  }

  listDrives() { return this.read(["storage-drive-list"]); }
  getDrive(id) { return this.read(["storage-drive-get", id]); }
  refreshDrive(id) { return this.read(["storage-drive-refresh", id]); }

  async refreshDriveForPath(targetPath) {
    const drives = await this.listDrives();
    const normalized = String(targetPath || "");
    const drive = drives.find(item => Object.values(item.mountPaths || { legacy: item.mountPath }).some(path => path && (normalized === path || normalized.startsWith(`${path}/`))));
    return drive ? this.refreshDrive(drive.driveId) : { success: false, reason: "not-cloud-drive" };
  }

  createDrive(payload) { return this.mutate(["storage-drive-create", JSON.stringify(payload)]); }
  setDriveAssignments(id, payload) { return this.mutate(["storage-drive-assign", id, JSON.stringify(payload)]); }
  setDriveEnabled(id, enabled) { return this.mutate([enabled ? "storage-drive-enable" : "storage-drive-disable", id]); }
  removeDrive(id) { return this.mutate(["storage-drive-remove", id]); }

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
