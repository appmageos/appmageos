// One way to name an agent doc, read by `os docs show` (Assistant) and `os-cfg docs show`.
//
//   agent.studio                  a common topic in /usr/share/doc/appmage/ai-agent (manifest.json)
//   org.appmage.Studio/workflows  an app's own guide: <app>/docs/workflows.md, installed with the app
//   guide:user/projects/index     a user guide, from its sections in the catalogue (not installed as files)
//
// Common topics give the area and link to the app guides; app guides hold the detail. Both kinds
// open with the same command, so a link in a topic is always something the agent can follow.
import path from "node:path";

export const APPS_ROOT = process.env.APPMAGE_WEB_APPS_ROOT || "/usr/share/appmage/web-runtime/apps";
const APP_SOURCE_PREFIX = "subsystems/web-runtime/apps/";
const APP_DOC = /^([a-z][a-z0-9-]*(?:\.[A-Za-z0-9-]+)+)\/([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*)$/u;

/** { appId, doc, section? } for "org.appmage.Studio/workflows" (or ".../usage#a-short-launch-video"), else null. */
export function parseAppDocRef(reference) {
  const [ref, section] = String(reference || "").split("#", 2);
  const match = APP_DOC.exec(ref.replace(/\.md$/u, ""));
  return match ? { appId: match[1], doc: match[2], ...(section ? { section: headingSlug(section) } : {}) } : null;
}

/** A heading's anchor, as the catalogue names guide sections ("Brand kit, captions" -> brand-kit-captions). */
export function headingSlug(heading) {
  return String(heading || "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
}

/**
 * One section of a Markdown guide: its heading (any level) and everything under it until the next
 * heading of the same or a higher level; null when no heading has that anchor. A guide's recipe is
 * read on its own (2026-12-11 default VM: the whole 790-line Studio usage guide came back as an
 * outline and was walked a part at a time, a dozen calls per turn).
 */
export function markdownSection(markdown, anchor) {
  const want = headingSlug(anchor);
  const lines = String(markdown || "").split("\n");
  let fence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*(```|~~~)/u.test(lines[i])) fence = !fence;
    const heading = fence ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(lines[i]);
    if (!heading) continue;
    if (start >= 0 && heading[1].length <= level) return lines.slice(start, i).join("\n").trim();
    if (start < 0 && headingSlug(heading[2]) === want) { start = i; level = heading[1].length; }
  }
  return start >= 0 ? lines.slice(start).join("\n").trim() : null;
}

/** The ## and ### headings of a guide as anchors, for a wrong section's answer. */
export function sectionAnchors(markdown) {
  return [...String(markdown || "").replace(/```[\s\S]*?```/gu, "").matchAll(/^#{2,3}\s+(.+)$/gmu)].map((m) => headingSlug(m[1]));
}

/** The installed file of an app guide reference, from the catalogue's app list; null when unknown. */
export function appDocFile(reference, apps, appsRoot = APPS_ROOT) {
  const ref = parseAppDocRef(reference);
  if (!ref) return null;
  const app = (apps || []).find((item) => item.id === ref.appId);
  const source = app?.package?.source;
  if (!source || !source.startsWith(APP_SOURCE_PREFIX)) return null;
  const appDir = path.dirname(source.slice(APP_SOURCE_PREFIX.length));
  const docsDir = path.join(appsRoot, appDir, "docs");
  const file = path.join(docsDir, `${ref.doc}.md`);
  return file.startsWith(`${docsDir}${path.sep}`) ? { ...ref, file, docsDir } : null; // ref.section: one section of it
}

/**
 * The reference an agent meant, from the names it tends to use: the repository path of a user
 * guide ("user/experiences/index", "project/docs/user/..."), the generated copy of an app guide
 * ("user/apps/studio/compositions" is org.appmage.Studio/compositions), "guide:" before an app
 * guide, or ".md" at the end. Anything else is returned as it was.
 */
export function normalizeDocRef(reference, apps) {
  let ref = String(reference || "").trim().replace(/^\/+/u, "").replace(/^project\/docs\//u, "").replace(/\.md$/u, "");
  if (ref.startsWith("guide:") && parseAppDocRef(ref.slice(6))) return ref.slice(6);
  const userApp = /^(?:guide:)?user\/apps\/([a-z0-9-]+)(?:\/([a-z0-9][a-z0-9/-]*))?(#[a-z0-9-]+)?$/u.exec(ref);
  if (userApp) {
    const app = (apps || []).find((item) => {
      const source = item?.package?.source || "";
      return source.startsWith(APP_SOURCE_PREFIX) && path.dirname(source.slice(APP_SOURCE_PREFIX.length)) === userApp[1];
    });
    if (app) return `${app.id}/${userApp[2] || "index"}${userApp[3] || ""}`;
  }
  if (/^(user|developer|architecture)\//u.test(ref)) return `guide:${ref}`;
  return ref;
}

/** Every app-guide reference written in a Markdown text ("docs show org.appmage.Studio/usage"). */
export function appDocRefsIn(markdown) {
  return [...String(markdown || "").matchAll(/\b([a-z][a-z0-9-]*(?:\.[A-Za-z0-9-]+)+\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*(?:#[a-z0-9-]+)?)\b/gu)]
    .map((m) => m[1]).filter((ref) => parseAppDocRef(ref));
}

/** A user guide (or one section, "#tasks") put back together from its catalogue entries; null if none. */
export function catalogueGuide(reference, entries) {
  const ref = String(reference || "");
  if (!ref.startsWith("guide:")) return null;
  const parts = (entries || []).filter((e) => e.kind === "guide" && (e.id === ref || e.id.startsWith(`${ref}#`)));
  if (!parts.length) return null;
  return { id: ref, content: parts.map((e) => `## ${e.title}\n\n${e.description || ""}`).join("\n\n") };
}
