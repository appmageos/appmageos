// Site permissions in app windows (2026-12-08). A web page in a web app's or an installed app's
// window asks WebKit for the camera, microphone, location, notifications, ... The native shell
// (shell/src/site_permissions.rs) cannot reach the server itself, so the desktop page carries:
// - each request to SitePermissionsRpc.request (remembered answer, else the OS dialog) and the
//   answer back to the shell (site_permission_response);
// - the shell's location requests (no GeoClue on the image) to SitePermissionsRpc.location and
//   the place back (location_response);
// - the pages' notifications to the notification centre, under the app's name.
// Anything that fails is answered "deny": a page is never allowed without the person.

export const PERMISSION_EVENT = "appmage-site-permission";
export const LOCATION_EVENT = "appmage-location-request";
export const NOTIFICATION_EVENT = "appmage-web-notification";

export class SitePermissionBridge {
  /**
   * @param {{ rpc: (method: string, params?: object) => Promise<any>, target?: EventTarget, post?: (message: object) => void }} options
   */
  constructor({ rpc, target = typeof window !== "undefined" ? window : null, post = null } = {}) {
    this.rpc = rpc;
    this.target = target;
    this.post = post || ((message) => window.webkit?.messageHandlers?.desktop?.postMessage(JSON.stringify(message)));
    this.onPermission = (event) => { this.answer(event?.detail).catch(() => {}); };
    this.onLocation = (event) => { this.locate(event?.detail).catch(() => {}); };
    this.onNotification = (event) => { this.notify(event?.detail).catch(() => {}); };
  }

  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger("SitePermissionBridge") : { info() {}, warn() {}, debug() {} });
  }

  start() {
    this.target?.addEventListener?.(PERMISSION_EVENT, this.onPermission);
    this.target?.addEventListener?.(LOCATION_EVENT, this.onLocation);
    this.target?.addEventListener?.(NOTIFICATION_EVENT, this.onNotification);
    return this;
  }

  stop() {
    this.target?.removeEventListener?.(PERMISSION_EVENT, this.onPermission);
    this.target?.removeEventListener?.(LOCATION_EVENT, this.onLocation);
    this.target?.removeEventListener?.(NOTIFICATION_EVENT, this.onNotification);
  }

  /** One request: { requestId, appId, appName, origin, kind } -> the shell gets once | always | deny | not-asked (not allowed, may ask again). */
  async answer(detail = {}) {
    const requestId = String(detail?.requestId || "");
    if (!requestId) return null;
    let decision = "deny";
    try {
      const result = await this.rpc("SitePermissionsRpc.request", { appId: String(detail.appId || ""), appName: String(detail.appName || ""), origin: String(detail.origin || ""), kind: String(detail.kind || "") });
      if (["once", "always", "deny", "not-asked"].includes(result?.decision)) decision = result.decision;
    } catch (error) {
      this.log.warn("Site permission request failed; denied", { kind: detail.kind, error: error?.message });
    }
    const message = { action: "site_permission_response", requestId, decision };
    this.post(message);
    return message;
  }

  async locate(detail = {}) {
    let message = { action: "location_response", requestId: String(detail?.requestId || ""), error: "Location is not available" };
    try {
      const place = await this.rpc("SitePermissionsRpc.location", {});
      if (place?.ok && Number.isFinite(place.latitude) && Number.isFinite(place.longitude)) {
        message = { action: "location_response", requestId: message.requestId, latitude: place.latitude, longitude: place.longitude, accuracy: Number(place.accuracy) || 500000 };
      }
    } catch (error) {
      this.log.warn("Location not read", { error: error?.message });
    }
    this.post(message);
    return message;
  }

  /** A page's Notification, in the notification centre under the app's name and the site. */
  async notify(detail = {}) {
    let host = "";
    try { host = new URL(String(detail?.origin || "")).host; } catch { host = ""; }
    const appName = String(detail?.appName || host || "App");
    const notif = { title: String(detail?.title || appName), text: String(detail?.body || ""), appName, appId: String(detail?.appId || "") || undefined, category: "web-page" };
    await this.rpc("NotificationRpc.receiveNotification", { notif });
    return notif;
  }
}
