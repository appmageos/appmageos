// How to leave a mailing list, as the mail itself says it (List-Unsubscribe, RFC 2369; List-Unsubscribe-Post, RFC 8058). Whoever
// wrote the mail chose these addresses: nothing here is asked by itself, only the address the person has seen, and only one that is public.
import { vettedFetch } from "../helpers/vetted-fetch.js";

const MAX_ADDRESS = 2000, ANSWER_MS = 20_000;
const decode = (text) => { try { return decodeURIComponent(text); } catch { return ""; } };

function webAddress(text) {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function mailAddress(text) {
  const [, to, query = ""] = /^mailto:([^?]*)(?:\?(.*))?$/isu.exec(text) || [], address = decode(to || "");
  if (!/^[^\s@<>,;:"]+@[^\s@<>,;:"]+$/u.test(address)) return null; // one person, no list of them
  // Only the subject and the text; a Cc or Bcc would send the mail to people nobody was shown.
  const given = (name) => decode((query.split("&").find((p) => p.toLowerCase().startsWith(`${name}=`)) || "").slice(name.length + 1));
  return { address, subject: given("subject").replace(/\s+/gu, " ").trim().slice(0, 300) || "unsubscribe", body: given("body").replace(/\r\n?/gu, "\n").slice(0, 2000) };
}

/** What a mail's headers offer: { web, oneClick, mail: { address, subject, body } }, or null when there is nothing Mail would use. */
export function readUnsubscribe(get) {
  // A long header is folded over lines; an address has no spaces of its own.
  const offered = [...String(get("List-Unsubscribe") || "").replace(/\s+/gu, "").matchAll(/<([^<>]+)>/gu)].map((m) => m[1]).filter((a) => a.length <= MAX_ADDRESS);
  const web = offered.map(webAddress).find(Boolean) || null, mail = offered.map(mailAddress).find(Boolean) || null;
  if (!web && !mail) return null;
  return { web, oneClick: Boolean(web) && /^\s*List-Unsubscribe\s*=\s*One-Click\s*$/iu.test(get("List-Unsubscribe-Post") || ""), mail };
}

/** The way Mail takes: "web" asks the list itself, "mail" sends it a mail, "page" is a page the person has to finish. With the address that is shown. */
export function unsubscribeWay(offer) {
  if (offer?.web && offer.oneClick) return { way: "web", address: offer.web };
  if (offer?.mail) return { way: "mail", address: offer.mail.address };
  return offer?.web ? { way: "page", address: offer.web } : null;
}

/** RFC 8058: one POST to that address, without cookies; no redirect is followed, since nobody was shown where it leads. */
export async function askTheList(address, { fetchIt = vettedFetch } = {}) {
  const body = "List-Unsubscribe=One-Click";
  const response = await fetchIt(address, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length) }, signal: AbortSignal.timeout(ANSWER_MS) },
    { httpsOnly: true, maxRedirects: 0 });
  await response.body?.cancel?.().catch(() => {});
  if (!response.ok) throw Object.assign(new Error(`The list answered ${response.status}`), { status: response.status });
}
