// "Sign in to this network" as a notification (First-Run Experience spec §2, Captive
// portals). Shown once when the one connectivity signal changes to "blocked" (a hotel or airport
// sign-in page), with the same action as the panel: open the Browser at the portal's page. While
// the network stays blocked it is not shown again; when the network is no longer blocked the
// notification is taken away, so a stale one never sits in the centre.

export const NETWORK_SIGN_IN_NOTICE_ID = "network-sign-in";

/** The notification record (texts translated by `t`). */
export function networkSignInNotice(t) {
  return {
    id: NETWORK_SIGN_IN_NOTICE_ID,
    title: t("Sign in to this network"),
    text: t("This network needs you to sign in before it can reach the internet."),
    appName: t("Network"), icon: "wifi", category: "system", urgency: "normal",
    actions: [{ id: "sign-in", label: t("Open sign-in page"), rpc: "PlatformRpc.openNetworkSignIn", params: {} }],
  };
}

export class NetworkSignInNotice {
  /**
   * @param {object} o
   * @param {{ onConnectivity(cb): Function, getConnectivity(): Promise<object> }} o.platform PlatformCapabilityService
   * @param {{ addNotification(n): Promise, dismissNotification(id): void, notifications?: object[] }} o.notifications
   * @param {() => Promise<(key: string) => string>} o.translate
   */
  constructor({ platform, notifications, translate, log = null }) {
    this.platform = platform;
    this.notifications = notifications;
    this.translate = translate;
    this.log = log;
    this.blocked = false;
    this.unsubscribe = null;
  }

  start() {
    if (this.unsubscribe || !this.platform?.onConnectivity) return this;
    this.unsubscribe = this.platform.onConnectivity((connectivity) => { this.accept(connectivity).catch(() => {}); });
    // A session that starts behind a sign-in page: the first answer is a change to "blocked" too.
    Promise.resolve(this.platform.getConnectivity?.()).then((connectivity) => connectivity && this.accept(connectivity)).catch(() => {});
    return this;
  }

  stop() {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  async accept(connectivity) {
    const blocked = connectivity?.state === "blocked";
    if (blocked === this.blocked) return false;
    this.blocked = blocked;
    if (!blocked) {
      const shown = (this.notifications.notifications || []).some((item) => String(item.id) === NETWORK_SIGN_IN_NOTICE_ID);
      if (shown) {
        try { this.notifications.dismissNotification(NETWORK_SIGN_IN_NOTICE_ID); } catch {}
      }
      return true;
    }
    const t = await this.translate();
    await this.notifications.addNotification(networkSignInNotice(t))
      .catch((error) => this.log?.warn?.("Network sign-in notice failed", { error: error?.message }));
    return true;
  }
}
