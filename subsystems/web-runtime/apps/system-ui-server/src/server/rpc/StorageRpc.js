import { BaseRpc, rpcMethod, sinceStart, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import * as recoveryKeys from "../helpers/recovery-key-vault.js";
// Folder sync and backup plans do not apply while trying AppMageOS (the availability resolver).
import { assertAvailable } from "../helpers/availability.js";
import * as ask from "../helpers/settings-questions.js";
const id = z.string().regex(/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-zA-Z._-]{1,128})$/);
const snapshotId = z.string().regex(/^[0-9a-f]{64}$/);

export default class StorageRpc extends BaseRpc {
  constructor(req,appServer){super(req,appServer);this.appId="org.appmage.Settings";}
  async service() { return this.appServer.getService("StorageAccountService"); }
  async mutate(context, operation, allowUserScope = false) {
    if (allowUserScope && (!context?.elevationToken || context?.elevationToken === "user-scope")) {
      return operation();
    }
    const elevation = await this.appServer.getService("OSElevationService");
    if (elevation && !elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["storage.manage"] })) {
      if (allowUserScope) return operation();
      throw new Error("Administrator elevation for this app and storage scope is required.");
    }
    return operation();
  }
  @rpcMethod({ risk: "read", permission: "system-only", description: "List administrator and user storage accounts.", schema: z.object({}).optional() })
  async listAccounts() {
    const list = await (await this.service()).list().catch(() => []);
    const accounts = Array.isArray(list) ? [...list] : [];

    const userAccountService = await this.appServer.getService("UserAccountService");
    if (userAccountService) {
      try {
        const onlineAccounts = userAccountService.listAccounts() || [];
        for (const oa of onlineAccounts) {
          const isStorageProvider = ["backblaze-b2", "s3", "s3-storage", "google", "nextcloud", "webdav", "dropbox", "onedrive"].includes(oa.providerId) || oa.category === "cloud_storage" || oa.services?.object_storage || oa.services?.files;
          if (isStorageProvider && !accounts.some(a => a.accountId === oa.id || a.accountId === oa.accountId)) {
            accounts.push({
              accountId: oa.id,
              label: oa.label || oa.displayName || oa.id,
              provider: oa.providerId || oa.provider,
              health: oa.health || (oa.status === "connected" ? "usable" : (oa.status === "error" ? "broken" : "usable")),
              scope: oa.scope || "user",
              assignedUid: oa.assignedUid,
              endpoint: oa.config?.endpoint || "",
              bucket: oa.config?.bucket || "",
              region: oa.config?.region || ""
            });
          }
        }
      } catch {}
    }
    return accounts;
  }
  @rpcMethod({ risk: "read", permission: "system-only", description: "Get one storage account.", schema: z.object({ accountId: id }) })
  async getAccount({ accountId }) {
    const systemAcc = await (await this.service()).get(accountId).catch(() => null);
    if (systemAcc) return systemAcc;
    const userAccountService = await this.appServer.getService("UserAccountService");
    if (userAccountService) {
      const oa = userAccountService.getAccount(accountId);
      if (oa) {
        return {
          accountId: oa.id,
          label: oa.label || oa.displayName || oa.id,
          provider: oa.providerId || oa.provider,
          health: oa.health || (oa.status === "connected" ? "usable" : "usable"),
          scope: oa.scope || "user",
          assignedUid: oa.assignedUid,
          endpoint: oa.config?.endpoint || "",
          bucket: oa.config?.bucket || "",
          region: oa.config?.region || ""
        };
      }
    }
    return null;
  }
  @rpcMethod({ destinations: { endpoint: "fetch" }, permission: "system-only", description: "Add and validate an S3-compatible storage account.", schema: z.object({
    label:z.string().min(1).max(80), provider:z.enum(["s3","backblaze-b2"]), endpoint:z.string().min(9).max(512).optional(),
    region:z.string().min(1).max(32).optional(), bucket:z.string().min(3).max(63).optional(), prefix:z.string().max(512).optional(),
    accessKeyId:z.string().min(3).max(256), secretAccessKey:z.string().min(8).max(512)
  }) })
  async addAccount(payload,context) { return this.mutate(context,async()=>(await this.service()).add(payload), true); }
  @rpcMethod({ permission: "system-only", description: "Consume a one-time root-staged storage credential file.", schema: z.object({ importId:id }) })
  async importStagedAccount({ importId },context) { return this.mutate(context,async()=>(await this.service()).importStaged(importId)); }
  @rpcMethod({ risk: "local-write", permission: "system-only", description: "Revalidate a storage account.", schema: z.object({ accountId:id }) })
  async validateAccount({ accountId },context) { return this.mutate(context,async()=>(await this.service()).validate(accountId), true); }
  @rpcMethod({ permission: "system-only", description: "Revoke an unreferenced storage account.", schema: z.object({ accountId:id }) })
  async revokeAccount({ accountId },context) { return this.mutate(context,async()=>(await this.service()).revoke(accountId), true); }
  @rpcMethod({ risk: "read", permission: "system-only", description: "List persistent Cloud Drives.",
    intents: ["which cloud drives do I have"], schema: z.object({}).optional() })
  async listDrives() { return (await this.service()).listDrives(); }
  @rpcMethod({ risk: "read", permission: "system-only", description: "Get one persistent Cloud Drive.", schema: z.object({ driveId:id }) })
  async getDrive({ driveId }) { return (await this.service()).getDrive(driveId); }
  @rpcMethod({ permission: "system-only", description: "Read a Cloud Drive's folders again from the cloud, so files changed elsewhere show here now. The drive has to be on.",
    intents: ["read the cloud drive again"], schema: z.object({ driveId:id }) })
  async refreshDrive({ driveId }) { return (await this.service()).refreshDrive(driveId); }
  @rpcMethod({ permission: "system-only", description: "Show a storage account's files as a Cloud Drive in Files, for selected users or everyone. It stays set up after a restart.", schema: z.object({
    label:z.string().min(1).max(80), accountId:id, assignedUid:z.number().int().min(1).max(2147483647).optional(),assignmentMode:z.enum(["selected","all-users"]).optional(),assignedUids:z.array(z.number().int().min(1).max(2147483647)).max(256).optional(),
    enabled:z.boolean().optional(), cacheMode:z.enum(["minimal","writes","full"]).optional()
  }) })
  async createDrive(payload,context) {
    return this.mutate(context, async () => {
      const storageService = await this.service();
      await this.materializeStorageAccount(storageService, payload.accountId);
      return storageService.createDrive(payload);
    }, true);
  }

  /**
   * Cloud Drives / Sync / Backup bind to an Online Account id. Root1's storage
   * account store is a separate credential vault; ensure the referenced Online
   * Account is mirrored into it (id-for-id) before a Root1 storage record can
   * reference it. Every create that names an accountId (drive, sync policy,
   * home sync, backup) calls this: Settings lists Online Accounts in all four
   * dialogs, so without it a backup or sync on an Online Account failed with
   * "Invalid backup policy." (2026-12-09). Idempotent and safe for non-storage providers (no-op).
   */
  async materializeStorageAccount(storageService, accountId) {
    if (!accountId) return;
    const userAccountService = await this.appServer.getService("UserAccountService");
    if (!userAccountService) return;
    let oa = null;
    try { oa = await userAccountService.getAccount(accountId); } catch { oa = null; }
    if (!oa) return;
    const providerId = oa.providerId || oa.provider;
    if (!["backblaze-b2", "s3", "s3-storage"].includes(providerId)) return;
    const rootAcc = await storageService.get(accountId).catch(() => null);
    if (rootAcc) return;
    const creds = await userAccountService.getCredentials(oa.id).catch((err) => {
      this.log?.warn?.(`materializeStorageAccount: getCredentials failed for ${oa.id}: ${err.message}`);
      return null;
    });
    if (!creds) {
      this.log?.warn?.(`materializeStorageAccount: no credentials available for online account ${oa.id}`);
      return;
    }
    // Non-secret connection details may live in the account config or, on
    // accounts saved by older form handlers, alongside the credentials.
    const cfg = oa.config || {};
    const endpoint = cfg.endpoint || creds.endpoint;
    const bucket = cfg.bucket || creds.bucket;
    const prefix = cfg.prefix || creds.prefix;
    const region = cfg.region || creds.region;
    if (!bucket) {
      throw new Error(`Storage account "${oa.label || oa.id}" has no bucket configured. Open it in Online Accounts and set a Default Bucket.`);
    }
    const addPayload = {
      accountId: oa.id,
      label: oa.label || oa.displayName || oa.id,
      provider: providerId === "s3-storage" ? "s3" : providerId,
      bucket,
      accessKeyId: creds.accessKeyId || creds.keyId,
      secretAccessKey: creds.secretAccessKey || creds.applicationKey
    };
    if (endpoint) addPayload.endpoint = endpoint;
    if (region) addPayload.region = region;
    if (prefix) addPayload.prefix = prefix;
    try {
      await storageService.add(addPayload);
    } catch (err) {
      this.log?.warn?.(`materializeStorageAccount: storage-account-add failed for ${oa.id}: ${err.message}`);
      throw new Error(`Could not prepare storage account: ${err.message}`);
    }
    // Root1 validates a new account in a job. A drive started (or a backup run) before that
    // job finishes fails with "storage account is not usable" (2026-12-09: the first Cloud Drive
    // on a fresh B2 account reported "Cloud Drive transition failed"), so wait for the verdict.
    await this.waitForValidation(storageService, accountId);
  }

  async waitForValidation(storageService, accountId, { attempts = 60, delayMs = 500 } = {}) {
    for (let i = 0; i < attempts; i++) {
      const account = await storageService.get(accountId).catch(() => null);
      if (account && account.health !== "validating") return account;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return null;
  }
  @rpcMethod({ permission: "system-only",description:"Choose who on this computer sees a Cloud Drive: selected users or everyone.",
    intents: ["who may see a cloud drive"],schema:z.object({driveId:id,assignmentMode:z.enum(["selected","all-users"]),assignedUids:z.array(z.number().int().min(1).max(2147483647)).max(256)})})
  async setDriveAssignments({driveId,...payload},context){return this.mutate(context,async()=>(await this.service()).setDriveAssignments(driveId,payload), true);}
  @rpcMethod({ permission: "system-only", description: "Turn a Cloud Drive on or off. Off, it is not shown in Files; it stays set up.",
    intents: ["turn a cloud drive off", "turn a cloud drive on"], schema: z.object({ driveId:id, enabled:z.boolean() }) })
  async setDriveEnabled({ driveId, enabled },context) { return this.mutate(context,async()=>(await this.service()).setDriveEnabled(driveId, enabled), true); }
  @rpcMethod({ permission: "system-only", description: "Remove a Cloud Drive from this computer. The files in the cloud stay. Refused while files still wait to be uploaded (waitingUploads).",
    intents: ["disconnect a cloud drive", "take a cloud drive off this computer"], schema: z.object({ driveId:id }) })
  async removeDrive({ driveId },context) { return this.mutate(context,async()=>(await this.service()).removeDrive(driveId), true); }
  @rpcMethod({ intents: ["how many files still wait for upload"], permission: "system-only", risk: "read", description: "How many files of a Cloud Drive are still waiting to be uploaded from this computer.", schema: z.object({ driveId:id }) })
  async waitingUploads({ driveId }) { return { files: await (await this.service()).uploadsWaiting({ driveId }) }; }
  @rpcMethod({ permission: "system-only", asksPerson: { says: ask.removeDriveAnyway }, risk: "destructive", description: "Remove a Cloud Drive and lose the files that are not uploaded yet: the person's answer in Settings.", schema: z.object({ driveId:id }) })
  async removeDriveAnyway({ driveId },context) { return this.mutate(context,async()=>(await this.service()).removeDriveAnyway(driveId), true); }
  @rpcMethod({ risk: "read", permission: "system-only", description:"List the folder syncs of this computer: folder, storage account, direction, state and when each last ran.",
    intents: ["which folders are synced with the cloud"],schema:z.object({}).optional() })
  async listSyncPolicies(){return (await this.service()).listSyncPolicies();}
  @rpcMethod({ risk: "read", permission: "system-only", description:"Get one general Sync policy.",schema:z.object({policyId:id}) })
  async getSyncPolicy({policyId}){return (await this.service()).getSyncPolicy(policyId);}
  @rpcMethod({ paths: { relativePath: "read-tree" }, permission: "system-only", description:"Create a brokered general Sync policy.",schema:z.object({
    label:z.string().min(1).max(80),accountId:id,sourceKind:z.enum(["shared-data","user-home"]),assignedUid:z.number().int().min(1).max(2147483647).optional(),
    relativePath:z.string().max(512),remotePrefix:z.string().max(512).optional(),mode:z.enum(["two-way","upload-replica","download-replica"]),
    deleteLimit:z.number().int().min(0).max(10000).optional(),ignoreRules:z.array(z.string().min(1).max(512)).max(128).optional(),enabled:z.boolean().optional()
  }) })
  async createSyncPolicy(payload,context){await assertAvailable("feature:fileSync");return this.mutate(context,async()=>{const storageService=await this.service();await this.materializeStorageAccount(storageService,payload.accountId);return storageService.createSyncPolicy(payload);}, true);}
  @rpcMethod({ paths: { "policies[].relativePath": "read-tree" }, permission: "system-only",description:"Set up one or more folder syncs between this computer and a storage account, all of them or none. Each one is initialized before its first run.",schema:z.object({policies:z.array(z.object({label:z.string().min(1).max(80),accountId:id,sourceKind:z.enum(["shared-data","user-home"]),assignedUid:z.number().int().min(1).max(2147483647).optional(),relativePath:z.string().max(512),remotePrefix:z.string().max(512).optional(),mode:z.enum(["two-way","upload-replica","download-replica"]),deleteLimit:z.number().int().min(0).max(10000).optional(),ignoreRules:z.array(z.string().min(1).max(512)).max(128).optional(),enabled:z.boolean().optional()})).min(1).max(64)})})
  async createSyncPolicies({policies},context){await assertAvailable("feature:fileSync");return this.mutate(context,async()=>{const storageService=await this.service();for(const accountId of new Set(policies.map(p=>p.accountId)))await this.materializeStorageAccount(storageService,accountId);return storageService.createSyncPolicies(policies);}, true);}
  @rpcMethod({ permission: "system-only",description:"Prepare a new folder sync for its first run (initializeSyncPolicy), or repair one whose two sides have to be compared again.",schema:z.object({policyId:id})})
  async initializeSyncPolicy({policyId},context){await assertAvailable("feature:fileSync");return this.mutate(context,async()=>(await this.service()).initializeSyncPolicy(policyId), true);}
  @rpcMethod({ permission: "system-only",description:"Sync one folder now. It runs as a task; the result is in Tasks.",
    intents: ["sync a folder now"],schema:z.object({policyId:id})})
  async runSyncPolicy({policyId},context){return this.mutate(context,async()=>(await this.service()).runSyncPolicy(policyId), true);}
  @rpcMethod({ permission: "system-only",description:"Turn a folder sync on or off.",
    intents: ["pause the folder sync", "turn a folder sync on"],schema:z.object({policyId:id,enabled:z.boolean()})})
  async setSyncPolicyEnabled({policyId,enabled},context){return this.mutate(context,async()=>(await this.service()).setSyncPolicyEnabled(policyId,enabled), true);}
  @rpcMethod({ permission: "system-only",description:"Remove a folder sync. The files on this computer and in the cloud stay.",
    intents: ["remove a folder sync", "stop syncing a folder"],schema:z.object({policyId:id})})
  async removeSyncPolicy({policyId},context){return this.mutate(context,async()=>(await this.service()).removeSyncPolicy(policyId), true);}
  @rpcMethod({ risk: "read", permission: "system-only",description:"List configured User Home Sync profiles.",schema:z.object({}).optional()})
  async listHomeSync(){return (await this.service()).listHomeSync();}
  @rpcMethod({ risk: "read", permission: "system-only",description:"Get a User Home Sync profile.",schema:z.object({homeSyncId:id})})
  async getHomeSync({homeSyncId}){return (await this.service()).getHomeSync(homeSyncId);}
  @rpcMethod({ permission: "system-only",description:"Configure managed homed-aware User Home Sync policies.",schema:z.object({
    accountId:id,assignedUid:z.number().int().min(1).max(2147483647),classes:z.array(z.enum(["desktop","documents","pictures","music","videos"])).min(1).max(5),
    enabled:z.boolean().optional(),remotePrefix:z.string().max(512).optional(),deleteLimit:z.number().int().min(0).max(10000).optional(),ignoreRules:z.array(z.string().min(1).max(512)).max(128).optional()
  })})
  async createHomeSync(payload,context){return this.mutate(context,async()=>{const storageService=await this.service();await this.materializeStorageAccount(storageService,payload.accountId);return storageService.createHomeSync(payload);}, true);}
  @rpcMethod({ permission: "system-only",description:"Explicitly initialize all managed User Home Sync policies.",schema:z.object({homeSyncId:id})})
  async initializeHomeSync({homeSyncId},context){return this.mutate(context,async()=>(await this.service()).initializeHomeSync(homeSyncId), true);}
  @rpcMethod({ permission: "system-only",description:"Run all managed User Home Sync policies while homed is active.",schema:z.object({homeSyncId:id})})
  async runHomeSync({homeSyncId},context){return this.mutate(context,async()=>(await this.service()).runHomeSync(homeSyncId), true);}
  @rpcMethod({ permission: "system-only",description:"Enable or disable User Home Sync.",schema:z.object({homeSyncId:id,enabled:z.boolean()})})
  async setHomeSyncEnabled({homeSyncId,enabled},context){return this.mutate(context,async()=>(await this.service()).setHomeSyncEnabled(homeSyncId,enabled), true);}
  @rpcMethod({ risk: "read", permission: "system-only",description:"List the backup plans of this computer: what each backs up, where, when, its state and its backups (snapshots) with their dates.",
    intents: ["which backups do I have", "when was the last backup"],schema:z.object({}).optional()})
  async listBackups(){return (await this.service()).listBackups();}
  @rpcMethod({ risk: "read", permission: "system-only",description:"Get one backup policy.",schema:z.object({backupId:id})})
  async getBackup({backupId}){return (await this.service()).getBackup(backupId);}
  @rpcMethod({ paths: { "sources[].relativePath": "read-tree" }, permission: "system-only",description:"Make a backup plan: what is backed up (home folder, a folder, Machines), to which storage account, how often and how long backups are kept. Backups are encrypted.",schema:z.object({
    label:z.string().min(1).max(80),accountId:id,sources:z.array(z.object({classId:z.enum(["machine-config","appmage-state","shared-data","user-home","android-user-data","box-home"]),boxId:z.string().uuid().optional(),assignedUid:z.number().int().min(1).max(2147483647).optional(),relativePath:z.string().max(512).optional()})).min(1).max(32),ignoreRules:z.array(z.string().min(1).max(512)).max(128).optional(),
    schedule:z.union([z.enum(["manual","daily","weekly"]),z.object({mode:z.enum(["manual","daily","weekly","interval"]),time:z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),weekdays:z.array(z.number().int().min(0).max(6)).max(7).optional(),every:z.number().int().min(1).max(168).optional(),unit:z.enum(["hours","days","weeks"]).optional()})]).optional(),retention:z.enum(["standard","extended"]).optional(),requireExternalPower:z.boolean().optional(),allowMetered:z.boolean().optional(),enabled:z.boolean().optional(),remotePrefix:z.string().max(512).optional()
  })})
  async createBackup(payload,context){await assertAvailable("feature:backupSchedule");return this.mutate(context,async()=>{const storageService=await this.service();await this.materializeStorageAccount(storageService,payload.accountId);return storageService.createBackup(payload);}, true);}

  // A backup plan's recovery passphrase. Shown first (RecoveryKeyRpc.prepare, purpose
  // "backup"), added to the repository (restic key add, Root1 BackupAddRecoveryKey) only after the
  // person confirmed they stored it. A plan whose repository is still being created gets it as soon
  // as the repository is ready. agent: false: the Assistant never handles a recovery key.
  @rpcMethod({ permission: "system-only", agent: false, closed: "secret", sensitive: true, risk: "privileged",
    description: "Add the recovery passphrase the person just saved (newRecoveryKeyId from RecoveryKeyRpc.prepare) to a backup plan, so it opens on another computer. Human-only.",
    schema: z.object({ backupId: id, newRecoveryKeyId: z.string().uuid() })
  })
  async addBackupRecoveryKey({ backupId, newRecoveryKeyId }, context) {
    const passphrase = recoveryKeys.consume(newRecoveryKeyId, "backup");
    if (!passphrase) throw new Error("The recovery key expired; create it again.");
    return this.mutate(context, async () => {
      const storageService = await this.service();
      const plan = await storageService.getBackup(backupId);
      if (plan?.repositoryState === "ready") return storageService.addBackupRecoveryKey(backupId, passphrase);
      addWhenReady(storageService, backupId, passphrase, this.log);
      return { queued: true, waitingFor: "repository-ready" };
    }, true);
  }

  @rpcMethod({ paths: { "sources[].relativePath": "read-tree" }, permission: "system-only", agent: false, closed: "secret", sensitive: true, risk: "privileged",
    description: "Attach an existing backup on this computer (after a reinstall or a new disk) with its backup ID and recovery passphrase from the saved recovery key. Human-only.",
    schema: z.object({
    label:z.string().min(1).max(80),accountId:id,sources:z.array(z.object({classId:z.enum(["machine-config","appmage-state","shared-data","user-home","android-user-data","box-home"]),boxId:z.string().uuid().optional(),assignedUid:z.number().int().min(1).max(2147483647).optional(),relativePath:z.string().max(512).optional()})).min(1).max(32),ignoreRules:z.array(z.string().min(1).max(512)).max(128).optional(),
    schedule:z.union([z.enum(["manual","daily","weekly"]),z.object({mode:z.enum(["manual","daily","weekly","interval"]),time:z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),weekdays:z.array(z.number().int().min(0).max(6)).max(7).optional(),every:z.number().int().min(1).max(168).optional(),unit:z.enum(["hours","days","weeks"]).optional()})]).optional(),retention:z.enum(["standard","extended"]).optional(),requireExternalPower:z.boolean().optional(),allowMetered:z.boolean().optional(),enabled:z.boolean().optional(),remotePrefix:z.string().max(512).optional()
  }).extend({ attachRepositoryId: z.string().uuid(), recoveryPassphrase: z.string().min(12).max(1024) })
  })
  async attachBackup({ attachRepositoryId, recoveryPassphrase, ...payload }, context) {
    // Keys this OS made are typed back in any case or grouping; homed's form is restored first.
    const passphrase = recoveryKeys.normalizeRecoveryKey(recoveryPassphrase) || recoveryPassphrase.trim();
    return this.mutate(context, async () => {
      const storageService = await this.service();
      await this.materializeStorageAccount(storageService, payload.accountId);
      return storageService.createBackup({ ...payload, attachRepositoryId, recoveryPassphrase: passphrase });
    }, true);
  }
  @rpcMethod({ permission: "system-only",description:"Prepare a new backup plan's storage before its first backup.",schema:z.object({backupId:id})})
  async initializeBackup({backupId},context){return this.mutate(context,async()=>(await this.service()).initializeBackup(backupId), true);}
  @rpcMethod({ permission: "system-only",intents:["make a backup", "back up my files", "back up now"],description:"Back up now with one backup plan. It runs as a task; the result is in Tasks.",schema:z.object({backupId:id})})
  async runBackup({backupId},context){return this.mutate(context,async()=>(await this.service()).runBackup(backupId), true);}
  @rpcMethod({ permission: "system-only",description:"Turn a backup plan's schedule on or off. Backups that exist stay.",
    intents: ["pause the backups", "turn the backup schedule on"],schema:z.object({backupId:id,enabled:z.boolean()})})
  async setBackupEnabled({backupId,enabled},context){return this.mutate(context,async()=>(await this.service()).setBackupEnabled(backupId,enabled), true);}
  @rpcMethod({ permission: "system-only",description:"Remove a backup plan and its key from this computer. The backups in the cloud stay; without the saved recovery key they can't be opened.",
    intents: ["remove a backup plan"],schema:z.object({backupId:id})})
  async removeBackup({backupId},context){return this.mutate(context,async()=>(await this.service()).removeBackup(backupId), true);}
  @rpcMethod({ permission: "system-only",description:"Read the list of a plan's backups again from the storage.",schema:z.object({backupId:id})})
  async refreshBackupSnapshots({backupId},context){return this.mutate(context,async()=>(await this.service()).refreshBackupSnapshots(backupId), true);}
  @rpcMethod({ permission: "system-only", risk: "destructive",description:"Delete a plan's old backups that its history setting no longer keeps.",schema:z.object({backupId:id})})
  async maintainBackup({backupId},context){return this.mutate(context,async()=>(await this.service()).maintainBackup(backupId), true);}
  @rpcMethod({ risk: "local-write", permission: "system-only",description:"Check that a plan's backups are complete and readable. Changes nothing in them.",
    intents: ["are my backups in order", "check the backup"],schema:z.object({backupId:id})})
  async checkBackup({backupId},context){return this.mutate(context,async()=>(await this.service()).checkBackup(backupId), true);}
  @rpcMethod({ permission: "system-only",description:"Start restoring a backup: its files are fetched to a protected place. After a security scan (SecurityRpc.scanRestore) the person puts them back in Settings › Backup.",schema:z.object({backupId:id,snapshotId})})
  async stageBackupRestore({backupId,snapshotId},context){return this.mutate(context,async()=>(await this.service()).stageBackupRestore(backupId,snapshotId), true);}
  // Human-only (agent:false): it writes into the person's home, and "replace" overwrites files.
  @rpcMethod({ permission: "system-only", risk: "destructive", asksPerson: { says: ask.releaseRestore }, description:"Put a scanned restore's files back into the home: a new Restored folder, or replace originals keeping the old versions in that folder.",schema:z.object({restoreId:id,mode:z.enum(["folder","replace"])})})
  async releaseBackupRestore({restoreId,mode},context){return this.mutate(context,async()=>(await this.service()).releaseBackupRestore(restoreId,mode), true);}
  @rpcMethod({ permission: "system-only",description:"Open a plan's backups as read-only folders, to look into them or copy single files. Closes by itself when not used.",
    intents: ["look into a backup"],schema:z.object({backupId:id})})
  async openBackupBrowser({backupId},context){return this.mutate(context,async()=>(await this.service()).openBackupBrowser(backupId), true);}
  @rpcMethod({ permission: "system-only",description:"Close a read-only backup browser.",schema:z.object({backupId:id})})
  async closeBackupBrowser({backupId},context){return this.mutate(context,async()=>(await this.service()).closeBackupBrowser(backupId), true);}
}

// Backup plans whose recovery passphrase waits for their repository (created by an initialize job):
// polled for up to 15 minutes, then the passphrase is forgotten and the plan shows "no recovery key"
// with a button to make one. In memory only.
const pendingRecovery = new Map();
function addWhenReady(storageService, backupId, passphrase, log, { intervalMs = 3000, limitMs = 15 * 60 * 1000 } = {}) {
  if (pendingRecovery.has(backupId)) clearTimeout(pendingRecovery.get(backupId));
  const started = sinceStart();
  const tick = async () => {
    try {
      const plan = await storageService.getBackup(backupId);
      if (plan?.repositoryState === "ready") {
        pendingRecovery.delete(backupId);
        await storageService.addBackupRecoveryKey(backupId, passphrase);
        return;
      }
    } catch (error) {
      log?.warn?.("Backup recovery key not added yet", { backupId, message: error?.message });
    }
    if (sinceStart() - started > limitMs) { pendingRecovery.delete(backupId); log?.warn?.("Backup recovery key dropped: repository never became ready", { backupId }); return; }
    pendingRecovery.set(backupId, setTimeout(tick, intervalMs));
  };
  pendingRecovery.set(backupId, setTimeout(tick, intervalMs));
}
