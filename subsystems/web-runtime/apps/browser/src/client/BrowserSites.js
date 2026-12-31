import { contractError } from "@appmage/app-sdk";
import { PERMISSION_KINDS } from "./components/panels/PermissionKinds.js";

/** What the Browser keeps about each website: its answered questions (B-PERM) and its data (B-CLEAR). */
export class BrowserSites {
  constructor(app) { this.app = app; }

  origin(site) {
    const text = String(site ?? "").trim();
    let url;
    try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `https://${text}`); } catch { /* said below */ }
    if (!/^https?:$/u.test(url?.protocol ?? "") || !url.hostname) throw contractError("INVALID_COMMAND_INPUT", "site must be a website, such as https://example.com.");
    return url.origin;
  }

  /** { origin, permissions: { camera: "allow" | "block" } } for each website that was answered. */
  list() {
    if (this.app.isIncognito) return [];
    return Object.entries(this.app._permissionStore()).map(([origin, entries]) => ({ origin,
      permissions: Object.fromEntries(Object.entries(entries).filter(([kind, allowed]) => PERMISSION_KINDS.includes(kind) && typeof allowed === "boolean").map(([kind, allowed]) => [kind, allowed ? "allow" : "block"])) }));
  }

  setPermission(site, kind, state) {
    const origin = this.origin(site);
    if (state === "ask") this.app._clearOriginPermission(origin, kind);
    else this.app._setOriginPermission(origin, kind, false);
    return { origin, permission: kind, state };
  }

  now(origin, kind) {
    const allowed = this.app._permissionStore()[origin]?.[kind];
    return allowed === true ? "allow" : allowed === false ? "block" : "ask";
  }

  /** "cleared", or "nothing-stored" when the website had kept nothing. */
  async clearData(site) {
    const origin = this.origin(site), answer = await this.app.bus.clearSiteData(origin);
    if (!answer?.ok) {
      this.app.log.warn("Clearing site data failed", { error: answer?.error });
      throw contractError("CLEAR_FAILED", "The data of this website could not be deleted.");
    }
    return { origin, status: answer.status === "nothing-stored" ? "nothing-stored" : "cleared" };
  }
}
