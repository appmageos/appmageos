import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AgentInstalledDiscovery } from "../ai/tools/AgentInstalledDiscovery.js";
import { parseAppDocRef } from "../ai/catalogue/AgentDocRefs.js";

// Help for people, offline first (First-Run spec §8, "offline Help"; TASK-903). The guides
// are installed with each app, so Help reads them from disk and works without the internet.
// The online documentation address comes from OSSupernet.getPortalUrl() only (AGENTS.md,
// OSPortal URL). Read-only; the same calls reach os-cfg (os-cfg rpc call HelpRpc.getGuide).

/** The online documentation address for a portal base: "<portal>/docs". */
export function onlineDocsUrl(portalUrl) {
  const base = String(portalUrl || "").trim().replace(/\/+$/u, "");
  if (!/^https?:\/\/[^/]/u.test(base)) throw Object.assign(new Error("No portal address is set"), { code: "NO_PORTAL_URL" });
  return `${base}/docs`;
}

/** Front matter at the start of a guide is for tools, not for the person reading it. */
export function stripFrontMatter(markdown) {
  return String(markdown || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, "");
}

/** The guide's own title: its front matter title, else its first heading. */
export function guideTitle(markdown) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(String(markdown || ""));
  const title = front && /^title:\s*["']?(.+?)["']?\s*$/mu.exec(front[1]);
  if (title) return title[1];
  const heading = /^#\s+(.+?)\s*#*\s*$/mu.exec(stripFrontMatter(markdown));
  return heading ? heading[1] : "";
}

const reference = z.string().min(3).max(200)
  .describe("An installed app guide: <app id>/<name>, e.g. org.appmage.Settings/panels/index");

export default class HelpRpc extends BaseRpc {
  static agentScope = "global";

  discovery() { return (this._discovery ||= new AgentInstalledDiscovery()); }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "Read one installed app guide for a person to read, offline (the files installed with the app; no network): { ok, reference, app, title, markdown }, or { ok: false, code: GUIDE_NOT_FOUND }.",
    schema: z.object({ reference }).strict(),
    example: { reference: "org.appmage.Settings/panels/index" } })
  async getGuide({ reference: ref }) {
    const parsed = parseAppDocRef(ref);
    if (!parsed || parsed.section) return { ok: false, code: "GUIDE_NOT_FOUND", reference: ref };
    try {
      const guide = await this.discovery().appDoc(ref);
      return { ok: true, reference: guide.id, app: guide.app, title: guideTitle(guide.content), markdown: stripFrontMatter(guide.content) };
    } catch (error) {
      this.log.warn("Installed guide not read", { reference: ref, error: error?.message });
      return { ok: false, code: "GUIDE_NOT_FOUND", reference: ref };
    }
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The online AppMageOS documentation address, <portal>/docs, from this computer's portal (OSSupernet.getPortalUrl()): { ok, url }.",
    schema: z.object({}).strict().optional() })
  async getOnlineDocsUrl() {
    const portal = await (await this.appServer.getService("OSSupernet")).getPortalUrl();
    return { ok: true, url: onlineDocsUrl(portal) };
  }
}
