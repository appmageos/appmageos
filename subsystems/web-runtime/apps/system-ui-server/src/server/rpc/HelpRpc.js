import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { guideLibrary, guideTitle, stripFrontMatter } from "../help/GuideLibrary.js";
import { parseAppDocRef } from "../ai/catalogue/AgentDocRefs.js";

// Help for people, offline first (First-Run spec §8, "offline Help"; TASK-903). The guides
// are installed with each app, so Help reads them from disk and works without the internet.
// The online documentation address comes from OSSupernet.getPortalUrl() only (AGENTS.md,
// OSPortal URL). Read-only. The Help app shows them; the same calls reach os-cfg and the Assistant.

/** The online documentation address for a portal base: "<portal>/docs". */
export function onlineDocsUrl(portalUrl) {
  const base = String(portalUrl || "").trim().replace(/\/+$/u, "");
  if (!/^https?:\/\/[^/]/u.test(base)) throw Object.assign(new Error("No portal address is set"), { code: "NO_PORTAL_URL" });
  return `${base}/docs`;
}

const reference = z.string().min(3).max(200)
  .describe("An installed app guide: <app id>/<name>, e.g. org.appmage.Settings/panels/index");

export default class HelpRpc extends BaseRpc {
  static agentScope = "global";

  get library() { return (this._library ||= guideLibrary(this.appServer)); }

  @rpcMethod({ ownerApps: ["org.appmage.Help"], permission: "system-only", risk: "read",
    description: "Read one installed app guide for a person to read, offline (the files installed with the app; no network): { ok, reference, app, builtIn, title, markdown }, or { ok: false, code: GUIDE_NOT_FOUND }.",
    schema: z.object({ reference }).strict(),
    example: { reference: "org.appmage.Settings/panels/index" } })
  async getGuide({ reference: ref }) {
    const parsed = parseAppDocRef(ref);
    if (!parsed || parsed.section) return { ok: false, code: "GUIDE_NOT_FOUND", reference: ref };
    try {
      const guide = await this.library.guide(ref);
      return { ok: true, reference: guide.id, app: guide.app, builtIn: guide.builtIn, title: guideTitle(guide.content), markdown: stripFrontMatter(guide.content) };
    } catch (error) {
      this.log.warn("Installed guide not read", { reference: ref, error: error?.message });
      return { ok: false, code: "GUIDE_NOT_FOUND", reference: ref };
    }
  }

  @rpcMethod({ ownerApps: ["org.appmage.Help"], permission: "system-only", risk: "read",
    description: "List the guides for people that came with this computer's apps, app by app: { ok, apps: [{ app, name, icon, start, builtIn, guides: [{ reference, title, description }] }] }. start is the guide a person begins with; apps from the store have builtIn false and only their start guide named; HelpRpc.getGuide reads one, app command help.guide.open shows one.",
    schema: z.object({}).strict().optional() })
  async listGuides() {
    return { ok: true, apps: await this.library.list() };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Help"], permission: "system-only", risk: "read",
    description: "Search the text of the guides for people that came with the system's own apps, offline, with a question or a few words: { ok, guides: [{ reference, title, app, appName, builtIn, section, heading, snippet }] }, best first. The guides are in English, so search with English words.",
    schema: z.object({ query: z.string().min(1).max(200).describe("A question or words, e.g. how do I connect a printer"),
      limit: z.number().int().min(1).max(50).default(30).describe("Most guides to return") }).strict(),
    example: { query: "how do I connect a printer" }, intents: ["how do I", "search the guides", "search help"] })
  async searchGuides({ query, limit = 30 }) {
    const guides = await this.library.search(query, { limit });
    return { ok: true, guides: guides.map(({ titled: _titled, asked: _asked, score: _score, icon: _icon, ...guide }) => ({ ...guide, builtIn: true })) };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Help"], permission: "system-only", risk: "read",
    description: "The online AppMageOS documentation address, <portal>/docs, from this computer's portal (OSSupernet.getPortalUrl()): { ok, url }.",
    schema: z.object({}).strict().optional() })
  async getOnlineDocsUrl() {
    const portal = await (await this.appServer.getService("OSSupernet")).getPortalUrl();
    return { ok: true, url: onlineDocsUrl(portal) };
  }
}
