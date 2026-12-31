// The installed OS facts, the runtime agent guides and the live UI targets (os_discover), and
// the source facts of the agent catalogue (readShard). Finding and running capabilities is the
// catalogue's job (find, caps, do); this no longer searches.
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readAgentSystemFacts } from "../../system/AgentSystemFacts.js";
import { APPS_ROOT, appDocFile, catalogueGuide, markdownSection, normalizeDocRef, parseAppDocRef, sectionAnchors } from "../catalogue/AgentDocRefs.js";

const SOURCES = new Set(["cli", "rpc", "apps", "ui"]);
const MAX_CATALOGUE_BYTES = 16 * 1024 * 1024;
const MAX_DOC_BYTES = 128 * 1024;

function boundedLimit(value, maximum, fallback) {
  const requested = Number(value);
  return Number.isInteger(requested) && requested > 0 ? Math.min(requested, maximum) : fallback;
}

/**
 * Guides an agent probably meant when it guessed a name ("user/desktop/shortcuts" is
 * guide:user/desktop/keyboard-and-shortcuts): most shared words in the id, best three.
 */
export function nearestGuides(reference, entries) {
  const COMMON = new Set(["user", "developer", "architecture", "guide", "index", "app", "apps"]);
  const split = (v) => String(v).toLowerCase().replace(/^guide:/u, "").split(/[^a-z0-9]+/u)
    .map((w) => w.replace(/s$/u, "")).filter((w) => w.length > 2 && !COMMON.has(w));
  const want = split(reference);
  const last = want[want.length - 1];
  const ids = [...new Set((entries || []).filter((e) => e.kind === "guide" && e.id.startsWith("guide:")).map((e) => e.id.split("#")[0]))];
  return ids.map((id) => {
    const have = split(id);
    // The last word names the subject ("shortcuts"); the ones before it only the area ("desktop").
    return { id, score: want.filter((w) => have.includes(w)).length + (last && have.includes(last) ? 2 : 0), len: have.length };
  }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score || a.len - b.len).slice(0, 3).map((x) => x.id);
}

export class AgentInstalledDiscovery {
  constructor({ contractsRoot = process.env.APPMAGE_AGENT_CONTRACTS_ROOT || "/usr/share/appmage/agent-contracts",
    docsRoot = process.env.APPMAGE_AGENT_DOCS_ROOT || "/usr/share/doc/appmage/ai-agent",
    appsRoot = APPS_ROOT, factsReader = readAgentSystemFacts, liveController = null } = {}) {
    this.contractsRoot = contractsRoot;
    this.docsRoot = docsRoot;
    this.appsRoot = appsRoot;
    this.factsReader = factsReader;
    this.liveController = liveController;
    this._catalogue = null;
    this._manifest = null;
  }

  /** The installed catalogue.json, read once per change of the file. */
  async catalogue() {
    const file = path.join(this.contractsRoot, "catalogue.json");
    const { mtimeMs, size } = await stat(file);
    if (this._catalogue?.mtimeMs === mtimeMs) return this._catalogue.document;
    if (size > MAX_CATALOGUE_BYTES) throw new Error("The agent catalogue exceeds its bounded size");
    const document = JSON.parse(await readFile(file, "utf8"));
    if (document.schemaVersion !== 2 || !document.sources) throw new Error("Invalid agent catalogue (no sources)");
    this._catalogue = { mtimeMs, document };
    return document;
  }

  /** One kind of source fact (cli, rpc, apps, ui) from the catalogue. */
  async readShard(kind) {
    if (!SOURCES.has(kind)) throw new Error(`Unknown agent source kind: ${kind}`);
    const shard = (await this.catalogue()).sources[kind];
    const field = { cli: "commands", rpc: "methods", apps: "apps", ui: "batches" }[kind];
    if (!Array.isArray(shard?.[field])) throw new Error(`Invalid agent catalogue source: ${kind}`);
    return shard;
  }

  /** The states of the desktop's own parts (panel, widgets), which belong to no app. */
  async shellStates() { return (await this.catalogue()).sources.ui?.shellFeatures?.states || []; }

  /** The installed manifest.json, read once and again only when the file changes. */
  async docsManifest() {
    const file = path.join(this.docsRoot, "manifest.json");
    const { mtimeMs, size } = await stat(file);
    if (this._manifest?.mtimeMs === mtimeMs) return this._manifest.manifest;
    if (size > MAX_DOC_BYTES) throw new Error("Agent documentation manifest exceeds bounded size");
    const manifest = JSON.parse(await readFile(file));
    if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.topics)) throw new Error("Invalid agent documentation manifest");
    this._manifest = { mtimeMs, manifest };
    return manifest;
  }

  /** An app's own guide ("org.appmage.Studio/workflows"), installed with the app. */
  async appDoc(reference) {
    const found = appDocFile(reference, (await this.readShard("apps")).apps, this.appsRoot);
    if (!found) throw new Error(`Unknown app guide: ${reference}. App guides are <app id>/<name>, e.g. org.appmage.Studio/usage.`);
    let target;
    try { target = await realpath(found.file); } catch { throw new Error(`No guide ${found.doc} for ${found.appId}.`); }
    const root = await realpath(found.docsDir);
    if (!target.startsWith(`${root}${path.sep}`) || !(await stat(target)).isFile()) throw new Error("App guide must be a regular file inside the app's docs folder");
    const bytes = await readFile(target);
    if (bytes.length > MAX_DOC_BYTES) throw new Error("App guide exceeds bounded size");
    const content = bytes.toString("utf8");
    if (found.section) {
      const section = markdownSection(content, found.section);
      if (section === null) throw new Error(`No section #${found.section} in ${found.appId}/${found.doc}. Its sections: ${sectionAnchors(content).join(", ")}.`);
      return { id: `${found.appId}/${found.doc}#${found.section}`, app: found.appId, content: section };
    }
    return { id: `${found.appId}/${found.doc}`, app: found.appId, content };
  }

  async docsTopic(reference) {
    reference = normalizeDocRef(reference, (await this.readShard("apps").catch(() => ({}))).apps);
    if (parseAppDocRef(reference)) return this.appDoc(reference);
    if (String(reference || "").startsWith("guide:")) {
      const guide = catalogueGuide(reference, (await this.catalogue()).entries);
      if (!guide) {
        const near = nearestGuides(reference, (await this.catalogue()).entries);
        throw new Error(`Unknown guide: ${reference}.${near.length ? ` Did you mean: ${near.join(", ")}?` : ""}`);
      }
      return guide;
    }
    const manifest = await this.docsManifest();
    const topic = manifest.topics.find(item => item.id === reference || item.path === reference);
    if (!topic || !/^[A-Za-z0-9._-]+\.md$/u.test(topic.path || "")) throw new Error(`Unknown agent documentation topic: ${reference}`);
    const root = await realpath(this.docsRoot);
    const target = await realpath(path.join(root, topic.path));
    if (!target.startsWith(`${root}${path.sep}`) || !(await stat(target)).isFile()) throw new Error("Agent topic must be a regular file inside the installed documentation root");
    const bytes = await readFile(target);
    if (bytes.length > MAX_DOC_BYTES) throw new Error("Agent topic exceeds bounded size");
    return { id: topic.id, route: topic.route, tokenBudget: topic.tokenBudget, content: bytes.toString("utf8") };
  }

  async run(args = {}) {
    const operation = String(args.operation || "");
    if (operation === "facts") return this.factsReader();
    if (operation === "docs_list") {
      const manifest = await this.docsManifest();
      return manifest.topics.map(({ id, route, tokenBudget }) => ({ id, route, tokenBudget }));
    }
    if (operation === "docs_get") return this.docsTopic(args.reference);
    if (operation === "live_list") {
      if (!this.liveController) throw new Error("Live UI controller is unavailable");
      const targets = this.liveController.surfaces({ detail: "compact" });
      const listed = targets.slice(0, boundedLimit(args.limit, 50, 25));
      return { total: targets.length, truncated: listed.length < targets.length, targets: listed };
    }
    if (operation === "live_resolve") {
      if (!this.liveController) throw new Error("Live UI controller is unavailable");
      if (args.includeMenus !== undefined && typeof args.includeMenus !== "boolean") throw new Error("includeMenus must be boolean");
      return this.liveController.describeCompactTarget(args.target || {}, { includeMenus: args.includeMenus === true });
    }
    throw new Error(`Unknown OS discovery operation: ${operation}`);
  }
}
