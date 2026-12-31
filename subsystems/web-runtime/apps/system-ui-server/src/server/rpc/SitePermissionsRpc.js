// Site permissions in app windows (2026-12-08): what the web pages in web app and installed app
// windows may use (camera, microphone, location, notifications, ...). The desktop asks on the
// shell's behalf (shell/src/site_permissions.rs); Settings > Apps > App Permissions lists and
// takes back what was remembered. System only, and never the Assistant's: allowing is the
// person's decision, made in the OS dialog.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { SITE_PERMISSION_KINDS, createSitePermissionPrompter, decideSitePermission, sitePermissionStore, siteOrigin, timezoneLocation } from "../permissions/SitePermissions.js";
import * as ask from "../helpers/settings-questions.js";

const appId = z.string().min(1).max(160);
const origin = z.string().min(1).max(2048);
const kind = z.enum(Object.keys(SITE_PERMISSION_KINDS));

export default class SitePermissionsRpc extends BaseRpc {
  @rpcMethod({ permission: "system-only", risk: "local-write", agent: false,
    description: "A web page in an app window asks for a permission: the remembered answer, else the person's (Don't allow / Allow once / Always allow).",
    schema: z.object({ appId, appName: z.string().max(200).optional(), origin, kind }) })
  async request({ appId: id, appName, origin: site, kind: what }) {
    this._prompt ||= createSitePermissionPrompter(this.appServer);
    // One question at a time: a page asking for location, microphone and notifications at once
    // gets three dialogs in turn, not three on top of each other (and an earlier "Always allow"
    // answers the ones after it).
    const turn = (SitePermissionsRpc.queue || Promise.resolve()).catch(() => {}).then(() => decideSitePermission({ prompt: this._prompt, appId: id, appName, origin: site, kind: what }));
    SitePermissionsRpc.queue = turn;
    const result = await turn;
    this.log.info("Site permission answered", { appId: id, origin: siteOrigin(site), kind: what, decision: result.decision, remembered: result.remembered });
    return { ok: true, ...result };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "The site permissions remembered for web pages in app windows: app, site, what, allowed.",
    intents: ["which web sites may use my camera or location"],
    schema: z.object({}).optional() })
  async list() {
    return { ok: true, entries: await sitePermissionStore.list() };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "local-write", asksPerson: { says: ask.forgetSite }, check: "SitePermissionsRpc.list",
    description: "Take back a remembered site permission (or all of one app's site); the site asks again next time.",
    schema: z.object({ appId, origin, kind: kind.optional() }) })
  async forget({ appId: id, origin: site, kind: what }) {
    const normalized = siteOrigin(site);
    if (!normalized) return { ok: false, error: "Not a website" };
    return { ok: true, removed: await sitePermissionStore.forget({ appId: id, origin: normalized, kind: what || null }) };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read",
    description: "The location given to web pages a person allowed to know it, when the system has no location service: the time zone's city (approximate).",
    schema: z.object({}).optional() })
  async location() {
    const place = await timezoneLocation();
    return place ? { ok: true, ...place } : { ok: false, error: "Location is not available" };
  }
}
