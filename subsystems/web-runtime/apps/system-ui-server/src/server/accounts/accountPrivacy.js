import net from "node:net";
import { isInternalAddress } from "../helpers/vetted-fetch.js";

// An account's password leaves the computer only over TLS with a verified certificate. When that
// can't be had the connection is refused with one of these; there is no way to go on without it.

/** By code: the sentence a person sees (translation key). The code is also the connection test's status. */
export const ACCOUNT_PRIVACY_WORDS = Object.freeze({
  "certificate-not-trusted": "The server's certificate can't be verified, so your password was not sent.",
  "not-encrypted": "The server doesn't offer an encrypted connection, so your password was not sent.",
});

export const privacyError = (code, cause) => Object.assign(new Error(ACCOUNT_PRIVACY_WORDS[code]), { code, cause });
export const isPrivacyError = error => Object.hasOwn(ACCOUNT_PRIVACY_WORDS, error?.code ?? "");

/** On this computer or its own network, where a home server often has no certificate. */
function isLocalHost(hostname) {
  const host = hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
  return net.isIP(host) ? isInternalAddress(host) : !host.includes(".") || /\.(?:local|localhost|home\.arpa|internal|lan)$/u.test(host);
}

/** The address of a server that gets the account's password: https, or http only on the local network. */
export function accountServerUrl(address) {
  const url = new URL(address);
  if (url.protocol === "https:" || (url.protocol === "http:" && isLocalHost(url.hostname))) return url;
  throw privacyError("not-encrypted");
}
