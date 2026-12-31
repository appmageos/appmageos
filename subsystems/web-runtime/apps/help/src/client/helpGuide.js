// What names a guide, what a link in a guide leads to, and what the online-documentation button says for
// the one connectivity signal. Pure, so the window and its tests share one rule.

/** The guide Help opens with: its own, which says what is here and how to find it. */
export const HELP_HOME = "org.appmage.Help/usage";

const APP = /^[a-z][a-z0-9-]*(?:\.[A-Za-z0-9-]+)+$/u;
const DOC_PART = /^[a-z0-9][a-z0-9-]*$/u;

/** A heading's anchor, as the installed guides name their sections (server AgentDocRefs.headingSlug). */
export function headingAnchor(heading) {
  return String(heading || "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}

/**
 * What to open for "org.appmage.Files" (the app's own first guide), "org.appmage.Files/usage" or
 * "org.appmage.Files/usage#sort": { app, reference?, section? }, or null when it names no guide.
 */
export function parseGuideTarget(target) {
  const [name, section = ""] = String(target || "").trim().split("#", 2);
  const [app, ...doc] = name.replace(/\.md$/u, "").split("/");
  if (!APP.test(app) || !doc.every((part) => DOC_PART.test(part))) return null;
  return { app, ...(doc.length ? { reference: `${app}/${doc.join("/")}` } : {}), ...(headingAnchor(section) ? { section: headingAnchor(section) } : {}) };
}

/**
 * Where a link in the guide `current` ("org.appmage.Settings/panels/index") leads:
 *   { kind: "guide", reference, section? }  an installed guide of the same app (a relative .md link), or a part of this one (#name)
 *   { kind: "web", url }                    an http(s) address, for the Browser
 *   { kind: "none" }                        anything else (a site-relative path, a link out of the app's guides)
 */
export function resolveGuideLink(href, current) {
  const raw = String(href || "").trim();
  if (/^https?:\/\//iu.test(raw)) {
    try { return { kind: "web", url: new URL(raw).href }; } catch { return { kind: "none" }; }
  }
  const slash = String(current || "").indexOf("/");
  if (slash < 1 || !raw || raw.startsWith("/") || /^[a-z][a-z0-9+.-]*:/iu.test(raw)) return { kind: "none" };
  const [address, fragment = ""] = raw.split("#", 2);
  const section = headingAnchor(fragment) ? { section: headingAnchor(fragment) } : {};
  if (!address) return section.section ? { kind: "guide", reference: current, ...section } : { kind: "none" };
  const target = address.split("?", 1)[0];
  if (!/\.md$/iu.test(target)) return { kind: "none" };
  const app = current.slice(0, slash);
  const parts = current.slice(slash + 1).split("/").slice(0, -1);
  for (const part of target.replace(/\.md$/iu, "").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!parts.length) return { kind: "none" }; parts.pop(); continue; }
    if (!DOC_PART.test(part)) return { kind: "none" };
    parts.push(part);
  }
  return parts.length ? { kind: "guide", reference: `${app}/${parts.join("/")}`, ...section } : { kind: "none" };
}

/**
 * The online-documentation button for a connectivity answer: greyed with its note while
 * offline or behind a network sign-in page; `unknown` is never treated as offline.
 */
export function onlineDocsState(connectivity) {
  const state = connectivity?.state;
  if (state === "unavailable") return { enabled: false, note: "You are offline. These guides came with AppMageOS and work without the internet." };
  if (state === "blocked") return { enabled: false, note: "This network needs you to sign in before the online documentation opens. These guides work without it." };
  return { enabled: true, note: "These guides came with AppMageOS and work without the internet." };
}
