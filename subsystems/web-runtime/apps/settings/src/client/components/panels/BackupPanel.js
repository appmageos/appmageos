import { escapeHtml } from "@appmage/app-sdk";
import { retentionWords, scheduleWords, stateWords, storageProblem, told } from "./helpers/storageWords.js";
import {storageReason,storageDataStyles,formatStorageTime,parseIgnoreRules,defaultHomeIgnoreRules,openStorageDialog} from "./StorageDataUi.js";
import { openRecoveryKeyReveal, openRecoveryKeyEntry, looksLikeRecoveryKey } from "@appmage/app-sdk/recovery-key";

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export default class BackupPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("BackupPanel") : (window.Logger ? new window.Logger("BackupPanel") : console));
  }

  static id="backup";static label="Backup & Restore";static icon="bi bi-shield-shaded";static position=136;static adminOnly=false;static immediate=true;
  constructor(){this.plans=[];this.accounts=[];this.users=[];this.me=NaN;this.shell=null;this.container=null;}
  t(key,params){return this.shell?.t?.(key,params)||key;} esc(value){return this.shell.escapeHtml(String(value??""));}
  async load(){const [plans,accounts,users,session]=await Promise.all([this.shell.rpc("StorageRpc.listBackups"),this.shell.rpc("StorageRpc.listAccounts"),this.shell.rpc("OSConfigurationRpc.getLoginUserRecords").catch(()=>[]),this.shell.rpc("DesktopSessionRpc.getSessionState").catch(()=>({}))]);this.plans=plans;this.accounts=accounts;this.users=users;this.me=Number(session?.uid);
    this.restoreTasks = [];
    // Every plan can be restored, not only Box homes: a home restore is scanned and then put back.
    if (plans.length) {
      const tasks = await this.shell.rpc("TaskRunnerRpc.listTasks", { restoresOnly: true }).catch(() => []);
      this.restoreTasks = tasks.filter(task => task.systemJob && ["storage.backup.restore-stage","security.scan-restore","storage.backup.restore-release"].includes(task.type));
    }
  }
  scanFor(plan) {
    const restore = this.restoreTasks?.find(task => task.type === "storage.backup.restore-stage" &&
      task.metadata?.backupId === plan.backupId && task.status === "completed");
    if (!restore) return null;
    const scan = this.restoreTasks.find(task => task.type === "security.scan-restore" && task.metadata?.restoreId === restore.id);
    const release = this.restoreTasks.find(task => task.type === "storage.backup.restore-release" && task.metadata?.restoreId === restore.id);
    return { restore, scan, release };
  }
  scanField(plan) {
    const entry = this.scanFor(plan);
    if (!entry) return "";
    const { restore, scan, release } = entry;
    const meta = restore.metadata || {};
    if (["clean","allowed-once"].includes(meta.securityState)) return this.releaseField(meta, release);
    if (restore.metadata.securityState !== "pending-scan") return "";
    if (["pending","running","paused"].includes(scan?.status)) return `<p class="sd-help">${this.t("Working…")}</p>`;
    // A scan that ended without an answer said nothing here, so the same button simply came back.
    const failed = scan?.status === "failed" ? `<p class="sd-help" role="status">${this.t("Not everything could be checked")}. ${this.t("The files stay locked until a scan has checked all of them.")}</p>` : "";
    return `${failed}<button class="settings-btn" data-action="scan">${this.t("Scan staged restore data before release")}</button>`;
  }
  // After a clean scan the restore is put back by the person (data-human-only): by default into a
  // new "Restored <date>" folder, or over the originals, keeping the replaced versions in that folder.
  releaseField(meta, release) {
    const boxes = meta.boxHomes?.length ? `<p class="sd-help">${this.t("Choose Restore Box home in Machines to create a fresh Box.")}</p>` : "";
    if (meta.releasedAt) {
      const folders = (meta.releasedTo || []).map(item => item.folder).filter(Boolean);
      const where = folders.length ? ` ${this.t("Replaced or kept files are in")} ${folders.map(name => `<code>${this.esc(name)}</code>`).join(", ")}.` : "";
      return `${boxes}<p class="sd-help" data-testid="backup-restore-released">${this.t("Restored files are back in the home.")}${where}</p>`;
    }
    if (["pending","running","paused"].includes(release?.status)) return `${boxes}<p class="sd-help">${this.t("Working…")}</p>`;
    if (!meta.stagedEntries) return boxes;
    return `${boxes}<div class="sd-actions" data-testid="backup-restore-release"><span class="sd-help">${this.t("The restore passed its security scan.")}</span>`
      + `<button class="settings-btn settings-btn-primary" data-action="release" data-mode="folder" data-human-only>${this.t("Put restored files back")}</button>`
      + `<button class="settings-btn" data-action="release" data-mode="replace" data-human-only>${this.t("Replace originals")}</button></div>`;
  }
  async render(shell,container){this.shell=shell;this.container=container;await this.load();const ready=this.plans.filter(p=>p.repositoryState==="ready").length;const snapshots=this.plans.reduce((n,p)=>n+(p.snapshots?.length||0),0);container.innerHTML=`<style>${storageDataStyles}</style><section class="sd-page" data-testid="backup-settings-panel"><header class="sd-hero"><div><h2 class="sd-title">${this.t("Backup & Restore")}</h2><p class="sd-subtitle" data-i18n="Encrypted, deduplicated protection for selected system data and folders across multiple users. Restore is always staged for security review.">Encrypted, deduplicated protection for selected system data and folders across multiple users. Restore is always staged for security review.</p></div><button class="settings-btn settings-btn-primary" data-action="create" data-requires="feature:backupSchedule"><i class="bi bi-plus-lg"></i> ${this.t("New backup plan")}</button><button class="settings-btn" data-action="attach"><i class="bi bi-box-arrow-in-down"></i> ${this.t("Attach an existing backup")}</button></header><p class="sd-help" data-testid="backup-keyring-note"><i class="bi bi-key"></i> ${this.t("Saved passwords restore from a backup only on this installation. To use them on another computer or after reinstalling, export your keyring in Wallet.")} <button class="settings-btn" data-action="open-wallet">${this.t("Open Wallet")}</button></p><div class="sd-summary"><div class="sd-stat"><strong>${this.plans.length}</strong><span>${this.t("Backup plans")}</span></div><div class="sd-stat"><strong>${ready}</strong><span>${this.t("Ready repositories")}</span></div><div class="sd-stat"><strong>${escapeHtml(snapshots)}</strong><span>${this.t("Indexed snapshots")}</span></div></div><section class="sd-section"><div class="sd-section-head"><h3>${this.t("Protection plans")}</h3><span class="sd-help" data-i18n="Schedules are systemd-driven; finite work appears in Tasks.">Schedules are systemd-driven; finite work appears in Tasks.</span></div><div class="sd-list">${this.plans.length?this.plans.map(p=>this.card(p)).join(""):this.empty()}</div></section></section>`;this.bind();this.watchActive();}
  // 2026-12-09: a running backup is finite work in Tasks, but this page drew it once and then kept
  // showing "queued" (and the old snapshot list) until it was opened again. While any plan is
  // queued or running, redraw every 3 s; stop when none is, or when Settings leaves this panel.
  watchActive(){clearTimeout(this._poll);this._poll=null;if(this._retired||!this.plans.some(p=>["queued","running"].includes(p.state)||["pending","running"].includes(this.scanFor(p)?.scan?.status)||["pending","running"].includes(this.scanFor(p)?.release?.status)))return;this._poll=setTimeout(()=>{if(this._retired||(this.shell?.activePanelInstance&&this.shell.activePanelInstance!==this)){this.destroy();return;}this.render(this.shell,this.container).catch(error=>this.log.warn?.("Backup refresh failed",{error:error?.message}));},3000);}
  destroy(){this._retired=true;clearTimeout(this._poll);this._poll=null;}
  empty(){return `<div class="sd-empty"><i class="bi bi-shield-plus"></i><strong>${this.t("No backup plans")}</strong><div>${this.t("Add a usable storage account, then choose the users and folders to protect.")}</div></div>`;}
  card(plan){const account=this.accounts.find(a=>a.accountId===plan.accountId);const ready=plan.repositoryState==="ready";const active=["queued","running"].includes(plan.state);const tone=ready?"sd-good":plan.repositoryState==="failed"?"sd-bad":"sd-warn";const sources=(plan.sources||[]).map(s=>this.sourceLabel(s)).join(" · ");return `<article class="sd-card" data-id="${escapeHtml(plan.backupId)}"><div><div class="sd-card-title"><i class="bi bi-safe2"></i>${this.esc(plan.label)} <span class="sd-badge ${tone}">${this.esc(plan.repositoryState==="needs-initialization"?this.t("Not set up yet"):stateWords(plan.repositoryState,this))}</span>${active?`<span class="sd-badge sd-warn" data-testid="backup-running"><i class="bi bi-arrow-repeat"></i> ${this.t("Working…")}</span>`:""}${plan.enabled===false?`<span class="sd-badge">${this.t("Disabled")}</span>`:""}${ready?(plan.recoveryKeyAddedAt?`<span class="sd-badge sd-good" data-testid="backup-recovery-key"><i class="bi bi-key-fill"></i> ${this.t("Recovery key saved")}</span>`:`<span class="sd-badge sd-warn" data-testid="backup-no-recovery-key"><i class="bi bi-key"></i> ${this.t("No recovery key")}</span>`):""}</div><div class="sd-card-meta">${this.esc(account?.label||this.t("Storage account"))} · ${this.esc(scheduleWords(plan.schedule,this))} · ${this.esc(retentionWords(plan.retention,this))}<br>${this.esc(sources)}${plan.ignoreRules?.length?`<br>${plan.ignoreRules.length} ${this.t("ignore rules")}`:""}<br>${this.t("Last backup")}: ${this.esc(formatStorageTime(plan.lastRunAt,this.t("Never")))} · ${storageReason(plan,this)}</div>${this.snapshots(plan)}${this.scanField(plan)}</div><div class="sd-actions"><button class="settings-btn" data-action="toggle">${plan.enabled===false?this.t("Enable"):this.t("Disable")}</button>${!ready?`<button class="settings-btn settings-btn-primary" data-action="initialize">${this.t("Initialize")}</button>`:`<button class="settings-btn settings-btn-primary" data-action="run" ${active?"disabled":""}><i class="bi bi-play-fill"></i>${this.t("Back up now")}</button><button class="settings-btn" data-action="refresh">${this.t("Snapshots")}</button><button class="settings-btn" data-action="check">${this.t("Verify")}</button><button class="settings-btn" data-action="maintain">${this.t("Retention")}</button><button class="settings-btn" data-action="browse">${plan.browseState==="active"?this.t("Close browse"):this.t("Browse")}</button>${plan.recoveryKeyAddedAt?"":`<button class="settings-btn" data-action="recovery-key"><i class="bi bi-key"></i> ${this.t("Create recovery key")}</button>`}`}<button aria-label="Remove" data-i18n-aria-label="Remove" class="settings-btn text-danger" data-action="remove"><i class="bi bi-trash3"></i></button></div></article>`;}
  sourceLabel(source){if(source.classId==="box-home")return this.t("My Box homes")+" · "+source.boxId.slice(0,8);const user=this.users.find(u=>u.uid===source.assignedUid);const suffix=source.relativePath?`/${source.relativePath}`:"";if(source.classId==="user-home")return Number(source.assignedUid)===this.me?`${this.t("Home folder")}${suffix}`:`${user?.username||source.assignedUid}:${suffix||"/"}`;if(source.assignedUid)return `${source.classId}:${user?.username||source.assignedUid}`;return `${source.classId}${suffix}`;}
  snapshots(plan){if(!plan.snapshots?.length)return "";return `<details style="margin-top:9px"><summary class="sd-help">${plan.snapshots.length} ${this.t("snapshots")}</summary><div class="sd-list" style="margin-top:8px">${plan.snapshots.slice(0,20).map(s=>`<div style="display:flex;justify-content:space-between;gap:8px;align-items:center"><span class="sd-help"><code>${this.esc(s.snapshotId.slice(0,12))}</code> · ${this.esc(formatStorageTime(s.time))}</span><button class="settings-btn" data-action="restore" data-snapshot="${escapeHtml(s.snapshotId)}">${this.t("Stage restore")}</button></div>`).join("")}</div></details>`;}
  bind(){this.container.querySelector('[data-action="create"]')?.addEventListener("click",()=>this.createDialog());this.container.querySelector('[data-action="attach"]')?.addEventListener("click",()=>this.attachDialog());this.container.querySelector('[data-action="open-wallet"]')?.addEventListener("click",()=>this.shell.rpc("DesktopAppRegistryRpc.launchApp",{id:"org.appmage.Wallet"}).catch(()=>{}));this.container.querySelectorAll("[data-id]").forEach(card=>card.addEventListener("click",event=>{const button=event.target.closest("[data-action]");if(button)this.action(card.dataset.id,button.dataset.action,button.dataset.snapshot||button.dataset.mode,button);}));}
  // The same rule as Root1's own_data_only(): the own home and own Box homes need no administrator.
  needsElevation(sources){return sources.some(source=>!["user-home","box-home"].includes(source.classId)||(source.assignedUid!=null&&Number(source.assignedUid)!==this.me));}
  problem(error){return storageProblem(error,this);}
  async action(id,action,snapshot,button){const plan=this.plans.find(p=>p.backupId===id);if(!plan)return;try{button.disabled=true;
    if (action === "scan") {
      const restore = this.scanFor(plan)?.restore;
      if (restore?.metadata.securityState !== "pending-scan") throw told(this.t("This restore changed meanwhile. Open the page again."));
      const elevationToken = this.needsElevation(plan.sources || []) ? await this.shell.ensureElevated() : this.shell.elevationToken;
      await this.shell.rpc("SecurityRpc.scanRestore", { restoreId: restore.id }, { elevationToken });
      this.shell.showStatus(this.t("Operation queued successfully"),"success");
      await this.render(this.shell,this.container);
      return;
    }
    if (action === "release") {
      const restore = this.scanFor(plan)?.restore;
      if (!["clean","allowed-once"].includes(restore?.metadata.securityState) || restore.metadata.releasedAt) throw told(this.t("This restore changed meanwhile. Open the page again."));
      const mode = snapshot === "replace" ? "replace" : "folder";
      const ok = await window.AppMageDialog?.confirm?.(mode === "replace"
        ? this.t("Put the restored files at their original places? Each file they replace is kept in a new Restored folder in the home.")
        : this.t("Put the restored files in a new Restored folder in the home? Nothing in the home is overwritten."),
        { title: this.t("Put restored files back"), okText: mode === "replace" ? this.t("Replace originals") : this.t("Put restored files back"), isDestructive: mode === "replace" });
      if (!ok) { button.disabled = false; return; }
      const elevationToken = this.needsElevation(plan.sources || []) ? await this.shell.ensureElevated() : this.shell.elevationToken;
      await this.shell.rpc("StorageRpc.releaseBackupRestore", { restoreId: restore.id, mode }, { elevationToken });
      this.shell.showStatus(this.t("Operation queued successfully"),"success");
      await this.render(this.shell,this.container);
      return;
    }
    const elevationToken=this.needsElevation(plan.sources||[],plan.accountId)?await this.shell.ensureElevated():this.shell.elevationToken;
    if (action === "recovery-key") { await this.createRecoveryKey(plan, elevationToken); await this.render(this.shell,this.container); return; }
    let method,payload={backupId:id};if(action==="toggle"){method="setBackupEnabled";payload.enabled=plan.enabled===false;}else if(action==="initialize")method="initializeBackup";else if(action==="run")method="runBackup";else if(action==="refresh")method="refreshBackupSnapshots";else if(action==="check")method="checkBackup";else if(action==="maintain")method="maintainBackup";else if(action==="browse"){if(plan.browseState==="active"){method="closeBackupBrowser";}else{const opened=await this.shell.rpc("StorageRpc.openBackupBrowser",{backupId:id},{elevationToken});const path=opened?.browsePath;if(path)await this.shell.rpc("DesktopAppRegistryRpc.launchApp",{id:"org.appmage.Files",filePath:path});this.shell.showStatus(this.t("Backup snapshots mounted for browsing."),"success");await this.render(this.shell,this.container);return;}}else if(action==="restore"){method="stageBackupRestore";payload.snapshotId=snapshot;}else if(action==="remove"){const ok=await window.AppMageDialog?.confirm?.(this.t("Remove this backup policy? Existing repository data remains in cloud storage."),{title:this.t("Remove backup plan"),okText:this.t("Remove"),isDestructive:true});if(!ok){button.disabled=false;return;}method="removeBackup";}else return;await this.shell.rpc(`StorageRpc.${method}`,payload,{elevationToken});this.shell.showStatus(this.t("Operation queued successfully"),"success");await this.render(this.shell,this.container);}catch(error){this.shell.showStatus(this.problem(error),"error");button.disabled=false;}}
  /** A plan's recovery passphrase: shown once, then added to its repository. Without
   * it the backup only opens on this installation (its own key is sealed to it). */
  async createRecoveryKey(plan, elevationToken) {
    const account = this.accounts.find(a => a.accountId === plan.accountId);
    const prepared = await this.shell.rpc("RecoveryKeyRpc.prepare", { purpose: "backup" });
    await openRecoveryKeyReveal({ humanOnly: true,
      key: prepared.recoveryKey, t: (k, r) => this.shell.t(k, r), rpc: (m, p) => this.shell.rpc(m, p),
      title: this.t("Recovery key for this backup"),
      intro: this.t("If this computer's disk fails or you reinstall, this key and the backup ID open the backup on another computer (Attach an existing backup). Keep both somewhere safe, away from this computer. They are shown only once."),
      kitHeading: this.t("AppMageOS backup recovery key"),
      kitLines: [`${this.t("Backup")}: ${plan.label}`, `${this.t("Backup ID")}: ${plan.repositoryId || plan.backupId}`,
        `${this.t("Cloud account")}: ${account?.label || account?.displayName || plan.accountId}`],
      fileName: "appmage-backup-recovery-key.txt",
    });
    await this.shell.rpc("StorageRpc.addBackupRecoveryKey", { backupId: plan.backupId, newRecoveryKeyId: prepared.revealId }, { elevationToken });
    this.shell.showStatus(this.t("The recovery key is being added to the backup."), "success");
  }

  /** Open a backup made on another installation, with its backup ID and recovery key. The name and
   * cloud account go through the usual storage form; the ID and key are typed in the closed
   * recovery-key dialog (never in a transient surface's payload). */
  async attachDialog() {
    const usable = this.accounts.filter(a => ["usable","degraded","connected"].includes(a.health) || a.status === "connected" || !a.health);
    if (!usable.length) { this.shell.showStatus(this.t("Connect a storage account in Online Accounts first."), "info"); this.shell.openPanel("online-accounts", { category: "cloud_storage" }); return; }
    const ownerUid = Number.isInteger(this.me) && this.me > 0 ? this.me : NaN;
    openStorageDialog({
      panel: this,
      title: this.t("Attach an existing backup"),
      description: this.t("Use the backup ID and recovery key you saved when the backup was set up. Nothing in the backup is changed; its snapshots appear here to restore from."),
      submitLabel: this.t("Continue"),
      body: `<div class="sd-grid"><label class="sd-field"><span>${this.t("Name")}</span><input class="settings-input" name="label" required maxlength="80" value="${this.esc(this.t("My backup"))}"></label><label class="sd-field"><span>${this.t("Cloud account")}</span><select class="settings-select" name="accountId">${usable.map(a => `<option value="${a.accountId || a.id}" data-i18n-skip>${this.esc(a.label || a.displayName || a.accountId)}</option>`).join("")}</select></label></div>`,
      onSubmit: async data => {
        if (!Number.isInteger(ownerUid)) throw told(this.t("Unable to determine the current user."));
        const label = data.get("label") || this.t("My backup");
        const accountId = data.get("accountId");
        const attached = await openRecoveryKeyEntry({ humanOnly: true,
          t: (k, r) => this.shell.t(k, r),
          title: this.t("Attach an existing backup"),
          intro: this.t("Type or paste the backup ID and recovery key from the recovery key you saved."),
          submitLabel: this.t("Attach backup"),
          fields: [
            { name: "repositoryId", label: this.t("Backup ID"), validate: v => UUID_IN_TEXT.test(v) ? null : this.t("That is not a backup ID.") },
            { name: "recoveryKey", label: this.t("Recovery key"), type: "password", help: this.t("Eight groups of letters. Upper or lower case, with or without dashes."),
              validate: v => looksLikeRecoveryKey(v) ? null : this.t("That is not a recovery key. It has 64 letters in 8 groups.") },
          ],
          onSubmit: async values => {
            await this.shell.rpc("StorageRpc.attachBackup", { label, accountId,
              sources: [{ classId: "user-home", assignedUid: ownerUid }], ignoreRules: [...defaultHomeIgnoreRules], schedule: "manual",
              attachRepositoryId: values.repositoryId.match(UUID_IN_TEXT)[0].toLowerCase(), recoveryPassphrase: values.recoveryKey }, { elevationToken: this.shell.elevationToken });
          },
        });
        if (!attached) return;
        this.shell.showStatus(this.t("Opening the backup. Its snapshots appear here when it is ready."), "success");
        await this.render(this.shell, this.container);
      }
    });
  }

  async boxChoices() {
    if (!Number.isInteger(this.me) || this.me < 1000) return [];
    try {
      const boxes = await this.shell.rpc("MachinesComponentRpc.listBoxes", {});
      return boxes.filter(box => box.homeBackup);
    } catch (error) {
      this.log.warn("Cannot list Box homes for backup", error);
      return [];
    }
  }

  boxFields(boxes) {
    if (!boxes.length) return "";
    return `<fieldset class="sd-field"><legend>${this.t("My Box homes")}</legend>
      <small class="sd-help">${this.t("Stay signed in and stop selected Boxes before backup. Includes home files and Wine prefixes. Installed system packages and project folders are excluded.")}</small>
      ${boxes.map(box => `<label class="sd-check"><input type="checkbox" name="boxHome-${this.esc(box.id)}"><span data-i18n-skip>${this.esc(box.name)} (${this.esc(box.profile)})</span></label>`).join("")}
      <label class="sd-check"><input type="checkbox" name="boxesOnly"><span>${this.t("Back up only the selected Box homes")}</span></label>
    </fieldset>`;
  }

  selectedHomes(data, boxes) {
    if (!data.get("customize")) return [];
    return boxes.filter(box => data.get("boxHome-" + box.id) === true)
      .map(box => ({classId:"box-home", assignedUid:this.me, boxId:box.id}));
  }

  backupSelection(data, boxes, ownerUid) {
    const sources = this.selectedHomes(data, boxes);
    const custom = data.get("customize") === true;
    if (custom && data.get("boxesOnly") === true) {
      if (!sources.length) throw told(this.t("Select at least one Box home."));
      return { sources, ignoreRules: [] };
    }
    // Hidden fields may retain values after switching back to the default scope.
    const field = name => custom ? data.get(name) : undefined;
    const lines = name => String(field(name) || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const picked = field("users") || [];
    const uids = picked.length ? picked.map(Number) : [ownerUid];
    if (uids.some(uid => !Number.isInteger(uid))) throw told(this.t("Unable to determine the current user."));
    const folders = lines("homeFolders");
    for (const assignedUid of uids) {
      if (folders.length) {
        for (const relativePath of folders) sources.push({ classId: "user-home", assignedUid, relativePath });
      } else sources.push({ classId: "user-home", assignedUid });
      if (field("androidData")) sources.push({ classId: "android-user-data", assignedUid });
    }
    if (field("machineConfig")) sources.push({ classId: "machine-config" });
    if (field("appmageState")) sources.push({ classId: "appmage-state" });
    for (const relativePath of lines("sharedFolders")) sources.push({ classId: "shared-data", relativePath });
    return { sources, ignoreRules: [...new Set([...defaultHomeIgnoreRules, ...parseIgnoreRules(field("ignoreRules"))])] };
  }

  async createDialog(){const usable=this.accounts.filter(a=>["usable","degraded","connected"].includes(a.health)||a.status==="connected"||!a.health);if(!usable.length){this.shell.showStatus(this.t("Connect a storage account in Online Accounts first."),"info");this.shell.openPanel("online-accounts",{category:"cloud_storage"});return;}const boxes=await this.boxChoices();if(this._retired)return;const ownerUid=Number.isInteger(this.me)&&this.me>0?this.me:Number(usable[0]?.assignedUid??usable[0]?.ownerUid??(this.users.length===1?this.users[0]?.uid:NaN));const userOptions=this.users.map(u=>`<option value="${u.uid}" ${Number(u.uid)===ownerUid?"selected":""} data-i18n-skip>${this.esc(u.username)} (UID ${u.uid})</option>`).join("");openStorageDialog({panel:this,title:this.t("Set up Backup"),description:this.t("Protect your whole home with sensible defaults. Caches and temporary files are excluded automatically."),submitLabel:this.t("Create backup"),body:`<div class="sd-grid"><label class="sd-field"><span>${this.t("Name")}</span><input class="settings-input" name="label" required maxlength="80" value="${this.esc(this.t("My backup"))}"></label><label class="sd-field"><span>${this.t("Cloud account")}</span><select class="settings-select" name="accountId">${usable.map(a=>`<option value="${a.accountId||a.id}" data-i18n-skip>${this.esc(a.label||a.displayName||a.accountId)}</option>`).join("")}</select></label></div><div class="sd-check" data-visible-when="customize:false"><i class="bi bi-house-check"></i><span><strong>${this.t("Back up my whole home")}</strong><small class="sd-help">${this.t("Personal files and app settings are protected. Regenerable caches and temporary files are skipped.")}</small></span></div><label class="sd-field"><span>${this.t("How often")}</span><select class="settings-select" name="schedule"><option value="daily">${this.t("Every day — recommended")}</option><option value="weekly">${this.t("Every week")}</option><option value="manual">${this.t("Only when I run it")}</option></select></label><label class="sd-check"><input type="checkbox" name="customize"><span><strong>${this.t("Customize")}</strong><small class="sd-help">${this.t("Folders, workloads, system data, retention, and exclusions.")}</small></span></label><section data-visible-when="customize:true">${this.boxFields(boxes)}<div ${boxes.length ? 'data-visible-when="boxesOnly:false"' : ""}><label class="sd-field"><span>${this.t("User")}</span><select class="settings-select" name="users" multiple size="${Math.min(5,Math.max(2,this.users.length))}">${userOptions}</select><small class="sd-help">${this.t("Other users require administrator approval.")}</small></label><label class="sd-field"><span>${this.t("Only these home folders")}</span><textarea class="settings-input" name="homeFolders" rows="3" placeholder="Documents&#10;Pictures&#10;Projects" data-i18n-placeholder="Documents&#10;Pictures&#10;Projects"></textarea><small class="sd-help">${this.t("Leave empty for the whole home.")}</small></label><div class="sd-checks"><label class="sd-check"><input type="checkbox" name="androidData"><span>${this.t("Android data")}</span></label><label class="sd-check"><input type="checkbox" name="machineConfig"><span><i class="bi bi-shield-lock"></i> ${this.t("Machine configuration")}</span></label><label class="sd-check"><input type="checkbox" name="appmageState"><span><i class="bi bi-shield-lock"></i> ${this.t("AppMage system state")}</span></label></div><label class="sd-field"><span>${this.t("Shared device folders")}</span><textarea class="settings-input" name="sharedFolders" rows="2" placeholder="team" data-i18n-placeholder="team"></textarea></label></div><div class="sd-grid"><label class="sd-field"><span>${this.t("Keep backups")}</span><select class="settings-select" name="retention"><option value="standard">${this.t("Standard")}</option><option value="extended">${this.t("Longer history")}</option></select></label><div class="sd-checks"><label class="sd-check"><input type="checkbox" name="externalPower">${this.t("Only on external power")}</label><label class="sd-check"><input type="checkbox" name="allowMetered">${this.t("Allow metered network")}</label></div></div><label class="sd-field" ${boxes.length ? 'data-visible-when="boxesOnly:false"' : ""}><span>${this.t("Additional exclusions")}</span><textarea class="settings-input" name="ignoreRules" rows="3" placeholder="Downloads/large-file.iso" data-i18n-placeholder="Downloads/large-file.iso"></textarea></label></section>`,onSubmit:async data=>{const { sources, ignoreRules } = this.backupSelection(data, boxes, ownerUid);const elevationToken=this.needsElevation(sources,data.get("accountId"))?await this.shell.ensureElevated():this.shell.elevationToken;const created=await this.shell.rpc("StorageRpc.createBackup",{label:data.get("label")||this.t("My backup"),accountId:data.get("accountId"),sources,schedule:data.get("schedule")||"daily",retention:data.get("retention")||"standard",requireExternalPower:Boolean(data.get("externalPower")),allowMetered:Boolean(data.get("allowMetered")),ignoreRules,enabled:true},{elevationToken});if(created?.backup)try{await this.createRecoveryKey(created.backup,elevationToken);}catch(error){
      // The plan exists: only its recovery key is missing, and its card offers one.
      this.log.warn?.("No recovery key for the new backup plan",{code:error?.code,error:error?.message});
      this.shell.showStatus(this.t("The backup plan was made, but it has no recovery key yet. Create one on its card."),"info");
    }await this.render(this.shell,this.container);}});}
  async save(){return{success:true};}
}
