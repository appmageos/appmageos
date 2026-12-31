import { escapeHtml } from "@appmage/app-sdk";
import { PersonError } from "./OperationError.js";

// A page that could not read its settings must not save them: what it holds is an empty or default
// copy, and saving that replaces what is stored (the firewall's rules were lost that way). Every
// page reads and saves through the Settings shell, so this is the one place that knows which reads
// failed. While the last read of a source failed:
//   - a save of it is refused before anything is sent, in words a person understands;
//   - the page that needed it shows unreadPageHtml() with Try again instead of made-up values.
// A new pair of "read all of it" / "replace all of it" methods is added to REPLACED_BY.
// Settings groups (OSConfigurationRpc.getSettings/saveSettings) are covered by name.

export const UNREAD_CODE = "SETTINGS_UNREAD";
const UNREAD_WORDS = "These settings couldn't be read, so they can't be changed right now. What is stored was left as it is.";
const NOT_OPENED_WORDS = "This page couldn't be opened. Try again, or restart the computer if it keeps happening.";

const REPLACED_BY = {
  "FirewallRpc.configure": "FirewallRpc.getPolicy",
  "SecurityRpc.setIngressConfig": "SecurityRpc.getIngressConfig",
  "OSConfigurationRpc.saveGreeterSettings": "OSConfigurationRpc.getGreeterSettings",
  "WallpaperRpc.saveBackgroundSettings": "WallpaperRpc.getWallpapers",
  "AiAgentRpc.saveAgentSettings": "AiAgentRpc.getAgentSettings",
  "SystemRpc.saveEnvironmentOverrides": "SystemRpc.getEnvironmentOverrides",
};
const READS = new Set(Object.values(REPLACED_BY));

export class SettingsReadGuard {
  constructor({ t = (key) => key } = {}) {
    this.t = t;
    this.unread = new Set();
  }

  static readSource(method, group) {
    if (method === "OSConfigurationRpc.getSettings") return group ? `group:${group}` : null;
    return READS.has(method) ? method : null;
  }

  static savedSource(method, group) {
    if (method === "OSConfigurationRpc.saveSettings") return group ? `group:${group}` : null;
    return REPLACED_BY[method] || null;
  }

  /** Runs one RPC of a page. CALL sends it; it is not called for a save whose source was not read. */
  async run(method, group, call) {
    const saved = SettingsReadGuard.savedSource(method, group);
    if (saved && this.unread.has(saved)) throw this.error();
    const source = SettingsReadGuard.readSource(method, group);
    if (!source) return call();
    try {
      const value = await call();
      // No answer is not "nothing is set": these methods always answer with an object.
      if (READS.has(method) && (!value || typeof value !== "object")) throw this.error();
      this.unread.delete(source);
      return value;
    } catch (error) {
      this.unread.add(source);
      throw error;
    }
  }

  error() { return new PersonError(this.t(UNREAD_WORDS), { code: UNREAD_CODE }); }

  /** Forget earlier failures: the page is read again from the start. */
  reset() { this.unread.clear(); }

  get failed() { return this.unread.size > 0; }
}

/** Shown in place of a page whose settings were not read (unread) or that did not open at all. */
export function unreadPageHtml(panel, { unread = true, t = (key) => key } = {}) {
  return `<div class="settings-group glass settings-unavailable-panel" role="alert" data-testid="settings-unread-panel">
    <div class="settings-unavailable-icon"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i></div>
    <h3 style="margin: 0; font-size: var(--os-text-lg); font-weight: 700;">${escapeHtml(t(panel?.label || ""))}</h3>
    <p>${escapeHtml(t(unread ? UNREAD_WORDS : NOT_OPENED_WORDS))}</p>
    <button type="button" class="settings-btn settings-btn-primary" data-settings-retry>${escapeHtml(t("Try again"))}</button>
  </div>`;
}

export default SettingsReadGuard;
