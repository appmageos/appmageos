// The Browser's error pages and the one connectivity signal (First-Run Experience
// spec §2, Captive portals). The native engine draws the page when a load or a certificate check
// fails, but it has neither the signal nor translations. This sends it both: whether the network
// is blocked by a sign-in page (and that page's address), whether the clock looks wrong, and the
// page's texts in the person's language. Sent on every connectivity change and language change.
//
// The same push carries the signal's state (the engine shows "You're offline" and
// reloads load-failed pages once when it changes to available; it never probes on its own), the
// page language and direction, and the words for every load-failure cause and the certificate
// warning (shell/src/network_notice.rs keeps English fallbacks and the cause mapping).

export const NETWORK_NOTICE_ACTION = "set_network_notice";

const STATES = new Set(["available", "degraded", "blocked", "unavailable", "unknown"]);

/** The native payload for a connectivity state; `t` translates; `locale` is `{ lang, dir }`. */
export function networkNoticePayload(connectivity, t, locale = {}) {
  const blocked = connectivity?.state === "blocked";
  return {
    state: STATES.has(connectivity?.state) ? connectivity.state : "unknown",
    lang: typeof locale.lang === "string" && locale.lang ? locale.lang : "en",
    dir: locale.dir === "rtl" ? "rtl" : "ltr",
    blocked,
    captivePortalUrl: blocked && typeof connectivity?.captivePortalUrl === "string" ? connectivity.captivePortalUrl : null,
    clockSuspect: connectivity?.clockSuspect === true,
    text: {
      signInTitle: t("This network needs you to sign in"),
      signInBody: t("This page can't open until you sign in to the network you are connected to, as in a hotel, an airport or a café."),
      signInAction: t("Open sign-in page"),
      clockTitle: t("Your computer's clock is wrong"),
      clockBody: t("The date or time on this computer is wrong, so this site's security certificate can't be checked. Set the correct date and time in Settings, then try again."),
      back: t("Back to safety"),
      retry: t("Try again"),
      wifiSettings: t("Open Wi-Fi settings"),
      errors: {
        offline: { title: t("You're offline"), body: t("This computer isn't connected to the internet. Check that Wi-Fi is on or a cable is plugged in. This page opens by itself when you're back online.") },
        notFound: { title: t("Can't find this site"), body: t("The address may be mistyped, or the site may no longer exist. Check the address, then try again.") },
        refused: { title: t("This site isn't accepting connections"), body: t("The site may be down or restarting. Try again in a moment.") },
        reset: { title: t("The connection was interrupted"), body: t("The connection to the site closed before the page arrived. Try again.") },
        timedOut: { title: t("This site is taking too long to answer"), body: t("The site may be busy, or your connection may be slow. Try again in a moment.") },
        unreachable: { title: t("Can't reach this site"), body: t("There is no route from this network to the site. Check your network connection, then try again.") },
        secure: { title: t("Can't make a secure connection"), body: t("A secure connection to this site couldn't be set up. The site may be set up wrongly, or something on this network may be interfering.") },
        reserved: { title: t("This page doesn't open in a tab"), body: t("This address belongs to the system itself. Open the app from Start instead.") },
        other: { title: t("Can't open this page"), body: t("Something went wrong while loading this page. Try again in a moment.") },
      },
      certificate: {
        title: t("Your connection is not private"),
        body: t("This site's security certificate couldn't be verified. Someone could be pretending to be this site, or the site may be set up wrongly."),
        advanced: t("Advanced"),
        advancedBody: t("Going on trusts this certificate for this site until the Browser closes."),
        proceed: t("Proceed anyway (unsafe)"),
      },
      pageStopped: {
        title: t("This page stopped working"),
        crashed: t("Something went wrong in this page, so it was closed. Your other tabs are fine. Reload it to go on."),
        memory: t("This page used too much memory, so it was closed. Your other tabs are fine. Reload it to go on."),
        reload: t("Reload"),
      },
    },
  };
}

/**
 * The address bar's icon while a tab shows one of our error pages for `cause` (the native
 * `tab:load-error` cause), or null to keep the security icon. As Epiphany does, an error page is a
 * local page: a network problem shows a neutral icon, never the certificate warning, which stays
 * for real TLS problems ("certificate", "secure").
 * @returns {{ icon: string, title: string } | null} title is a translation key
 */
export function errorPageBadge(cause) {
  if (!cause || cause === "certificate" || cause === "secure") return null;
  if (cause === "offline") return { icon: "wifi-off", title: "You're offline" };
  if (cause === "network-sign-in") return { icon: "wifi-off", title: "This network needs you to sign in" };
  if (pageEnded(cause)) return { icon: "globe", title: "This page stopped working" };
  if (cause === "reserved") return { icon: "globe", title: "This page doesn't open in a tab" };
  return { icon: "globe", title: "Can't open this page" };
}

/** The page had opened and its process ended later (a crash, or too much memory): the visit was real. */
export function pageEnded(cause) {
  return cause === "page-crashed" || cause === "page-memory";
}

export class BrowserNetworkNotice {
  get log() { return this._log || (this._log = typeof window !== "undefined" && window.Logger ? new window.Logger(this.constructor.name) : null); }

  /**
   * @param {object} o
   * @param {{ send(action: string, payload: object): any }} o.bus the native browser bus
   * @param {(listener: Function) => Function} o.subscribe the component's onConnectivity
   * @param {(key: string) => string} o.t
   * @param {() => { lang?: string, dir?: string }} [o.locale] the page language and direction
   * @param {(method: string, params?: object) => Promise<any>} [o.rpc] for the page's network action
   */
  constructor({ bus, subscribe, t, locale, rpc }) {
    this.bus = bus;
    this.rpc = rpc;
    this.subscribe = subscribe;
    this.t = t;
    this.locale = locale;
    this.connectivity = null;
    this.unsubscribe = null;
  }

  start() {
    if (this.unsubscribe) return this;
    this.unsubscribe = this.subscribe?.(connectivity => { this.connectivity = connectivity; this.push(); }) || (() => {});
    return this;
  }

  /** Sends the current state (also after a language change, for the texts). */
  push() {
    try {
      this.bus?.send?.(NETWORK_NOTICE_ACTION, networkNoticePayload(this.connectivity, this.t, this.locale?.() || {}));
    } catch (error) {
      this.log?.warn?.("Network notice not sent", { message: error?.message });
    }
  }

  /**
   * The offline page's "Open Wi-Fi settings": the availability resolver's next step for
   * network.internet (the one shared action; the panel, Settings and App Center run the same).
   * Returns true when an action ran.
   */
  async runNetworkAction() {
    const answer = await Promise.resolve(this.rpc?.("AvailabilityRpc.check", { id: "network.internet" })).catch(() => null);
    const action = answer?.available === false ? answer.action : null;
    if (!action?.rpc) {
      // Back online meanwhile: the error page reloads by itself on the signal (no action left).
      this.log?.info?.("No network action to run", { available: answer?.available ?? null });
      return false;
    }
    try {
      await this.rpc(action.rpc, action.params || {});
      return true;
    } catch (error) {
      this.log?.warn?.("Network action failed", { rpc: action.rpc, message: error?.message });
      return false;
    }
  }

  stop() {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}
