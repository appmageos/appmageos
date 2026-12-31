import { escapeHtml } from "@appmage/app-sdk";
import { attempt } from "./helpers/panelProblems.js";
import { openRecoveryKeyReveal } from "@appmage/app-sdk/recovery-key";

/** The server's answers that mean no new recovery key was made. Any other error after asking for one, a lost
 * connection too, leaves open whether the key changed. */
const NO_NEW_KEY = new Set(["NotEncrypted", "RecoveryKeyMissing", "RateLimited", "Busy", "NotAuthorized", "ELEVATION_REQUIRED", "HUMAN_ONLY", "OperationFailed"]);

/** A scan of a full home folder takes hours; it ends itself or is cancelled, so the page waits a day. */
const SCAN_WAIT_MS = 24 * 60 * 60 * 1000;

export default class SecurityPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("SecurityPanel") : (window.Logger ? new window.Logger("SecurityPanel") : console));
  }

  static id = "security";
  static label = "Security & Antivirus";
  static icon = "bi bi-shield-check";
  static position = 140;
  static adminOnly = true;
  static immediate = false;

  constructor() {
    this.status = null;
    this.events = [];
    this.ingressConfig = {
      enabled: true,
      downloads: true,
      removable: true,
      cloudSync: true,
      appCenter: true,
      backupRestores: true
    };
    this.activeScan = null;
    this.shell = null;
    this.isCustomIngress = false;
    // The one reveal screen for this computer's recovery key (replaceable in tests).
    this.openReveal = openRecoveryKeyReveal;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  /** The status line of this computer's encryption (disk-encryption-and-home-storage.md §5.8, §8). */
  diskStatusLine(disk) {
    if (this.diskUnread && disk?.encrypted === undefined) return this.t("Couldn't read whether this computer's drive is encrypted.");
    if (disk?.encrypted === true) {
      return disk.tpmBound === false
        ? this.t("This computer's drive is encrypted. It asks for its recovery key when it starts.")
        : this.t("This computer's drive is encrypted. It unlocks automatically when it starts.");
    }
    const reason = String(disk?.reason || "");
    if (/tpm|chip/.test(reason)) return this.t("This computer's drive is not encrypted (this computer has no security chip).");
    if (/off|disabled|declined/.test(reason)) return this.t("This computer's drive is not encrypted (encryption was turned off when it was installed).");
    return this.t("This computer's drive is not encrypted.");
  }

  /** "This computer's encryption": status, lost / recovery-boot notices and, for administrators,
   * the recovery key actions. Encryption is the computer's, not each home's (§4). */
  renderDiskProtection(shell) {
    const disk = this.disk || {};
    const esc = (v) => shell.escapeHtml(String(v ?? ""));
    const muted = "font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); margin:0;";
    const encrypted = disk.encrypted === true;
    const lines = [];
    if (encrypted && disk.lost) {
      lines.push(`<p class="sec-disk-lost" role="status" style="margin:0; font-weight:600; color:var(--os-warning, var(--bs-warning));"><i class="bi bi-exclamation-triangle-fill"></i> ${esc(this.t("Automatic unlock is off because this computer was reported lost"))}</p>`);
    }
    if (encrypted && disk.resealNotice === "failed") {
      lines.push(`<p class="sec-disk-reseal-failed" role="status" style="margin:0; font-weight:600; color:var(--os-warning, var(--bs-warning));"><i class="bi bi-exclamation-triangle-fill"></i> ${esc(this.t("Automatic unlock could not be set up again; the recovery key will be needed at the next startup"))}</p>`);
    } else if (encrypted && disk.resealNotice === "chip") {
      lines.push(`<p class="sec-disk-chip-silent" role="status" style="${muted}">${esc(this.t("This computer's security chip didn't answer. Nothing was changed: the drive unlocks automatically again as soon as the chip answers. Restarting the computer may help."))}</p>`);
    } else if (encrypted && disk.resealNotice === "done" && Number.isFinite(disk.lastRecoveryBootAt)) {
      const date = new Date(disk.lastRecoveryBootAt * 1000).toLocaleDateString();
      lines.push(`<p class="sec-disk-recovery-boot" style="${muted}">${esc(this.t("This computer asked for its recovery key at startup on {date}. Automatic unlock has been set up again.", { date }))}</p>`);
    }
    const unlockOff = encrypted && (Boolean(disk.lost) || disk.resealNotice === "failed" || disk.tpmBound === false);
    const actions = [];
    if (this.administrator && encrypted && disk.keyStored === true) {
      actions.push(`<button type="button" class="settings-btn" id="btn-disk-show-key" data-human-only><i class="bi bi-key"></i> <span>${esc(this.t("Show recovery key"))}</span></button>`);
      actions.push(`<button type="button" class="settings-btn" id="btn-disk-new-key" data-human-only><i class="bi bi-arrow-repeat"></i> <span>${esc(this.t("Make a new recovery key"))}</span></button>`);
    }
    if (this.administrator && unlockOff) {
      const label = disk.resealNotice === "failed" && !disk.lost ? this.t("Retry") : this.t("Turn automatic unlock back on");
      actions.push(`<button type="button" class="settings-btn settings-btn-primary" id="btn-disk-reseal" data-human-only><i class="bi bi-shield-lock"></i> <span>${esc(label)}</span></button>`);
    }
    return `
        <div class="settings-group glass" id="sec-disk-protection" data-encrypted="${encrypted}" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:10px; margin-bottom:20px;">
          <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi ${encrypted ? "bi-lock-fill" : "bi-unlock"}"></i> <span>${esc(this.t("This computer's encryption"))}</span>
          </h3>
          <p class="sec-disk-status" style="${muted}">${esc(this.diskStatusLine(disk))}</p>
          ${lines.join("")}
          ${encrypted && !this.administrator ? `<p style="${muted}">${esc(this.t("Only administrators can see the recovery key."))}</p>` : ""}
          ${actions.length ? `<div class="sec-disk-actions" style="display:flex; flex-wrap:wrap; gap:8px;">${actions.join("")}</div>` : ""}
        </div>`;
  }

  /** A fresh administrator approval for one recovery-key action (scope disk.recovery-key, used once;
   * never the panel's cached token: polkit "never _keep", §5.8). */
  async approveDiskAction(shell, reason) {
    return shell.requestElevationForApp({ id: "org.appmage.Settings", name: "Settings" }, ["disk.recovery-key"], { reason });
  }

  /** Take the key Root1 put in the vault and show it on the one reveal screen (no Copy). */
  async revealDiskKey(shell, revealId, { fresh }) {
    const { recoveryKey } = await shell.rpc("RecoveryKeyRpc.take", { revealId });
    await this.openReveal({ humanOnly: true, copy: false, confirm: fresh,
      key: recoveryKey, t: (k, r) => shell.t(k, r), rpc: (m, p) => shell.rpc(m, p),
      title: shell.t("This computer's recovery key"),
      intro: shell.t("If this computer can't unlock its drive at startup (for example after a repair), type this key. Keep it somewhere other than this computer."),
      ...(fresh ? { warning: shell.t("The old recovery key stops working.") } : { doneLabel: shell.t("Hide") }),
      kitHeading: shell.t("This computer's recovery key"),
      kitLines: [shell.t("Type it when this computer asks for its recovery key at startup.")],
      fileName: "appmage-recovery-key.txt",
    });
  }

  /** Why it failed, in the person's language, by the code DiskProtectionRpc gives. */
  diskFailure(shell, code) {
    switch (code) {
      case "NotEncrypted": return shell.t("This computer isn't encrypted, so it has no recovery key.");
      case "RecoveryKeyMissing": return shell.t("This computer's recovery key isn't stored on it, so it can't be shown or replaced here.");
      case "RateLimited": return shell.t("Too many attempts. Wait a few minutes, then try again.");
      case "Busy": return shell.t("The drive is busy with another change. Try again in a moment.");
      case "NotAuthorized": return shell.t("Only an administrator can do this.");
      case "RecoveryKeyMayHaveChanged": return shell.t("The recovery key may have changed. Choose Show recovery key and write it down.");
      case "SecurityChipSilent": return shell.t("This computer's security chip didn't answer. Nothing was changed: the drive unlocks automatically again as soon as the chip answers. Restarting the computer may help.");
      case "ResealFailed": return shell.t("Automatic unlock could not be set up again; the recovery key will be needed at the next startup");
      case "ELEVATION_REQUIRED": return shell.t("Administrator approval is needed for this computer's recovery key.");
      default: return shell.t("This change to the drive's protection didn't work.");
    }
  }

  async runDiskAction(shell, container, button, action) {
    if (button) button.disabled = true;
    let asked = false, made = false; // a new key: sent to the server; answered with one
    try {
      if (action === "new") {
        const ok = await window.AppMageDialog?.confirm?.(shell.t("The old recovery key stops working."),
          { title: shell.t("Make a new recovery key"), okText: shell.t("Make a new recovery key"), isDestructive: true });
        if (!ok) return;
      }
      const reason = action === "reseal" ? shell.t("Turn automatic unlock back on")
        : action === "new" ? shell.t("Make a new recovery key") : shell.t("Show recovery key");
      const elevationToken = await this.approveDiskAction(shell, reason);
      if (!elevationToken) return;
      if (action === "reseal") {
        await shell.rpc("DiskProtectionRpc.turnAutomaticUnlockBackOn", {}, { elevationToken });
        shell.showStatus?.(shell.t("Automatic unlock is on again."), "success");
      } else {
        const method = action === "new" ? "DiskProtectionRpc.makeNewRecoveryKey" : "DiskProtectionRpc.showRecoveryKey";
        asked = action === "new";
        const { revealId } = await shell.rpc(method, {}, { elevationToken });
        made = asked;
        await this.revealDiskKey(shell, revealId, { fresh: action === "new" });
        asked = made = false;
      }
      this.disk = await shell.rpc("DiskProtectionRpc.getStatus").catch(() => this.disk);
      const card = container.querySelector("#sec-disk-protection");
      if (card) { card.outerHTML = this.renderDiskProtection(shell); this.bindDiskProtection(shell, container); }
    } catch (err) {
      this.log.warn("The change to the drive's protection failed", { code: err?.code, error: err?.message });
      const unsure = made || (asked && !NO_NEW_KEY.has(err?.code));
      shell.showStatus?.(this.diskFailure(shell, unsure ? "RecoveryKeyMayHaveChanged" : err?.code), "error");
    } finally {
      if (button?.isConnected !== false && button) button.disabled = false;
    }
  }

  bindDiskProtection(shell, container) {
    for (const [id, action] of [["#btn-disk-show-key", "show"], ["#btn-disk-new-key", "new"], ["#btn-disk-reseal", "reseal"]]) {
      const button = container.querySelector(id);
      button?.addEventListener("click", () => this.runDiskAction(shell, container, button, action));
    }
  }

  getFilenameFromPath(fullPath) {
    if (!fullPath) return this.t("Unknown file");
    const parts = fullPath.split(/[\/\\]/);
    return parts[parts.length - 1] || fullPath;
  }

  /** When it was found; an event without a time says so instead of showing the present time. */
  eventDate(event) { return event.createdAt ? new Date(event.createdAt).toLocaleString() : this.t("Unknown"); }

  async render(shell, container) {
    this.shell = shell;
    this.diskUnread = false;
    [this.status, this.events, this.ingressConfig, this.userDirs, this.disk, this.administrator] = await Promise.all([
      shell.rpc("SecurityRpc.getStatus"),
      shell.rpc("SecurityRpc.listEvents"),
      shell.rpc("SecurityRpc.getIngressConfig"),
      shell.rpc("FileManagerRpc.getUserDirectories").catch(() => null),
      shell.rpc("DiskProtectionRpc.getStatus").catch(() => { this.diskUnread = true; return null; }),
      shell.rpc("OSElevationRpc.getStatus").then((r) => r?.canAttemptElevation !== false).catch(() => false)
    ]);

    const stat = this.status || {};
    const cfg = this.ingressConfig || {};
    const isMasterEnabled = cfg.enabled !== false;
    const badge = this.statusBadge(stat, isMasterEnabled);
    const manualUpdates = stat.automaticSignatureUpdates === false;
    const signatureNote = manualUpdates ? "In the live session, signatures aren't updated by themselves, to save memory. Update them here before you scan."
      : stat.signaturesOutdated === true ? "The signatures are more than a week old, so newer malware may not be found. Update them now." : "";

    // Check if user has customized ingress protection points to non-default values
    const hasCustomIngressRules = cfg.downloads === false || cfg.removable === false || cfg.cloudSync === false || cfg.appCenter === false || cfg.backupRestores === false;
    if (hasCustomIngressRules) {
      this.isCustomIngress = true;
    }

    container.innerHTML = `
      <style>
        .sec-toggle-group {
          display: inline-flex;
          background: var(--os-surface-3, var(--bs-tertiary-bg));
          border: 1px solid var(--os-border-color, var(--bs-border-color));
          border-radius: var(--os-radius-sm);
          padding: 2px;
          gap: 2px;
        }
        .sec-toggle-btn {
          border: 0;
          background: transparent;
          color: var(--os-text-secondary, var(--bs-secondary-color));
          font-size: var(--os-text-xs, 12px);
          font-weight: var(--os-button-weight);
          padding: 4px 10px;
          border-radius: var(--os-button-radius);
          cursor: pointer;
          transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
          display: inline-flex;
          align-items: center;
          gap: 4px;
        }
        .sec-toggle-btn:hover {
          color: var(--os-text-primary, var(--bs-body-color));
        }
        .sec-toggle-btn.active.allow {
          background: var(--bs-success, #198754);
          color: var(--os-on-color);
          box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
        }
        .sec-toggle-btn.active.block {
          background: var(--bs-danger, #dc3545);
          color: var(--os-on-color);
          box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
        }
        .sec-toggle-btn.active.primary {
          background: var(--os-accent, var(--bs-primary));
          color: var(--bs-primary-contrast, #ffffff);
          box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
        }
      </style>

      <section class="settings-device-panel" data-testid="security-settings-panel">
        <!-- Header with Master Enabled/Disabled toggle (matching Firewall panel) -->
        <header class="settings-device-header" style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <div>
            <h2 data-i18n="Security & Antivirus" style="margin:0; font-size:var(--os-text-xl, 20px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
              ${shell.t("Security & Antivirus")}
            </h2>
            <p data-i18n="${manualUpdates ? "On-demand malware scans." : "On-demand malware scans with regularly updated virus definitions."}" style="margin:6px 0 0; font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color));">
              ${manualUpdates ? shell.t("On-demand malware scans.") : shell.t("On-demand malware scans with regularly updated virus definitions.")}
            </p>
          </div>
          <div style="display:flex; align-items:center; gap:12px;">
            <span id="sec-status-badge" class="badge ${badge.look}" style="font-size:var(--os-text-xs, 12px); padding:6px 10px; display:flex; align-items:center; gap:6px;" data-i18n="${badge.word}">
              <i class="bi ${badge.good ? "bi-shield-fill-check" : "bi-shield-fill-exclamation"}"></i>
              ${shell.t(badge.word)}
            </span>
            ${stat.arrivalScanning === true ? `
            <div class="sec-toggle-group" id="sec-master-toggle-group">
              <button type="button" class="sec-toggle-btn ${isMasterEnabled ? "active primary" : ""}" data-val="true" data-i18n="Active">${shell.t("Active")}</button>
              <button type="button" class="sec-toggle-btn ${!isMasterEnabled ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>` : ""}
          </div>
        </header>

        <!-- Active Scan Live Banner (Visible when scan is running) -->
        <div id="sec-active-scan-banner" style="display:none; margin-bottom:20px; padding:18px; background:color-mix(in srgb, var(--os-accent) 12%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 30%, transparent); border-radius:var(--os-radius-md);">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <strong style="font-size:var(--os-text-base, 14px); display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
              <i class="bi bi-arrow-repeat spin text-primary"></i> <span id="sec-scan-banner-title">${shell.t("Scanning system...")}</span>
            </strong>
            <button type="button" class="settings-btn text-danger" id="btn-cancel-active-scan" style="padding:4px 12px; font-size:var(--os-text-xs, 12px); height:30px;">
              <i class="bi bi-x-circle"></i> <span data-i18n="Cancel Scan">${shell.t("Cancel Scan")}</span>
            </button>
          </div>
          <p id="sec-scan-banner-desc" style="margin:0 0 8px; font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color));">${shell.t("Inspecting files across target directories...")}</p>
          <div class="progress" style="height:6px; background:color-mix(in srgb, var(--os-text-primary) 10%, transparent); border-radius:var(--os-radius-xs); overflow:hidden;">
            <div class="progress-bar progress-bar-striped progress-bar-animated bg-primary" id="sec-scan-progress-bar" style="width:100%;"></div>
          </div>
        </div>

        ${this.renderDiskProtection(shell)}

        <!-- 1. Scanning Option (Moved to where Master Toggle previously was in the body) -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; justify-content:space-between; align-items:center; margin-bottom:20px;">
          <div style="display:flex; align-items:center; gap:14px;">
            <div style="width:48px; height:48px; border-radius:var(--os-radius-md); background:var(--os-surface-2, rgba(255,255,255,0.08)); display:grid; place-items:center; font-size:calc(var(--os-text-base) * 1.714); color:var(--os-accent, var(--bs-primary));">
              <i class="bi bi-radar"></i>
            </div>
            <div>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Scan System & Files">
                ${shell.t("Scan System & Files")}
              </h3>
              <span data-i18n="Run on-demand malware inspection on downloads, home folder, or full system storage." style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:3px;">
                ${shell.t("Run on-demand malware inspection on downloads, home folder, or full system storage.")}
              </span>
            </div>
          </div>

          <button class="settings-btn settings-btn-primary" id="btn-open-scan-dialog" style="display:flex; align-items:center; gap:8px; font-weight:600; font-size:var(--os-text-sm, 13px); height:36px; padding:0 16px;">
            <i class="bi bi-radar"></i> <span data-i18n="Scan System / Folders">${shell.t("Scan System / Folders")}</span>
          </button>
        </div>

        <!-- 2. Threat Definition Signatures Card -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; margin-bottom:20px;">
          <div style="display:flex; justify-content:space-between; align-items:flex-start;">
            <div style="display:flex; align-items:center; gap:14px;">
              <div style="width:48px; height:48px; border-radius:var(--os-radius-md); background:var(--os-surface-2, rgba(255,255,255,0.08)); display:grid; place-items:center; font-size:calc(var(--os-text-base) * 1.714); color:var(--os-accent, var(--bs-primary));">
                <i class="bi bi-shield-check"></i>
              </div>
              <div>
                <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Malware Definition Signatures">
                  ${shell.t("Malware Definition Signatures")}
                </h3>
                <span style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:2px;">
                  <span data-i18n="Database Version">${shell.t("Database Version")}</span>: <strong>${shell.escapeHtml(stat.dbVersion || shell.t("Unknown"))}</strong> · <span data-i18n="Threat Signatures">${shell.t("Threat Signatures")}</span>: <strong>${escapeHtml((stat.signatureCount || 0).toLocaleString())}</strong>
                </span>
              </div>
            </div>

            <button class="settings-btn" id="btn-update-signatures" style="display:flex; align-items:center; gap:8px; font-weight:600; font-size:var(--os-text-sm, 13px); height:36px; padding:0 14px;">
              <i class="bi bi-arrow-repeat"></i> <span data-i18n="Update Signatures Now">${shell.t("Update Signatures Now")}</span>
            </button>
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center; font-size:var(--os-text-xs, 12px); padding:10px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); color:var(--os-text-secondary, var(--bs-secondary-color));">
            <span><i class="bi bi-clock-history"></i> <span data-i18n="Last Updated">${shell.t("Last Updated")}</span>: <strong>${stat.lastUpdated ? new Date(stat.lastUpdated).toLocaleString() : shell.t("Never")}</strong></span>
            <span><i class="bi bi-arrow-clockwise"></i> <span data-i18n="Automatic Updates">${shell.t("Automatic Updates")}</span>: <strong><span data-i18n="${manualUpdates ? "Off" : "On, several times a day"}">${manualUpdates ? shell.t("Off") : shell.t("On, several times a day")}</span></strong></span>
          </div>
          ${signatureNote ? `<p id="sec-signature-note" class="settings-hint" data-i18n="${signatureNote}" style="margin:0;">${shell.t(signatureNote)}</p>` : ""}
        </div>

        ${this.arrivalScanning ? this.renderIngress(shell, cfg) : ""}

        <!-- 4. Security Quarantine Manager -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
              <i class="bi bi-radioactive text-danger"></i> <span data-i18n="Security Quarantine">${shell.t("Security Quarantine")}</span>
            </h3>
            <span class="badge bg-secondary" id="sec-quarantine-count" style="font-size:var(--os-text-xs, 12px); padding:4px 10px;">${(this.events || []).length} <span data-i18n="Items">${shell.t("Items")}</span></span>
          </div>

          <div id="sec-quarantine-list-container"></div>
        </div>
      </section>
    `;

    this.renderQuarantineList(shell, container);
  }

  /** Whether files are checked as they arrive. Only then does the page offer the points where that happens. */
  get arrivalScanning() { return this.status?.arrivalScanning === true; }

  renderIngress(shell, cfg) {
    return `
        <!-- 3. Configurable Ingress Protection (Enabled default with Customize expand) -->
        <div class="settings-group glass" style="padding:22px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; margin-bottom:20px;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <h3 style="margin:0; font-size:var(--os-text-lg, 16px); font-weight:600; display:flex; align-items:center; gap:8px; color:var(--os-text-primary, var(--bs-heading-color));">
                <i class="bi bi-shield-lock-fill text-info"></i> <span data-i18n="Configurable Ingress Protection">${shell.t("Configurable Ingress Protection")}</span>
              </h3>
              <span data-i18n="Automatically scan files from downloads, external drives, cloud sync, and application packages." style="font-size:var(--os-text-sm, 13px); color:var(--os-text-secondary, var(--bs-secondary-color)); display:block; margin-top:4px;">
                ${shell.t("Automatically scan files from downloads, external drives, cloud sync, and application packages.")}
              </span>
            </div>

            <!-- Mode Selector: Enabled (Default) vs Customize -->
            <div class="sec-toggle-group" id="sec-ingress-mode-toggle">
              <button type="button" class="sec-toggle-btn ${!this.isCustomIngress ? "active allow" : ""}" id="btn-ingress-mode-default" data-val="default" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="sec-toggle-btn ${this.isCustomIngress ? "active primary" : ""}" id="btn-ingress-mode-custom" data-val="custom" data-i18n="Customize">${shell.t("Customize")}</button>
            </div>
          </div>

          <!-- Dynamic Container: Clean summary if Enabled / Expanded grid if Customize -->
          <div id="sec-ingress-content-area">
            ${this.renderIngressContent(shell, cfg)}
          </div>
        </div>`;
  }

  renderIngressContent(shell, cfg) {
    if (!this.isCustomIngress) {
      return `
        <div style="padding:16px 18px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; border:1px solid var(--os-border-color, transparent);">
          <div style="display:flex; align-items:center; gap:14px;">
            <div style="width:42px; height:42px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(25,135,84,0.12)); display:grid; place-items:center; font-size:calc(var(--os-text-base) * 1.571); color:var(--bs-success, #198754);">
              <i class="bi bi-shield-check"></i>
            </div>
            <div>
              <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Automatic Ingress Protection Active">
                ${shell.t("Automatic Ingress Protection Active")}
              </strong>
              <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px); display:block; margin-top:2px;" data-i18n="All incoming files (Browser Downloads, USB Drives, Cloud Sync, App Center Packages, Backup Restores) are automatically inspected.">
                ${shell.t("All incoming files (Browser Downloads, USB Drives, Cloud Sync, App Center Packages, Backup Restores) are automatically inspected.")}
              </small>
            </div>
          </div>

          <button type="button" class="settings-btn" id="btn-ingress-customize-link" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-xs, 12px); padding:6px 12px; height:32px;">
            <i class="bi bi-sliders"></i> <span data-i18n="Customize Protection Points">${shell.t("Customize Protection Points")}</span>
          </button>
        </div>
      `;
    }

    return `
      <div style="display:flex; flex-direction:column; gap:14px;">
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:14px;">
          <!-- Downloads -->
          <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; border:1px solid var(--os-border-color, transparent);">
            <div style="display:flex; align-items:center; gap:12px;">
              <i class="bi bi-download text-primary" style="font-size:calc(var(--os-text-base) * 1.571);"></i>
              <div>
                <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Browser Downloads">${shell.t("Browser Downloads")}</strong>
                <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Scan files on download finish">${shell.t("Scan files on download finish")}</small>
              </div>
            </div>
            <div class="sec-toggle-group ingress-toggle-group" data-field="downloads">
              <button type="button" class="sec-toggle-btn ${cfg.downloads !== false ? "active allow" : ""}" data-val="true" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="sec-toggle-btn ${cfg.downloads === false ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>
          </div>

          <!-- Removable Media -->
          <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; border:1px solid var(--os-border-color, transparent);">
            <div style="display:flex; align-items:center; gap:12px;">
              <i class="bi bi-usb-drive text-success" style="font-size:calc(var(--os-text-base) * 1.571);"></i>
              <div>
                <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Removable Media">${shell.t("Removable Media")}</strong>
                <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Auto-scan USB drives on mount">${shell.t("Auto-scan USB drives on mount")}</small>
              </div>
            </div>
            <div class="sec-toggle-group ingress-toggle-group" data-field="removable">
              <button type="button" class="sec-toggle-btn ${cfg.removable !== false ? "active allow" : ""}" data-val="true" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="sec-toggle-btn ${cfg.removable === false ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>
          </div>

          <!-- Cloud Sync Inbound -->
          <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; border:1px solid var(--os-border-color, transparent);">
            <div style="display:flex; align-items:center; gap:12px;">
              <i class="bi bi-cloud-arrow-down text-info" style="font-size:calc(var(--os-text-base) * 1.571);"></i>
              <div>
                <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Cloud & Sync Ingress">${shell.t("Cloud & Sync Ingress")}</strong>
                <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Verify cloud-hydrated files">${shell.t("Verify cloud-hydrated files")}</small>
              </div>
            </div>
            <div class="sec-toggle-group ingress-toggle-group" data-field="cloudSync">
              <button type="button" class="sec-toggle-btn ${cfg.cloudSync !== false ? "active allow" : ""}" data-val="true" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="sec-toggle-btn ${cfg.cloudSync === false ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>
          </div>

          <!-- App Center Packages -->
          <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; border:1px solid var(--os-border-color, transparent);">
            <div style="display:flex; align-items:center; gap:12px;">
              <i class="bi bi-box-seam text-warning" style="font-size:calc(var(--os-text-base) * 1.571);"></i>
              <div>
                <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="App Center Ingress">${shell.t("App Center Ingress")}</strong>
                <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Preflight scan third-party packages">${shell.t("Preflight scan third-party packages")}</small>
              </div>
            </div>
            <div class="sec-toggle-group ingress-toggle-group" data-field="appCenter">
              <button type="button" class="sec-toggle-btn ${cfg.appCenter !== false ? "active allow" : ""}" data-val="true" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="sec-toggle-btn ${cfg.appCenter === false ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>
          </div>

          <!-- Backup Restores -->
          <div style="padding:14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; justify-content:space-between; align-items:center; border:1px solid var(--os-border-color, transparent);">
            <div style="display:flex; align-items:center; gap:12px;">
              <i class="bi bi-shield-shaded text-danger" style="font-size:calc(var(--os-text-base) * 1.571);"></i>
              <div>
                <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Backup Restores">${shell.t("Backup Restores")}</strong>
                <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Scan staged restore data before release">${shell.t("Scan staged restore data before release")}</small>
              </div>
            </div>
            <div class="sec-toggle-group ingress-toggle-group" data-field="backupRestores">
              <button type="button" class="sec-toggle-btn ${cfg.backupRestores !== false ? "active allow" : ""}" data-val="true" data-i18n="Enabled">${shell.t("Enabled")}</button>
              <button type="button" class="sec-toggle-btn ${cfg.backupRestores === false ? "active block" : ""}" data-val="false" data-i18n="Disabled">${shell.t("Disabled")}</button>
            </div>
          </div>
        </div>

        <div style="display:flex; justify-content:flex-end; padding-top:4px;">
          <button type="button" class="settings-btn" id="btn-ingress-reset-default" style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-xs, 12px); padding:6px 12px; height:32px;">
            <i class="bi bi-arrow-counterclockwise"></i> <span data-i18n="Reset to Default">${shell.t("Reset to Default")}</span>
          </button>
        </div>
      </div>
    `;
  }

  renderQuarantineList(shell, container) {
    const listEl = container.querySelector("#sec-quarantine-list-container");
    if (!listEl) return;

    const events = this.events || [];
    const countBadge = container.querySelector("#sec-quarantine-count");
    if (countBadge) {
      countBadge.innerHTML = `${events.length} <span data-i18n="Items">${shell.t("Items")}</span>`;
    }

    if (events.length === 0) {
      listEl.innerHTML = `
        <div style="padding:32px; text-align:center; color:var(--os-text-secondary, var(--bs-secondary-color));">
          <i class="bi bi-shield-check text-success" style="font-size:calc(var(--os-text-base) * 2.857); display:block; margin-bottom:12px;"></i>
          <p style="margin:0; font-size:var(--os-text-base, 14px);" data-i18n="Nothing is in quarantine.">${shell.t("Nothing is in quarantine.")}</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:12px;">
        ${events.map(ev => {
          const targetFile = ev.path || ev.objectId || ev.target || "quarantined_object";
          const fileName = this.getFilenameFromPath(targetFile);

          return `
            <div style="padding:16px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; flex-direction:column; gap:10px; border-inline-start:4px solid var(--bs-danger); border:1px solid var(--os-border-color, transparent);">
              <div style="display:flex; justify-content:space-between; align-items:flex-start;">
                <div style="display:flex; align-items:flex-start; gap:12px;">
                  <div style="width:40px; height:40px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, rgba(255,0,0,0.1)); display:grid; place-items:center; font-size:calc(var(--os-text-base) * 1.429); color:var(--bs-danger);">
                    <i class="bi bi-file-earmark-binary-fill"></i>
                  </div>
                  <div>
                    <h4 style="margin:0; font-size:var(--os-text-base, 15px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
                      ${shell.escapeHtml(fileName)}
                    </h4>
                    <div style="font-size:var(--os-text-xs, 12px); color:var(--bs-danger); font-weight:600; margin-top:2px;">
                      <i class="bi bi-virus"></i> ${shell.escapeHtml(ev.threat || ev.threatName || shell.t("Malware Threat Signature"))}
                    </div>
                    <div style="font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); margin-top:3px;">
                      <span data-i18n="Path">${shell.t("Path")}</span>: <code>${shell.escapeHtml(targetFile)}</code>
                    </div>
                  </div>
                </div>

                <span class="badge bg-danger" style="font-size:var(--os-text-xs, 12px); padding:4px 10px;" data-i18n="${ev.verdict || "malicious"}">
                  ${shell.escapeHtml(ev.verdict || "malicious")}
                </span>
              </div>

              <div style="display:flex; justify-content:space-between; align-items:center; font-size:var(--os-text-xs, 12px); color:var(--os-text-secondary, var(--bs-secondary-color)); border-top:1px solid var(--os-border-color, var(--bs-border-color)); padding-top:10px;">
                <span>
                  <span data-i18n="Origin">${shell.t("Origin")}</span>: <strong>${shell.escapeHtml(ev.origin || "ingress")}</strong> · <span data-i18n="Date">${shell.t("Date")}</span>: <strong>${escapeHtml(this.eventDate(ev))}</strong>
                </span>
                <div style="display:flex; gap:8px;">
                  <button class="settings-btn btn-inspect-event" data-id="${ev.eventId}" style="padding:4px 10px; font-size:var(--os-text-xs, 12px); height:30px;">
                    <i class="bi bi-info-circle"></i> <span data-i18n="Details">${shell.t("Details")}</span>
                  </button>
                  <button class="settings-btn btn-release-quarantine" data-id="${ev.eventId}" style="padding:4px 10px; font-size:var(--os-text-xs, 12px); height:30px;">
                    <i class="bi bi-unlock"></i> <span data-i18n="Release...">${shell.t("Release...")}</span>
                  </button>
                  <button class="settings-btn text-danger btn-delete-quarantine" data-id="${ev.eventId}" style="padding:4px 10px; font-size:var(--os-text-xs, 12px); height:30px;">
                    <i class="bi bi-trash3"></i> <span data-i18n="Delete">${shell.t("Delete")}</span>
                  </button>
                </div>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `;

    this.bindQuarantineEvents(shell, container);
  }

  bindQuarantineEvents(shell, container) {
    container.querySelectorAll(".btn-delete-quarantine").forEach(btn => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        const confirmed = await window.AppMageDialog?.confirm?.(
          shell.t("Permanently delete this quarantined threat?"),
          { title: shell.t("Delete Threat"), okText: shell.t("Delete Permanently"), isDestructive: true }
        );
        if (!confirmed) return;

        const done = await attempt(shell, shell.t("The threat could not be deleted. It is still in quarantine."),
          () => shell.rpc("SecurityRpc.deleteEvent", { eventId: id }, { elevationToken: shell.elevationToken }), { button: btn });
        if (!done) return;
        this.events = (this.events || []).filter(e => e.eventId !== id);
        this.renderQuarantineList(shell, container);
        shell.showStatus(shell.t("Threat deleted permanently"), "success");
      });
    });

    container.querySelectorAll(".btn-release-quarantine").forEach(btn => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.id;
        const confirmed = await window.AppMageDialog?.confirm?.(
          shell.t("Release this quarantined file back to its original location?"),
          { title: shell.t("Release File"), okText: shell.t("Release"), isDestructive: false }
        );
        if (!confirmed) return;

        const done = await attempt(shell, shell.t("The file could not be released. It is still in quarantine."),
          () => shell.rpc("SecurityRpc.releaseEvent", { eventId: id }, { elevationToken: shell.elevationToken }), { button: btn });
        if (!done) return;
        this.events = (this.events || []).filter(e => e.eventId !== id);
        this.renderQuarantineList(shell, container);
        shell.showStatus(shell.t("Threat object released from quarantine"), "success");
      });
    });

    container.querySelectorAll(".btn-inspect-event").forEach(btn => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.id;
        const ev = this.events.find(e => e.eventId === id);
        if (ev) this.showEventDetailsModal(shell, ev);
      });
    });
  }

  async bindEvents(shell, container) {
    const setupToggleGroup = (group, isAllowBlock = false) => {
      if (!group) return;
      const btns = group.querySelectorAll(".sec-toggle-btn");
      btns.forEach(btn => {
        btn.addEventListener("click", () => {
          btns.forEach(b => b.className = "sec-toggle-btn");
          const isTrue = btn.dataset.val === "true";
          if (isAllowBlock) {
            btn.className = `sec-toggle-btn active ${isTrue ? "allow" : "block"}`;
          } else {
            btn.className = `sec-toggle-btn active ${isTrue ? "primary" : "block"}`;
          }
          shell.changed?.(); // Saved at once
        });
      });
    };

    const masterGroup = container.querySelector("#sec-master-toggle-group");
    if (masterGroup) setupToggleGroup(masterGroup);

    container.querySelectorAll(".ingress-toggle-group").forEach(g => setupToggleGroup(g, true));

    const updateIngressView = () => {
      const area = container.querySelector("#sec-ingress-content-area");
      if (area) {
        area.innerHTML = this.renderIngressContent(shell, this.ingressConfig || {});
        container.querySelectorAll(".ingress-toggle-group").forEach(g => setupToggleGroup(g, true));
        bindIngressActions();
      }
      const defaultBtn = container.querySelector("#btn-ingress-mode-default");
      const customBtn = container.querySelector("#btn-ingress-mode-custom");
      if (defaultBtn && customBtn) {
        defaultBtn.className = `sec-toggle-btn ${!this.isCustomIngress ? "active allow" : ""}`;
        customBtn.className = `sec-toggle-btn ${this.isCustomIngress ? "active primary" : ""}`;
      }
    };

    const bindIngressActions = () => {
      container.querySelector("#btn-ingress-customize-link")?.addEventListener("click", () => {
        this.isCustomIngress = true;
        updateIngressView();
        shell.changed?.(); // Saved at once
      });
      container.querySelector("#btn-ingress-reset-default")?.addEventListener("click", () => {
        this.isCustomIngress = false;
        this.ingressConfig = {
          enabled: true,
          downloads: true,
          removable: true,
          cloudSync: true,
          appCenter: true,
          backupRestores: true
        };
        updateIngressView();
        shell.changed?.(); // Saved at once
      });
    };

    container.querySelector("#btn-ingress-mode-default")?.addEventListener("click", () => {
      this.isCustomIngress = false;
      updateIngressView();
      shell.changed?.(); // Saved at once
    });

    container.querySelector("#btn-ingress-mode-custom")?.addEventListener("click", () => {
      this.isCustomIngress = true;
      updateIngressView();
      shell.changed?.(); // Saved at once
    });

    bindIngressActions();

    const updateBtn = container.querySelector("#btn-update-signatures");
    if (updateBtn) {
      updateBtn.addEventListener("click", async () => {
        await shell.runPanelOperation(
          { button: updateBtn, loadingText: shell.t("Refreshing signatures in task manager..."), successText: shell.t("Signatures updated successfully!") },
          async () => {
            await shell.rpc("SecurityRpc.updateSignatures", {}, { elevationToken: shell.elevationToken });
            await this.render(shell, container);
            await this.bindEvents(shell, container);
          }
        );
      });
    }

    const socket = shell.appClient?.socket || shell.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    this.destroy(); // drawn again: one listener, not one more each time
    if (socket) {
      const onProgress = (task) => {
        if (task.type === "security-scan" || task.kind?.startsWith("security.scan") || task.title?.includes("Malware Scan")) {
          const banner = container.querySelector("#sec-active-scan-banner");
          const bannerTitle = container.querySelector("#sec-scan-banner-title");
          const bannerDesc = container.querySelector("#sec-scan-banner-desc");
          const progressBar = container.querySelector("#sec-scan-progress-bar");
          
          if (task.status === "running") {
            if (banner) banner.style.display = "block";
            // label-ok: our own name of the running scan
            if (bannerTitle) bannerTitle.textContent = task.title || shell.t("Scanning system...");
            if (bannerDesc) bannerDesc.textContent = task.message || shell.t("Inspecting files...");
            if (progressBar && task.progress !== undefined && task.progress !== null) progressBar.style.width = `${task.progress}%`;
            this.activeScan = { ...(this.activeScan || {}), taskId: task.id };
          } else if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
            if (banner) banner.style.display = "none";
            this.activeScan = null;
          }
        }
      };
      socket.on("task-progress", onProgress);
      this._stopProgress = () => socket.off?.("task-progress", onProgress);
    }

    container.querySelector("#btn-open-scan-dialog")?.addEventListener("click", () => this.showScanDialog(shell, container));
    this.bindDiskProtection(shell, container);

    const cancelButton = container.querySelector("#btn-cancel-active-scan");
    cancelButton?.addEventListener("click", async () => {
      const taskId = this.activeScan?.taskId;
      if (!await attempt(shell, shell.t("The scan could not be cancelled. It is still running."), () => shell.rpc("SecurityRpc.cancelScan", { taskId }), { button: cancelButton })) return;
      this.activeScan = null;
      const banner = container.querySelector("#sec-active-scan-banner");
      if (banner) banner.style.display = "none";
      shell.showStatus(shell.t("Malware scan cancelled"), "info");
    });
  }

  /** The page is left: the scan goes on, its progress is no longer followed here. */
  destroy() {
    this._stopProgress?.();
    this._stopProgress = null;
  }

  showScanDialog(shell, container) {
    document.querySelector(".security-scan-modal")?.remove();
    const defaultCustomPath = this.userDirs?.downloads || this.userDirs?.home || "~/Downloads";
    const modal = document.createElement("div");
    modal.className = "security-scan-modal";
    modal.style.cssText = `
      position:fixed; inset:0; z-index:10000; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); backdrop-filter:blur(8px);
      display:grid; place-items:center; padding:20px;
    `;

    modal.innerHTML = `
      <div class="settings-group glass" style="width:min(520px, 100%); padding:24px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; box-shadow:var(--os-shadow-lg);">
        <header style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom:12px;">
          <h3 style="margin:0; font-size:var(--os-text-lg, 17px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi bi-radar text-primary"></i> <span data-i18n="Manual Malware Scan">${this.t("Manual Malware Scan")}</span>
          </h3>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="btn-close-modal" style="background:transparent; border:none; color:inherit; font-size:var(--os-text-lg); cursor:pointer;"><i class="bi bi-x-lg"></i></button>
        </header>

        <form id="form-run-scan" style="display:flex; flex-direction:column; gap:14px;">
          <div>
            <label style="font-size:var(--os-text-sm, 13px); font-weight:600; display:block; margin-bottom:8px; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Select Scan Target">${this.t("Select Scan Target")}</label>
            <div style="display:flex; flex-direction:column; gap:8px;">
              <label style="padding:12px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:12px; cursor:pointer;">
                <input type="radio" name="scanType" value="quick" checked style="width:18px; height:18px;">
                <div>
                  <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Quick Scan (Downloads & Desktop)">${this.t("Quick Scan (Downloads & Desktop)")}</strong>
                  <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Scans common download and staging directories">${this.t("Scans common download and staging directories")}</small>
                </div>
              </label>

              <label style="padding:12px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:12px; cursor:pointer;">
                <input type="radio" name="scanType" value="home" style="width:18px; height:18px;">
                <div>
                  <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="User Home Directory (All Documents)">${this.t("User Home Directory (All Documents)")}</strong>
                  <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Scans entire ~/ directory and subfolders">${this.t("Scans entire ~/ directory and subfolders")}</small>
                </div>
              </label>

              <label style="padding:12px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:12px; cursor:pointer;">
                <input type="radio" name="scanType" value="system" style="width:18px; height:18px;">
                <div>
                  <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Full Mutable System (/var & Containers)">${this.t("Full Mutable System (/var & Containers)")}</strong>
                  <small style="color:var(--os-text-secondary, var(--bs-secondary-color)); font-size:var(--os-text-xs, 12px);" data-i18n="Scans all writable data partitions, Waydroid, and container volumes">${this.t("Scans all writable data partitions, Waydroid, and container volumes")}</small>
                </div>
              </label>

              <label style="padding:12px 14px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; align-items:center; gap:12px; cursor:pointer;" id="label-custom-scan">
                <input type="radio" name="scanType" value="custom" id="radio-custom-scan" style="width:18px; height:18px;">
                <div style="flex:1;">
                  <strong style="font-size:var(--os-text-base, 14px); display:block; color:var(--os-text-primary, var(--bs-heading-color));" data-i18n="Custom Directory Path">${this.t("Custom Directory Path")}</strong>
                  <input type="text" name="customPath" id="input-custom-scan-path" placeholder="${escapeHtml(defaultCustomPath)}" value="${escapeHtml(defaultCustomPath)}" class="settings-input" style="width:100%; margin-top:6px;">
                </div>
              </label>
            </div>
          </div>

          <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:8px; border-top:1px solid var(--os-border-color, var(--bs-border-color)); padding-top:14px;">
            <button type="button" class="settings-btn btn-close-modal" data-i18n="Cancel">${this.t("Cancel")}</button>
            <button type="submit" id="btn-start-scan" class="settings-btn settings-btn-primary" data-i18n="Start Scan">${this.t("Start Scan")}</button>
          </div>
        </form>
      </div>
    `;

    const customInput = modal.querySelector("#input-custom-scan-path");
    const customRadio = modal.querySelector("#radio-custom-scan");

    // Automatically select text on input focus or when clicking custom label
    customInput?.addEventListener("focus", () => {
      if (customRadio) customRadio.checked = true;
      customInput.select();
    });
    customRadio?.addEventListener("change", () => {
      if (customRadio.checked) customInput?.focus();
    });

    modal.querySelectorAll(".btn-close-modal").forEach(b => b.addEventListener("click", () => modal.remove()));

    modal.querySelector("#form-run-scan").addEventListener("submit", async (e) => {
      e.preventDefault();
      const formData = new FormData(e.target);
      const scanType = formData.get("scanType");
      const targetPath = scanType === "custom" ? formData.get("customPath") : scanType;

      modal.remove();

      // Show non-blocking active banner in panel
      const banner = container.querySelector("#sec-active-scan-banner");
      const bannerTitle = container.querySelector("#sec-scan-banner-title");
      const bannerDesc = container.querySelector("#sec-scan-banner-desc");
      const progressBar = container.querySelector("#sec-scan-progress-bar");
      if (banner) {
        banner.style.display = "block";
        if (bannerTitle) bannerTitle.textContent = `${this.t("Scanning")} ${targetPath}...`;
        if (bannerDesc) bannerDesc.textContent = this.t("Background task running in Centralized Task Manager.");
        if (progressBar) progressBar.style.width = "5%";
      }

      this.activeScan = { targetPath, startTime: Date.now() };

      try {
        const resultPromise = shell.rpc("SecurityRpc.scanTarget", { targetPath, scanType }, { elevationToken: shell.elevationToken, timeoutMs: SCAN_WAIT_MS });
        this.activeScan = { targetPath, startTime: Date.now(), ...(this.activeScan || {}) };

        const result = await resultPromise;
        if (banner) banner.style.display = "none";
        this.activeScan = null;

        if (!result.cancelled) {
          this.showScanResultModal(shell, result);
        }
      } catch (err) {
        if (banner) banner.style.display = "none";
        this.activeScan = null;
        this.log.warn("The malware scan failed", { code: err?.code, error: err?.message });
        await shell.alertDialog(err?.code === "SCAN_PATH_MISSING"
          ? this.t("This folder doesn't exist: {path}", { path: targetPath })
          : this.t("The scan did not finish, so it is not known whether these files are safe. Try again."), { title: this.t("That didn't work"), severity: "error", icon: "error" });
      }
    });

    document.body.appendChild(modal);
  }

  showScanResultModal(shell, res) {
    document.querySelector(".scan-result-modal")?.remove();
    const modal = document.createElement("div");
    modal.className = "scan-result-modal";
    modal.style.cssText = `
      position:fixed; inset:0; z-index:10000; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); backdrop-filter:blur(8px);
      display:grid; place-items:center; padding:20px;
    `;

    // The server's own words for this result (helpers/scan-result.js), the same everywhere it is told.
    const isClean = res.outcome === "clean";
    const found = Number(res.infectedFiles) || 0;
    const [verdict, ...details] = (res.words || []).map(({ text, values }) => this.t(text, values));
    modal.innerHTML = `
      <div class="settings-group glass" style="width:min(500px, 100%); padding:24px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; box-shadow:var(--os-shadow-lg);">
        <header style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom:12px;">
          <h3 style="margin:0; font-size:var(--os-text-lg, 17px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi ${isClean ? "bi-shield-check text-success" : "bi-shield-exclamation text-danger"}"></i>
            <span data-i18n="Scan Results">${this.t("Scan Results")}</span>
          </h3>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="btn-close-modal" style="background:transparent; border:none; color:inherit; font-size:var(--os-text-lg); cursor:pointer;"><i class="bi bi-x-lg"></i></button>
        </header>

        <div style="padding:16px; background:var(--os-surface-1, rgba(0,0,0,0.15)); border-radius:var(--os-radius-sm); display:flex; flex-direction:column; gap:10px;">
          <div style="font-size:var(--os-text-base, 15px); font-weight:600; color:${isClean ? "var(--bs-success)" : "var(--bs-danger)"};">
            ${escapeHtml(verdict)}
          </div>
          ${details.map((line) => `<div data-scan-detail>${escapeHtml(line)}</div>`).join("")}
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:var(--os-text-sm, 13px);">
            <div><span data-i18n="Target">${this.t("Target")}</span>: <code>${shell.escapeHtml(res.targetPath)}</code></div>
            <div><span data-i18n="Infected Files">${this.t("Infected Files")}</span>: <strong>${found}</strong></div>
            <div><span data-i18n="Duration">${this.t("Duration")}</span>: <strong>${(res.durationMs / 1000).toFixed(2)}s</strong></div>
          </div>
        </div>

        ${res.threats?.length > 0 ? `
          <div style="display:flex; flex-direction:column; gap:8px; max-height:180px; overflow-y:auto;">
            ${res.threats.map(th => `
              <div style="padding:10px; background:var(--os-surface-2, rgba(255,0,0,0.1)); border-radius:var(--os-radius-sm); font-size:var(--os-text-sm, 13px); color:var(--bs-danger);">
                <strong>${shell.escapeHtml(th.threat)}</strong>: <code>${shell.escapeHtml(th.path)}</code>
              </div>
            `).join("")}
          </div>
        ` : ""}

        <div style="display:flex; justify-content:flex-end; gap:10px;">
          <button type="button" class="settings-btn settings-btn-primary btn-close-modal" data-i18n="Close">${this.t("Close")}</button>
        </div>
      </div>
    `;

    modal.querySelectorAll(".btn-close-modal").forEach(b => b.addEventListener("click", () => modal.remove()));
    document.body.appendChild(modal);
  }

  showEventDetailsModal(shell, ev) {
    document.querySelector(".event-detail-modal")?.remove();
    const modal = document.createElement("div");
    modal.className = "event-detail-modal";
    modal.style.cssText = `
      position:fixed; inset:0; z-index:10000; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); backdrop-filter:blur(8px);
      display:grid; place-items:center; padding:20px;
    `;

    const targetFile = ev.path || ev.objectId || ev.target || "quarantined_object";
    const fileName = this.getFilenameFromPath(targetFile);

    modal.innerHTML = `
      <div class="settings-group glass" style="width:min(540px, 100%); padding:24px; border-radius:var(--os-radius-md); display:flex; flex-direction:column; gap:16px; box-shadow:var(--os-shadow-lg);">
        <header style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom:12px;">
          <h3 style="margin:0; font-size:var(--os-text-lg, 17px); font-weight:700; color:var(--os-text-primary, var(--bs-heading-color));">
            <i class="bi bi-shield-lock-fill text-danger"></i> <span data-i18n="Quarantine Threat Details">${this.t("Quarantine Threat Details")}</span>
          </h3>
          <button aria-label="Close" data-i18n-aria-label="Close" type="button" class="btn-close-modal" style="background:transparent; border:none; color:inherit; font-size:var(--os-text-lg); cursor:pointer;"><i class="bi bi-x-lg"></i></button>
        </header>

        <div style="display:flex; flex-direction:column; gap:10px; font-size:var(--os-text-sm, 13px);">
          <div><strong><span data-i18n="File Name">${this.t("File Name")}</span>:</strong> <code style="font-size:var(--os-text-base); font-weight:700; color:var(--bs-danger);">${shell.escapeHtml(fileName)}</code></div>
          <div><strong><span data-i18n="Threat Signature">${this.t("Threat Signature")}</span>:</strong> <span class="badge bg-danger" style="font-size:var(--os-text-xs);">${shell.escapeHtml(ev.threat || ev.threatName || this.t("Malware"))}</span></div>
          <div><strong><span data-i18n="Original Path">${this.t("Original Path")}</span>:</strong> <code>${shell.escapeHtml(targetFile)}</code></div>
          <div><strong><span data-i18n="Event ID">${this.t("Event ID")}</span>:</strong> <code>${shell.escapeHtml(ev.eventId)}</code></div>
          <div><strong><span data-i18n="Detection Scope">${this.t("Detection Scope")}</span>:</strong> ${shell.escapeHtml(ev.origin || "ingress")}</div>
          <div><strong><span data-i18n="Quarantine Timestamp">${this.t("Quarantine Timestamp")}</span>:</strong> ${escapeHtml(this.eventDate(ev))}</div>
          <div><strong><span data-i18n="Current State">${this.t("Current State")}</span>:</strong> <span class="badge bg-secondary">${shell.escapeHtml(ev.state || "quarantined")}</span></div>
        </div>

        <div style="display:flex; justify-content:flex-end; gap:10px; border-top:1px solid var(--os-border-color, var(--bs-border-color)); padding-top:14px;">
          <button type="button" class="settings-btn btn-close-modal" data-i18n="Close">${this.t("Close")}</button>
        </div>
      </div>
    `;

    modal.querySelectorAll(".btn-close-modal").forEach(b => b.addEventListener("click", () => modal.remove()));
    document.body.appendChild(modal);
  }

  /** The word at the top: whether a scan can run, or, with a scanner for arriving files, whether that is on. */
  statusBadge(status, switchedOn) {
    const arriving = status?.arrivalScanning === true, active = status?.active === true;
    // Old signatures miss newer malware, so nothing is called protected with them.
    if (status?.signaturesOutdated === true && (arriving ? switchedOn : active)) return { good: false, word: "Signatures out of date", look: "bg-warning text-dark" };
    const good = active && (!arriving || switchedOn);
    return { good, word: arriving ? (good ? "Active" : "Disabled") : good ? "Ready" : "Not available", look: good ? "bg-success" : "bg-secondary" };
  }

  async save(shell) {
    const container = document.querySelector('[data-testid="security-settings-panel"]');
    // Without a scanner for arriving files the page has no setting to save.
    if (!container || !this.arrivalScanning) return { success: true };

    const isMasterActive = container.querySelector("#sec-master-toggle-group .sec-toggle-btn.active")?.dataset.val === "true";
    let ingressPayload = { enabled: isMasterActive };

    if (this.isCustomIngress) {
      container.querySelectorAll(".ingress-toggle-group").forEach(group => {
        const field = group.dataset.field;
        const val = group.querySelector(".sec-toggle-btn.active")?.dataset.val === "true";
        ingressPayload[field] = val;
      });
    } else {
      // Default: all ingress points are enabled
      ingressPayload = {
        enabled: isMasterActive,
        downloads: true,
        removable: true,
        cloudSync: true,
        appCenter: true,
        backupRestores: true
      };
    }

    await shell.rpc("SecurityRpc.setIngressConfig", ingressPayload, { elevationToken: shell.elevationToken });
    this.ingressConfig = { ...this.ingressConfig, ...ingressPayload };

    const badge = container.querySelector("#sec-status-badge");
    if (badge) {
      // "Active" is what the service answers, not the switch: without a scanner or signatures it isn't.
      this.status = await shell.rpc("SecurityRpc.getStatus", {}).catch(() => ({ ...this.status, active: false }));
      const { good, word, look } = this.statusBadge(this.status, isMasterActive);
      badge.className = `badge ${look}`;
      badge.innerHTML = `<i class="bi ${good ? "bi-shield-fill-check" : "bi-shield-fill-exclamation"}"></i> ${shell.t(word)}`;
      badge.setAttribute("data-i18n", word);
    }

    return { success: true };
  }
}
