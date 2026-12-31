import { stat } from "node:fs/promises";
import { OmniSearchProvider } from "../OmniSearchProvider.js";

const KIND_WORDS = ["video", "videos", "studio", "project", "presentation"];

/** The person's Studio videos by title, for the launcher and the Assistant's "find". */
export class StudioSearchProvider extends OmniSearchProvider {
  static id = "studio";
  static holds = { none: "names of videos" };
  static label = "Studio";
  static icon = "bi bi-camera-reels";
  static priority = 37;
  static opensOnly = true;
  static defaultEnabled = true;
  static ownThings = true;
  static actions = { video: ["app:org.appmage.Studio:studio.project.select", "rpc:StudioRpc.projectState", "rpc:StudioRpc.renderList", "rpc:StudioRpc.projectPatch"] };

  /** The video library folder and every *.amstudio project are shown here, not as files. */
  async ownedPaths() {
    const studio = await this.appService("org.appmage.Studio", "StudioService");
    return [...(studio?.libraryRoot ? [studio.libraryRoot] : []), "*.amstudio"];
  }

  async search(query, context = {}) {
    const words = OmniSearchProvider.nameWords(query, KIND_WORDS, { mention: context.mention });
    if (!words.length || words.join("").length < 2) return [];
    const studio = await this.appService("org.appmage.Studio", "StudioService");
    if (!studio?.libraryList) return [];
    const results = [];
    // Kept in memory; rebuilt only when Studio writes a document or finishes a render, or a video
    // folder is added or removed (the library folder changes).
    const folder = await stat(studio.libraryRoot).then((st) => st.mtimeMs).catch(() => 0);
    const library = await this.cached(`${folder}:${studio.libraryChanges ?? 0}`, () => studio.libraryList());
    for (const doc of library) {
      const score = Math.max(OmniSearchProvider.nameScore(words, doc.title, { mention: context.mention }), OmniSearchProvider.nameScore(words, doc.id, { mention: context.mention }));
      if (!score) continue;
      results.push(this.createResult({
        id: `doc:${doc.id}`, title: doc.title || doc.id, subtitle: `Studio video • ${doc.renders} render${doc.renders === 1 ? "" : "s"}`,
        badge: "Video", score,
        ref: { kind: "video", app: "org.appmage.Studio", id: doc.id },
        payload: { documentId: doc.id },
      }));
    }
    return results;
  }

  async execute(item) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");
    return registry.launchApp("org.appmage.Studio", { intent: { action: "open", ...(item.payload || {}) } });
  }
}
