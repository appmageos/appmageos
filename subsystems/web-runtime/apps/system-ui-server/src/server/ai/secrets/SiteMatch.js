// SiteMatch -- which site a saved password belongs to, and whether a page is that site
//. A password is only ever filled on its own site: the registrable domain
// ("eTLD+1", google.com for accounts.google.com) must match, so a lookalike such as
// google.com.evil.net gets nothing. With the public suffix list unavailable the check falls
// back to the exact host, which is stricter, never looser.

let suffixList;
async function publicSuffixes() {
  if (suffixList === undefined) {
    try { suffixList = (await import("psl")).default || null; } catch { suffixList = null; }
  }
  return suffixList;
}

const LOCAL = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u;

/** { origin, host, site } for a URL or bare host; null for anything that is not a web page. */
export async function siteOf(input) {
  const text = String(input || "").trim();
  if (!text) return null;
  let url;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `https://${text}`); } catch { return null; }
  if (!/^https?:$/u.test(url.protocol) || !url.hostname) return null;
  // "corpus.test@example.org" is an email, not a site (it parses as user@host): refused, so a
  // password is never bound to the email's domain instead of the page it is for.
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  // Plain http only for this machine (test pages); a real site's password needs https.
  if (url.protocol === "http:" && !LOCAL.test(host)) return null;
  const psl = LOCAL.test(host) || /^\d+(\.\d+){3}$/u.test(host) ? null : await publicSuffixes();
  // A host whose ending is not a public suffix ("corpus.test", a guess from a username) is no
  // real website: refused rather than bound to a made-up site.
  if (psl?.parse && !psl.parse(host)?.listed) return null;
  const site = (psl?.get?.(host) || host).toLowerCase();
  return { origin: `${url.protocol}//${url.host}`.toLowerCase(), host, site, exactOnly: !psl && !LOCAL.test(host) };
}

/** Whether `pageUrl` is on the site a secret was saved for (its `site` attribute). */
export async function sameSite(savedSite, pageUrl) {
  const page = await siteOf(pageUrl);
  const saved = String(savedSite || "").trim().toLowerCase();
  if (!page || !saved) return false;
  return page.exactOnly ? page.host === saved : page.site === saved;
}
