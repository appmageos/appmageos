// System › Help (TASK-903): what a link in an installed guide leads to, and what the
// online-documentation button says for the one connectivity signal. Pure, so the panel and
// its tests share one rule.

/** The guide Help opens first: the people's guide to Settings, installed with the app. */
export const HELP_HOME = "org.appmage.Settings/panels/index";

/**
 * Where a link in the guide `current` ("org.appmage.Settings/panels/index") leads:
 *   { kind: "guide", reference }  another installed guide of the same app (a relative .md link)
 *   { kind: "web", url }          an http(s) address, for the Browser
 *   { kind: "none" }              anything else (a site-relative path, an anchor, a link out of the app's guides)
 */
export function resolveGuideLink(href, current) {
  const raw = String(href || "").trim();
  if (/^https?:\/\//iu.test(raw)) {
    try { return { kind: "web", url: new URL(raw).href }; } catch { return { kind: "none" }; }
  }
  const slash = String(current || "").indexOf("/");
  if (slash < 1 || !raw || raw.startsWith("/") || raw.startsWith("#") || /^[a-z][a-z0-9+.-]*:/iu.test(raw)) return { kind: "none" };
  const target = raw.split("#", 1)[0].split("?", 1)[0];
  if (!/\.md$/iu.test(target)) return { kind: "none" };
  const app = current.slice(0, slash);
  const parts = current.slice(slash + 1).split("/").slice(0, -1);
  for (const part of target.replace(/\.md$/iu, "").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!parts.length) return { kind: "none" }; parts.pop(); continue; }
    if (!/^[a-z0-9][a-z0-9-]*$/u.test(part)) return { kind: "none" };
    parts.push(part);
  }
  return parts.length ? { kind: "guide", reference: `${app}/${parts.join("/")}` } : { kind: "none" };
}

/**
 * The online-documentation button for a connectivity answer: greyed with its note while
 * offline or behind a network sign-in page; `unknown` is never treated as offline.
 */
export function onlineDocsState(connectivity) {
  const state = connectivity?.state;
  if (state === "unavailable") return { enabled: false, note: "You are offline. The guides below came with AppMageOS and work without the internet." };
  if (state === "blocked") return { enabled: false, note: "This network needs you to sign in before the online documentation opens. The guides below work without it." };
  return { enabled: true, note: "These guides came with AppMageOS and work without the internet." };
}
