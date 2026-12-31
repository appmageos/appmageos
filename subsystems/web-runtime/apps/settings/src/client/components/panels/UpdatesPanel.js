import { escapeHtml } from "@appmage/app-sdk";
/**
 * Settings -> System -> Updates (delta-upgrade-pipeline-latest
 * §35-§54). Backend-authoritative state -- this panel never infers state
 * from a progress number (§53). Four independent policies (§39): check,
 * notify, auto-download, auto-restart are NOT the same thing.
 */
// Update preferences are machine-wide: locked with the other administrator settings until Settings
// is unlocked (Root1 org.appmage.system.update.policy through the unlock's approval).
import { updateCanRetry, updateFailureText, updateSize } from "@appmage/app-sdk/update-failure";
import { machineLock, machineLockHtml, unlockSettings } from "./helpers/machineAccountAdmin.js";

// Why the last check ended without an answer (OSUpdateService checkProblem; First-Run
// spec §4: say which problem it is and what happens next). Each sentence is a translation key.
export const CHECK_PROBLEM_WORDS = Object.freeze({
  offline: "You're offline. Updates will be checked when you're back online.",
  "network-sign-in": "This network needs you to sign in first. Updates will be checked once you're signed in.",
  "portal-unreachable": "The update service can't be reached right now. Try again later.",
  verify: "The update information couldn't be verified. Your system was not changed.",
  stale: "The update information is out of date. Check this computer's date and time. If they are right, try again later.",
  failed: "Couldn't check for updates. Try again later.",
});

// Why an update leaves the start-up program alone (appmage_secureboot_keys.py). Each sentence is a translation key.
const START_PROGRAM_LEFT = Object.freeze({
  "other-system": "Another system on this computer uses the same start-up program, so AppMageOS leaves that program as it is. System updates still work.",
  unreadable: "AppMageOS could not check the start-up program, so that program was not updated. System updates still work."
});

/** The words for a check problem code (unknown codes read as "failed"), or null. */
export function checkProblemWords(code) {
  return code ? (CHECK_PROBLEM_WORDS[code] || CHECK_PROBLEM_WORDS.failed) : null;
}

/** What changes the system for everyone on this computer: only with an administrator's approval. */
const CHANGES = { download: "UpdateRpc.startUpdate", cancel: "UpdateRpc.cancelUpdate" };
const needsAdministrator = (error) => error?.code === "ADMIN_REQUIRED" || /administrator/iu.test(String(error?.message));

export default class UpdatesPanel {
  static id = "updates";
  // Does not apply everywhere (the availability resolver; Settings greys it with the reason).
  static requires = ["feature:systemUpdates"];
  static label = "Updates";
  static icon = "bi bi-arrow-repeat";
  static position = 5;
  static adminOnly = false;
  static immediate = true;

  get log() {
    return this.shell?.log
      || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("UpdatesPanel")
        : (window.Logger ? new window.Logger("UpdatesPanel") : console));
  }
  t(k, r) { return this.shell?.t ? this.shell.t(k, r) : k; }

  async render(shell, container) {
    this.shell = shell;
    this.container = container;
    this._checking = false;
    // Whether this person can unlock Settings at all (an administrator), for the lock's wording.
    this._administrator = await shell.rpc("OSElevationRpc.getStatus").then((r) => r?.canAttemptElevation !== false).catch(() => true);
    await this._refresh();
    // Stopped by destroy() when Settings leaves this panel; the old DOMNodeRemovedFromDocument
    // listener never fired (the container is reused), so the timer kept drawing Updates over
    // whichever panel came next (2026-12-06).
    this._poll = setInterval(() => this._refresh().catch(() => {}), 4000);
  }

  destroy() {
    clearInterval(this._poll);
    this._poll = null;
    this._retired = true;
  }

  async _refresh() {
    if (this._retired) return;
    let status, prefs = null, history = null;
    // An unread status is never shown as "up to date": the first time it is the page's error with Try again, later the page stays as it was.
    try { status = await this.shell.rpc("UpdateRpc.getStatus") || {}; } catch (e) { this.log.warn?.("getStatus", e); if (this._status) return; throw e; }
    try { prefs = (await this.shell.rpc("UpdateRpc.getPreferences"))?.preferences || {}; } catch (e) { this.log.warn?.("getPreferences", e); }
    try { history = (await this.shell.rpc("UpdateRpc.getHistory"))?.history || []; } catch (e) { this.log.warn?.("getHistory", e); }
    // A machine whose profile turned installing off (cloud-try §14.4) never suggests installing.
    if (status.mode === "live") {
      try { status.installOff = ((await this.shell.rpc("MachinePolicyRpc.getRestrictions"))?.off || []).some((o) => o.feature === "installer"); } catch {}
    }
    // Left while the answers were on their way: never draw over the next panel.
    if (this._retired || (this.shell?.activePanelInstance && this.shell.activePanelInstance !== this)) { this.destroy(); return; }
    this._status = status; this._prefs = prefs;
    this.container.innerHTML = this._html(status, prefs, history);
    this._wire();
  }

  _html(s, prefs, history) {
    const p = prefs || {};
    const unread = (text) => `<div class="settings-row" role="alert"><span style="color:var(--os-text-secondary)">${text}</span></div>`;
    const esc = (x) => this.shell.escapeHtml(String(x ?? ""));
    const running = esc(s.runningVersion || "");
    const live = s.mode === "live";
    const dev = s.mode === "development";
    const lock = machineLock(this.shell, { administrator: this._administrator !== false });
    const off = lock.locked;

    let statusCard;
    if (live) {
      statusCard = `<div class="settings-row"><i class="bi bi-usb-drive"></i>
        <span>${s.installOff ? this.t("Updates aren't available on this computer.") : this.t("Updates aren't available in live mode. Install AppMageOS to receive updates.")}</span></div>`;
    } else if (dev && !s.previewEnabled) {
      statusCard = this._devCard(p, off);
    } else {
      statusCard = (dev && prefs ? this._devCard(p, off) : "") + this._statusCard(s, esc, running);
    }

    const autoDownload = !!p.downloadAutomatically;
    return `
    <div class="settings-group glass">
      <h3 class="group-title">${this.t("AppMageOS Updates")}</h3>
      <div class="settings-row"><span>${this.t("Version")}</span><span style="font-weight:600">${running || "—"}</span></div>
      ${statusCard}
      ${START_PROGRAM_LEFT[s.startProgram] ? `<div class="settings-row" data-testid="updates-start-program"><i class="bi bi-info-circle"></i>
        <span>${esc(this.t(START_PROGRAM_LEFT[s.startProgram]))}</span></div>` : ""}
    </div>

    <div class="settings-group glass" ${live ? "style='opacity:.5;pointer-events:none'" : ""}>
      <h3 class="group-title">${this.t("Automatic updates")}</h3>
      ${off ? `<div class="settings-row" data-testid="updates-locked">${machineLockHtml(this.shell, lock, esc)}</div>` : ""}
      ${!prefs ? unread(this.t("These settings couldn't be read. Trying again…")) : `${this._toggle("check", this.t("Check for updates automatically"),
        this.t("Periodically checks whether a newer AppMageOS release is available. This does not download or install updates."),
        p.checkAutomatically !== false, off)}
      ${this._toggle("notify", this.t("Notify me when updates are available"),
        this.t("Shows a notification when a new AppMageOS version is available."),
        p.notifyAvailable !== false, off)}
      ${this._toggle("download", this.t("Download updates automatically"),
        this.t("Downloads and prepares AppMageOS updates in the background. A restart is still required before the new version becomes active."),
        autoDownload, off)}
      ${autoDownload ? this._toggle("metered", this.t("Download over metered connections"),
        "", !!p.downloadOverMetered, off) : ""}`}
    </div>

    <div class="settings-group glass">
      <h3 class="group-title">${this.t("Update history")}</h3>
      ${!history ? unread(this.t("The update history couldn't be read. Trying again…")) : history.length ? history.slice(0, 12).map(h => `
        <div class="settings-row">
          <span>${esc(h.version || h.targetVersion || "")} · ${esc(this._historyLabel(h))}</span>
          <span style="color:var(--os-text-secondary)">${esc(this._date(h.at))}</span>
        </div>`).join("") : `<div class="settings-row"><span style="color:var(--os-text-secondary)">${this.t("No updates yet.")}</span></div>`}
    </div>`;
  }

  /** A development image never installs updates; the preview runs the real check, download and verification. */
  _devCard(p, locked) {
    return `<div class="settings-row" data-testid="updates-dev-image"><i class="bi bi-tools"></i>
        <div style="flex:1"><div style="font-weight:600">${this.t("Development image")}</div>
        <div style="font-size:var(--os-text-xs);color:var(--os-text-secondary)">${this.t("AppMageOS updates are never installed on a development image.")}</div></div></div>
      ${this._toggle("preview", this.t("Preview release updates"),
        this.t("Checks, downloads and verifies the published release exactly like an installed system, then stops before installing it."),
        !!p.devImagePreview, locked)}`;
  }

  _statusCard(s, esc, running) {
    const st = s.state || "IDLE";
    const v = esc(s.targetVersion || "");
    const dl = s.downloadBytesEstimate ? this._mb(s.downloadBytesEstimate) : null;
    const problem = checkProblemWords(s.checkProblem);
    // "Up to date" only after a check that ended with it: a computer that never checked, or that was told of an update
    // it can't take yet, is not up to date.
    const upToDate = Boolean(s.lastCheckedAt) && (!s.message || /^AppMageOS is up to date\.?$/u.test(s.message));
    // Checking needs the internet: data-requires lets the shell's one availability renderer grey
    // the button with the resolver's words and next step while offline or behind a sign-in page.
    const checkButton = this._checking ? `<button class="installer-button" data-act="check" disabled>${this.t("Checking for updates…")}</button>`
      : `<button class="installer-button" data-act="check" data-requires="network.internet">${problem ? this.t("Try again") : this.t("Check for updates")}</button>`;
    const map = {
      IDLE: () => (problem ? `<div class="settings-row" data-testid="updates-check-problem" data-problem="${esc(s.checkProblem)}"><i class="bi bi-exclamation-circle"></i>
        <span>${esc(this.t(problem))}</span>
        ${checkButton}</div>` : !upToDate ? `<div class="settings-row" data-testid="updates-not-checked"><i class="bi bi-info-circle"></i>
        <span>${s.lastCheckedAt && s.message ? esc(this.t(s.message)) : this.t("AppMageOS has not checked for updates yet.")}</span>
        ${checkButton}</div>` : `<div class="settings-row is-safe"><i class="bi bi-check-circle-fill"></i>
        <span>${this.t("AppMageOS is up to date")}</span>
        ${checkButton}</div>`),
      CHECKING: () => `<div class="settings-row"><span>${this.t("Checking for updates…")}</span></div>`,
      AVAILABLE: () => `<div class="settings-row">
        <div style="flex:1"><div style="font-weight:600">${this.t("AppMageOS {v} is available", { v })}</div>
        ${dl ? `<div style="font-size:var(--os-text-xs);color:var(--os-text-secondary)">${this.t("Download required: about {n}", { n: dl })}</div>` : ""}</div>
        ${this._change("download", this.t("Download update"), "primary")}</div>`,
      WAITING_FOR_POLICY: () => `<div class="settings-row"><span>${this.t("Waiting for connection")}</span></div>`,
      PREPARING: () => this._progress(this.t("Preparing update…"), s),
      TRANSFERRING_ROOT: () => this._progress(this.t("Downloading update"), s, true),
      TRANSFERRING_VERITY: () => this._progress(this.t("Preparing update…"), s),
      VERIFYING: () => `<div class="settings-row"><span>${this.t("Verifying update…")}</span></div>`,
      COMMITTING: () => `<div class="settings-row"><span>${this.t("Finishing update…")}</span></div>`,
      READY_TO_RESTART: () => s.preview ? `<div class="settings-row" data-testid="updates-preview-ready">
        <div style="flex:1"><div style="font-weight:600">${this.t("Ready to install — restart to apply")}</div>
        <div style="font-size:var(--os-text-xs);color:var(--os-text-secondary)">${this.t("AppMageOS {v} is downloaded and verified. Preview on a development image: it is never installed.", { v })}</div></div>
        <span class="badge" style="background:var(--os-accent);color:var(--os-on-color);padding:2px 8px;border-radius:var(--os-radius-xs)">${this.t("Preview")}</span>
        ${this._change("cancel", this.t("Discard"))}</div>` : `<div class="settings-row">
        <div style="flex:1"><div style="font-weight:600">${this.t("Ready to restart")}</div>
        <div style="font-size:var(--os-text-xs);color:var(--os-text-secondary)">${this.t("AppMageOS {v} will be applied on restart.", { v })}</div></div>
        ${this._change("apply", this.t("Restart now"), "primary")}</div>`,
      TRIAL_BOOT: () => `<div class="settings-row"><span>${this.t("Ready to restart")}</span></div>`,
      SUCCESS: () => `<div class="settings-row is-safe"><i class="bi bi-check-circle-fill"></i>
        <span>${this.t("AppMageOS is up to date")}</span></div>`,
      FAILED: () => `<div class="settings-row" data-testid="updates-failed" data-code="${esc(s.failureCode || "failed")}">
        <div style="flex:1"><div style="font-weight:600">${this.t("Update failed")}</div>
        <div style="font-size:var(--os-text-xs);color:var(--os-text-secondary)">${esc(updateFailureText((k, r) => this.t(k, r), s))} ${this.t("Your current system was not changed.")}</div></div>
        ${!updateCanRetry(s) ? "" : this._change("download", this.t("Try again"))}</div>`,
      REVERTED: () => `<div class="settings-row">
        <div style="flex:1"><div style="font-weight:600">${this.t("Update reverted")}</div>
        <div style="font-size:var(--os-text-xs);color:var(--os-text-secondary)">${this.t("The system returned to {r} because {v} did not finish starting successfully.", { r: running, v })}</div></div>
        ${this._change("download", this.t("Try again"))}</div>`,
      CANCELLED: () => `<div class="settings-row"><span>${this.t("Update cancelled")}</span>
        ${checkButton}</div>`,
    };
    const busy = ["PREPARING", "TRANSFERRING_ROOT", "TRANSFERRING_VERITY", "VERIFYING", "COMMITTING"].includes(st);
    const card = map[st] || map.IDLE; // html-ok: the cards above, each value escaped there
    return card() + (busy ? `<div class="settings-row">${this._change("cancel", this.t("Cancel"))}</div>` : "");
  }

  /** A button that changes the system for everyone here: it asks an administrator first (_wire). Someone
   *  who is not one reads who can do it instead. */
  _change(act, label, kind = "") {
    if (this._administrator === false && !this.shell.elevationToken && (act !== "apply" || this._othersSignedIn)) {
      const esc = (x) => this.shell.escapeHtml(String(x ?? ""));
      return machineLockHtml(this.shell, machineLock(this.shell, { administrator: false }), esc);
    }
    return `<button class="installer-button ${kind}" data-act="${act}">${label}</button>`;
  }

  /** Restart into the prepared update: at once for the person alone at this computer, else an administrator is asked. */
  async _restart() {
    try {
      await this.shell.rpc("UpdateRpc.applyNow");
    } catch (error) {
      if (!needsAdministrator(error)) throw error;
      this._othersSignedIn = true;
      if (this._administrator !== false) await this.shell.rpc("UpdateRpc.applyNow", {}, { elevationToken: await this.shell.ensureElevated() });
    }
  }

  _progress(label, s, showBytes) {
    const pct = Number.isFinite(s.progress) ? s.progress : null;
    const bytes = showBytes && s.bytesDone && s.bytesTotal
      ? ` · ${this._mb(s.bytesDone)} / ${this._mb(s.bytesTotal)}` : "";
    return `<div class="settings-row"><div style="flex:1">
      <div>${label}${bytes}</div>
      <div style="height:4px;background:var(--os-border-color);border-radius:2px;margin-top:6px">
        <div style="height:100%;width:${pct ?? 15}%;background:var(--os-accent);border-radius:2px;transition:width var(--os-motion-duration-slow)"></div>
      </div></div></div>`;
  }

  _toggle(key, label, desc, on, locked = false) {
    return `<div class="settings-row"><div style="flex:1">
      <div>${label}</div>${desc ? `<div style="font-size:var(--os-text-xs);color:var(--os-text-secondary)">${desc}</div>` : ""}</div>
      <label class="switch"><input type="checkbox" data-pref="${key}" ${on ? "checked" : ""} ${locked ? "disabled" : ""}><span class="slider"></span></label></div>`;
  }

  _wire() {
    this.container.querySelectorAll("[data-act]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const act = btn.dataset.act;
        btn.disabled = true;
        try {
          // The check always ends: the button comes back even when the call fails (it stuck on
          // "Checking…" before, 2026-12-16); the problem is read back from the status.
          if (act === "check") { this._checking = true; try { await this.shell.rpc("UpdateRpc.checkNow"); } finally { this._checking = false; } }
          else if (Object.hasOwn(CHANGES, act)) await this.shell.rpc(CHANGES[act], {}, { elevationToken: await this.shell.ensureElevated() });
          else if (act === "apply") await this._restart();
          else if (act === "unlock-settings") { await unlockSettings(this.shell); return; }
        } catch (e) {
          this.log.warn?.(`update action ${act}`, e);
          const failed = { download: "The download didn't start. Try again.", apply: "The restart didn't start. Try again.", cancel: "The update was not cancelled. Try again.", "unlock-settings": "Settings stayed locked." }[act];
          if (failed) this.shell.showStatus?.(this.t(failed), "error");
        }
        await this._refresh();
      });
    });
    this.container.querySelectorAll("[data-pref]").forEach(cb => {
      cb.addEventListener("change", async () => {
        const map = { preview: "devImagePreview", check: "checkAutomatically", notify: "notifyAvailable",
          download: "downloadAutomatically", metered: "downloadOverMetered" };
        if (!this.shell.elevationToken) { await this._refresh(); return; }
        try { await this.shell.rpc("UpdateRpc.setPreferences", { [map[cb.dataset.pref]]: cb.checked }, { elevationToken: this.shell.elevationToken }); }
        catch (e) { this.log.warn?.("setPreferences", e); this.shell.showStatus?.(this.t("Could not save that change."), "error"); }
        await this._refresh();
      });
    });
  }

  _mb(b) { return updateSize(b); }
  _date(ms) { try { return new Date(Number(ms)).toLocaleDateString(); } catch { return ""; } }
  _historyLabel(h) {
    if (h.event === "installed") return this.t("Installed");
    if (h.event === "reverted") return this.t("Reverted");
    if (h.event === "failed") return this.t("Failed");
    if (h.event === "staged") return this.t("Downloaded");
    if (h.event === "cancelled") return this.t("Cancelled");
    return this.t("Unknown");
  }

  async save(shell) {
    return true;
  }
}
