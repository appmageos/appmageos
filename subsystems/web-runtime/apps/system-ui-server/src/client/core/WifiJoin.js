// Joining a Wi-Fi network, the same way on every surface (Quick Settings, Settings › Wi-Fi, the
// installer's network step, the login screen). First-Run Experience spec §2 "Wi-Fi link".
//
// One table: what a failed join means (the error code NetworkService gives it from iwd's answer,
// helpers/wifi-problems.js) and the words a person reads. The words are the translation keys;
// {ssid} is filled by t(). NetworkService imports the same table, so the server's message and the
// screen never say different things.
//
// One flow: joinWifi() asks for the password in the trusted password dialog and keeps that dialog
// open while it connects (transactional validation, the same one the administrator password
// uses): a wrong password clears the field, focuses it and says "Wrong password for <name>." in
// the dialog, instead of failing quietly or spinning.
//
// One view of the link: wifiLinkState() turns SystemRpc.getWifiStatus (iwd's Station state plus
// the attempt NetworkService is making) into connecting / connected / failed / off, for the panel
// icon, the Quick Settings tile and the network rows. It is redrawn on NetworkService's
// "system-controls-changed" (type "wifi-link") events, never on a timer.

/** How long one join may take before NetworkService stops it and says so (iwd has no deadline). */
export const WIFI_CONNECT_DEADLINE_MS = 30_000;

/** A failed join shows on the tile and the rows for this long, unless something newer happens. */
export const WIFI_FAILURE_SHOWN_MS = 120_000;

/** Where "Open Wi-Fi settings" goes: Settings on its Wi-Fi page, also when Settings is open already
 *  (DesktopAppRegistryService delivers `tab` as app:open-tab). The availability resolver's action
 *  and the Assistant's readiness action both use this. */
export const WIFI_SETTINGS_LAUNCH = Object.freeze({ id: "org.appmage.Settings", tab: "wifi" });

/**
 * Error code → what it means. `askPassword`: ask for the password again (the dialog stays open).
 * Codes are set by NetworkService (helpers/wifi-problems.js); anything else is WIFI_FAILED.
 */
export const WIFI_PROBLEMS = Object.freeze({
  WIFI_WRONG_PASSWORD: Object.freeze({ problem: "wrong-password", askPassword: true, words: "Wrong password for {ssid}." }),
  WIFI_PASSWORD_FORMAT: Object.freeze({ problem: "password-format", askPassword: true, words: "A Wi-Fi password has 8 to 63 characters, without accented letters. Check the password for {ssid}." }),
  WIFI_PASSWORD_NEEDED: Object.freeze({ problem: "password-needed", askPassword: true, words: "{ssid} needs its password again." }),
  WIFI_TIMEOUT: Object.freeze({ problem: "timeout", askPassword: false, words: "Connecting to {ssid} took longer than 30 seconds, so it was stopped. Move closer to the router and try again." }),
  WIFI_NOT_FOUND: Object.freeze({ problem: "not-found", askPassword: false, words: "{ssid} is out of range. Move closer, or check the network name." }),
  WIFI_BUSY: Object.freeze({ problem: "busy", askPassword: false, words: "Wi-Fi is still busy with another connection. Try again in a moment." }),
  WIFI_NOT_SUPPORTED: Object.freeze({ problem: "not-supported", askPassword: false, words: "{ssid} uses a kind of sign-in this computer can't use yet." }),
  WIFI_CANCELED: Object.freeze({ problem: "canceled", askPassword: false, words: "Connecting to {ssid} was stopped." }),
  WIFI_NO_ADAPTER: Object.freeze({ problem: "no-adapter", askPassword: false, words: "No Wi-Fi adapter was found." }),
  WIFI_FAILED: Object.freeze({ problem: "failed", askPassword: false, words: "Couldn't connect to {ssid}. Try again, or choose another network." }),
});

const BY_PROBLEM = Object.freeze(Object.fromEntries(Object.entries(WIFI_PROBLEMS).map(([code, entry]) => [entry.problem, { code, ...entry }])));

/** The table entry for an error (its code) or a problem name; unknown means WIFI_FAILED. */
export function wifiProblem(errorOrProblem) {
  if (typeof errorOrProblem === "string") return BY_PROBLEM[errorOrProblem] || { code: "WIFI_FAILED", ...WIFI_PROBLEMS.WIFI_FAILED };
  const code = errorOrProblem?.code;
  return WIFI_PROBLEMS[code] ? { code, ...WIFI_PROBLEMS[code] } : { code: "WIFI_FAILED", ...WIFI_PROBLEMS.WIFI_FAILED };
}

const plain = (key, values = {}) => String(key).replace(/\{\{?(\w+)\}?\}/gu, (_m, name) => (values[name] ?? ""));

/** The sentence for a failed join, translated, with the network's name. */
export function wifiProblemWords(errorOrProblem, ssid, t = plain) {
  return t(wifiProblem(errorOrProblem).words, { ssid: ssid || "" });
}

/**
 * The link as surfaces show it, from SystemRpc.getWifiStatus:
 *   { phase: "unavailable"|"off"|"connecting"|"connected"|"failed"|"disconnected", ssid, problem }
 * "connecting" covers iwd's own connecting and roaming states and a join NetworkService started
 * that iwd has not begun yet (asking for the password). A failure is shown for WIFI_FAILURE_SHOWN_MS.
 */
export function wifiLinkState(status, { now = Date.now() } = {}) {
  if (!status?.available) return { phase: "unavailable", ssid: null, problem: null };
  if (!status.enabled) return { phase: "off", ssid: null, problem: null };
  if (status.connecting) return { phase: "connecting", ssid: status.connectingSsid || null, problem: null };
  if (status.connected) return { phase: "connected", ssid: status.ssid || null, problem: null };
  const failure = status.failure;
  if (failure?.problem && Number.isFinite(Number(failure.at)) && now - Number(failure.at) < WIFI_FAILURE_SHOWN_MS) {
    return { phase: "failed", ssid: failure.ssid || null, problem: failure.problem };
  }
  return { phase: "disconnected", ssid: null, problem: null };
}

/**
 * The Wi-Fi state and (with scan) the visible networks. `unread` says that they could not be read,
 * which is not the same as "no adapter" or "no networks": the surface says WIFI_UNREAD_WORDS and
 * keeps what it had.
 */
export async function readWifi({ rpc, scan = true, previous = {} }) {
  const failed = Symbol("failed");
  const [status, networks] = await Promise.all([
    rpc("SystemRpc.getWifiStatus").catch(() => failed),
    scan ? rpc("SystemRpc.scanWifiNetworks").catch(() => failed) : Promise.resolve(previous.networks),
  ]);
  const statusRead = status !== failed && Boolean(status) && !status.unread && !status.error;
  // Without an adapter, or with Wi-Fi off, there is nothing to list: a scan that fails then is no fault.
  const scanMatters = !statusRead || Boolean(status.available && status.enabled);
  return {
    status: statusRead ? status : (previous.status ?? null),
    networks: Array.isArray(networks) ? networks : (previous.networks || []),
    unread: !statusRead || (scanMatters && networks === failed),
  };
}

export const WIFI_UNREAD_WORDS = "The Wi-Fi networks could not be read. Try again.";

/** One short line for a link state: "Connecting to Home…", "Wrong password for Home.", or null. */
export function wifiLinkWords(link, t = plain) {
  if (link?.phase === "connecting") return link.ssid ? t("Connecting to {ssid}…", { ssid: link.ssid }) : t("Connecting…");
  if (link?.phase === "failed") return wifiProblemWords(link.problem, link.ssid, t);
  return null;
}

/** The success value the password dialog's validator hands back (the bridge's contract names it
 *  elevationToken; for Wi-Fi it only says "joined", nothing secret). */
const JOINED = "wifi-joined";

/**
 * Joins a network: asks for the password when it is needed or was wrong, and keeps the dialog open
 * until the join works or the person cancels.
 *
 * @param {object} o
 * @param {(method: string, params?: object) => Promise<any>} o.rpc
 * @param {(message: string, options: object) => Promise<string|null>} o.prompt the surface's
 *   promptDialog (options carry title, placeholder, password, sensitive and validate)
 * @param {(key: string, values?: object) => string} [o.t]
 * @param {{ ssid: string, secured?: boolean, known?: boolean }} o.network
 * @param {boolean} [o.hidden] a network that does not broadcast its name (SystemRpc.connectHiddenWifi)
 * @param {object} [o.dialog] extra dialog options (originLabel)
 * @returns {Promise<{ result: "joined"|"cancelled"|"failed", code?: string, words?: string }>}
 *   `words` is the translated sentence of the last failure (also shown in the dialog).
 */
export async function joinWifi({ rpc, prompt: askPassword, t = plain, network, hidden = false, dialog = {} }) {
  const ssid = String(network?.ssid || "");
  if (!ssid) return { result: "cancelled" };
  const call = (password) => hidden
    ? rpc("SystemRpc.connectHiddenWifi", { ssid, password: String(password ?? "") })
    : rpc("SystemRpc.connectWifi", { ssid, ...(password ? { password: String(password) } : {}) });
  let last = null;
  const failed = (error) => {
    const entry = wifiProblem(error);
    last = { code: entry.code, words: wifiProblemWords(entry.code ? { code: entry.code } : error, ssid, t), askPassword: entry.askPassword };
    return last;
  };

  const ask = async (message) => {
    let joined = false;
    const options = {
      // The title is what is being done; the button joins (dialogs say what they do).
      title: t("Join {ssid}", { ssid }), placeholder: t("Password"), password: true, sensitive: true,
      labels: { primary: t("Join"), secondary: t("Cancel") }, ...dialog,
      // The trusted dialog stays open while this runs and shows the reason when it fails.
      validate: async (password) => {
        try {
          await call(password);
          joined = true;
          return { granted: true, elevationToken: JOINED };
        } catch (error) {
          return { granted: false, reason: failed(error).words };
        }
      },
    };
    // A dialog without validation (a test double, an older bridge) answers with the typed value.
    for (let tries = 0; tries < 5; tries++) {
      const answer = await askPassword(message, options);
      if (joined || answer === JOINED) return { result: "joined" };
      if (answer === null || answer === undefined || answer === false) {
        return last ? { result: "failed", code: last.code, words: last.words } : { result: "cancelled" };
      }
      if (!hidden && answer === "") return { result: "cancelled" };
      const outcome = await options.validate(answer);
      if (outcome.granted) return { result: "joined" };
      if (!last?.askPassword) return { result: "failed", code: last.code, words: last.words };
      message = last.words;
    }
    return { result: "failed", code: last?.code, words: last?.words };
  };

  const needsPassword = hidden || (network.secured && !network.known);
  if (needsPassword) {
    return ask(hidden ? t("Enter the password for {ssid}. Leave it empty for an open network.", { ssid }) : t("Enter the password for {ssid}.", { ssid }));
  }
  try {
    await call(null);
    return { result: "joined" };
  } catch (error) {
    const outcome = failed(error);
    // A saved password that no longer works (the router's was changed): ask for it.
    if (outcome.askPassword && network.secured) return ask(outcome.words);
    return { result: "failed", code: outcome.code, words: outcome.words };
  }
}
