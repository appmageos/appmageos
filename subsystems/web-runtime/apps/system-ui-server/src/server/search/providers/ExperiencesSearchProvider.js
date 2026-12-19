import { stat } from "node:fs/promises";
import path from "node:path";
import { OmniSearchProvider } from "../OmniSearchProvider.js";
import { editableProjectsRoot } from "../../services/ExperienceRuntimeService.js";

const KIND_WORDS = ["experience", "experiences", "show", "open", "me"];

/** The experiences in the person's Experience project, by title, for the launcher and "find". */
export class ExperiencesSearchProvider extends OmniSearchProvider {
  static id = "experiences";
  static label = "Experiences";
  static icon = "bi bi-stars";
  static priority = 38;
  static defaultEnabled = true;
  static ownThings = true;
  static actions = { experience: ["rpc:ExperienceRuntimeRpc.createSession", "rpc:ExperienceRuntimeRpc.listSessions", "rpc:ExperienceRuntimeRpc.destroySession"] };

  /** The editable Experience projects are shown here, not as files. */
  async ownedPaths() {
    return [editableProjectsRoot()];
  }

  async search(query, context = {}) {
    const words = OmniSearchProvider.nameWords(query, KIND_WORDS, { mention: context.mention });
    if (!words.length || words.join("").length < 2) return [];
    const runtime = await this.appServer.getService("ExperienceRuntimeService").catch(() => null);
    if (!runtime?.listEntryPoints) return [];
    // The default project is set up once; the list is kept until its experience.yaml changes.
    this._project ||= runtime.ensureDefaultProject().then((p) => p.path).catch((err) => { this._project = null; throw err; });
    const project = await this._project.catch(() => null);
    if (!project) return [];
    const changed = await stat(path.join(project, "experience.yaml")).then((st) => st.mtimeMs).catch(() => 0);
    const entries = await this.cached(changed, () => runtime.listEntryPoints({ project }).catch(() => []));
    const results = [];
    for (const entry of entries) {
      const score = Math.max(OmniSearchProvider.nameScore(words, entry.title, { mention: context.mention }), OmniSearchProvider.nameScore(words, entry.id.replace(/-/gu, " "), { mention: context.mention }));
      if (!score) continue;
      results.push(this.createResult({
        id: `entry:${entry.id}`, title: entry.title, subtitle: entry.description ? `Experience • ${entry.description}` : "Experience",
        badge: "Experience", score,
        ref: { kind: "experience", app: "Experience Center", id: entry.id },
        payload: { entrypoint: entry.id },
      }));
    }
    return results;
  }

  async execute(item) {
    const runtime = await this.appServer.getService("ExperienceRuntimeService");
    if (!runtime) throw new Error("ExperienceRuntimeService not available");
    return runtime.createSession({ entrypoint: item.payload?.entrypoint });
  }
}
