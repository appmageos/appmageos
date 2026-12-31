// The site a saved login belongs to. One reading of an address, for the keyring service that links a
// login to its site and for the Wallet window that says so before it is saved.

/** The address as a URL; "shop.example" means https. Null when it isn't a web address. */
export function webAddress(text) {
  const raw = String(text || "").trim();
  if (!raw || /\s/u.test(raw)) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(raw)?.[1]?.toLowerCase();
  if (scheme && scheme !== "https" && scheme !== "http") return null;
  try {
    const url = new URL(scheme ? raw : `https://${raw}`);
    if (!scheme && url.username) return null; // an e-mail address
    return url.hostname.includes(".") || ["localhost", "[::1]"].includes(url.hostname) ? url : null;
  } catch { return null; }
}

/** The origin the Browser offers a login for: https, or http on this computer only. "" otherwise. */
export function loginOrigin(text) {
  const url = webAddress(text);
  if (!url) return "";
  return url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? url.origin : "";
}
