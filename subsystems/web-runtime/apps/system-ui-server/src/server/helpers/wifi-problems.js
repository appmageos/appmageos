// What a failed Wi-Fi join means, from iwd's D-Bus answer (First-Run Experience spec §2 "Wi-Fi
// link"). The one mapping from iwd's errors to our codes; the words are the shared client table
// (client/core/WifiJoin.js WIFI_PROBLEMS), so Quick Settings, Settings, the installer and the
// login screen all say the same thing.
//
// What iwd says (iwd 3.x, src/station.c station_connect_cb, src/network.c):
// - A wrong WPA-Personal passphrase fails the 4-way handshake (or the access point drops us during
//   it, or it times out). iwd tries the network's other access points, then answers Connect() with
//   net.connman.iwd.Failed, the same name as "the access point refused us". It then marks the
//   network to ask the agent for the passphrase on the next Connect() (network_connect_failed).
//   So: Failed for a secured network we just gave a passphrase to (typed, or the agent answered)
//   means a wrong password, unless the network is no longer in range.
// - A passphrase that is not 8 to 63 characters (or 64 hex digits): InvalidFormat.
// - The agent was asked and had nothing to give (we cancel): Aborted. For a person's join that
//   means "ask them for it"; otherwise Aborted is another connect or a disconnect taking over.
// - InProgress (dbus_error_busy), NotSupported, NotConfigured (802.1X without a provisioning file),
//   NotFound (ConnectHiddenNetwork: nothing by that name), NoAgent.
import { WIFI_PROBLEMS, WIFI_CONNECT_DEADLINE_MS } from "../../client/core/WifiJoin.js";

export { WIFI_CONNECT_DEADLINE_MS };

const IWD_ERROR = "net.connman.iwd.";

/** The iwd error name of a dbus-next error (DBusError.type), or "". */
export function iwdErrorName(error) {
  const type = String(error?.type || error?.name || "");
  return type.startsWith(IWD_ERROR) ? type.slice(IWD_ERROR.length) : "";
}

/**
 * Our code for a failed join.
 * @param {Error} error what Connect()/ConnectHiddenNetwork() threw
 * @param {object} attempt { secured, passphraseGiven (typed now, or the agent answered),
 *   agentCanceled (the agent was asked and had nothing), stillVisible (false when the network is
 *   gone from the scan list after the failure), timedOut }
 */
export function classifyWifiFailure(error, attempt = {}) {
  if (attempt.timedOut) return "WIFI_TIMEOUT";
  if (error?.code && WIFI_PROBLEMS[error.code]) return error.code;
  switch (iwdErrorName(error)) {
    case "InvalidFormat": return "WIFI_PASSWORD_FORMAT";
    case "Aborted": return attempt.agentCanceled ? "WIFI_PASSWORD_NEEDED" : "WIFI_CANCELED";
    case "InProgress": return "WIFI_BUSY";
    case "NotSupported":
    case "NotConfigured": return "WIFI_NOT_SUPPORTED";
    case "NotFound": return "WIFI_NOT_FOUND";
    case "NoAgent": return "WIFI_FAILED";
    case "Failed":
      if (attempt.stillVisible === false) return "WIFI_NOT_FOUND";
      if (attempt.secured && attempt.passphraseGiven) return "WIFI_WRONG_PASSWORD";
      return "WIFI_FAILED";
    default: return "WIFI_FAILED";
  }
}

/** The error a join throws: the code, the English sentence with the name (for logs and the
 *  Assistant; screens use the code and translate), the name and the problem. The raw iwd text is
 *  kept on `cause` only. */
export function wifiJoinError(code, ssid, cause = null) {
  const entry = WIFI_PROBLEMS[code] || WIFI_PROBLEMS.WIFI_FAILED;
  const error = new Error(entry.words.replaceAll("{ssid}", String(ssid ?? "")));
  error.code = WIFI_PROBLEMS[code] ? code : "WIFI_FAILED";
  error.problem = entry.problem;
  error.ssid = ssid ?? null;
  if (cause) error.cause = cause;
  return error;
}

/** A WPA-Personal passphrase iwd accepts (src/crypto.c crypto_passphrase_is_valid): 8 to 63
 *  printable ASCII characters (IEEE 802.11 Annex M.4.1). Anything else iwd answers InvalidFormat. */
export function validPassphrase(password) {
  const text = String(password ?? "");
  return text.length >= 8 && text.length <= 63 && /^[\x20-\x7e]+$/u.test(text);
}
