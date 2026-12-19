import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import YAML from "yaml";
import { LocalAiHardwareProfiler } from "../ai/LocalAiHardwareProfiler.js";

const REQUEST_TIMEOUT_MS = 8000;

// Phase 5 item 6 / 7 (static pre-session discovery + version metadata):
// bump MODULE_ABI_VERSION only if sdk/module-loader.js's `defineModule`
// contract itself changes shape (a breaking change for every existing
// reloadable module); bump SDK_VERSION for any other SDK-surface change
// worth a project pinning against. Neither is auto-derived -- these are
// the two numbers createSession's compatibility check (below) compares
// a project's own experience.yaml declaration against.
const SDK_VERSION = "0.1";
const MODULE_ABI_VERSION = "1.0";
// Mirrors experience-runtime.html's runtime.capabilities `surface` field
// exactly (that's the live, per-session source of truth; this is the
// static, pre-session one) -- keep both in sync by hand if either changes,
// there's no single shared source for this small a list.
const SURFACE_MODES = ["overlay", "bounded", "window", "presentation", "fullscreen"];
const SURFACE_INPUT_MODES = ["passthrough", "regions", "exclusive"];

// Presentation policy (2026-09-16 UX pass, item 1): the default heuristic
// used ONLY when an entrypoint declares a `category` but no explicit
// `preferredPresentation` in experience.yaml. An explicit
// `preferredPresentation` always wins outright; this table is the
// fallback for a project that describes what KIND of thing an entrypoint
// is without committing to a specific surface mode. Kept as a flat,
// hand-maintained map (not derived/ML-guessed) so it stays predictable
// and easy to extend.
const CATEGORY_TO_PRESENTATION = {
  "object-centric": "overlay",
  explanatory: "overlay",
  ambient: "overlay",
  "control-heavy": "bounded",
  "info-heavy": "bounded",
  immersive: "fullscreen",
  game: "fullscreen",
  cinematic: "fullscreen",
};
const DEFAULT_PRESENTATION = "bounded"; // unknown/undeclared entrypoint -- the pre-existing v1 default, unchanged

// Quality profiles (Phase 4 item 5): reuse the EXISTING T0-T4 hardware-tier
// detection (LocalAiHardwareProfiler, already reading /run/appmage/
// platform-capabilities.json for the local-ai-engine) rather than building
// a second profiler. A profile is never mandatory -- createSession's
// `qualityProfile` param always wins when given; automatic detection is
// only the default when the caller doesn't ask for a specific one.
const QUALITY_PROFILES = ["LOW", "BALANCED", "HIGH", "CINEMATIC"];
const TIER_TO_QUALITY_PROFILE = { T0: "LOW", T1: "LOW", T2: "BALANCED", T3: "HIGH", T4: "CINEMATIC" };

// Immutable, OS-shipped factory template -- read-only, never written to at
// runtime. Lives under /usr/share (the same tree experience-runtime.html
// itself is served from), not the user's home, so an OS image
// update/rollback can replace it cleanly without touching anything a user
// has edited (that lives in the EDITABLE_PROJECTS_ROOT clone instead).
// Overridable via `config.experienceAssetsRoot` (constructor) -- exists so
// tests can point this service at a throwaway fixture tree instead of the
// real deployed OS path, which isn't present outside a running AppMageOS
// instance.
const DEFAULT_EXPERIENCE_ASSETS_ROOT = "/usr/share/appmage/experience-host/assets";
const PROVENANCE_FILE = ".appmage-template.json";
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const EVENT_LOG_MAX = 500; // per-session bounded event log (see getEvents)

export function editableProjectsRoot() {
  const home = process.env.HOME || os.homedir();
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "appmage", "experience", "projects");
}

// Known gap closed 2026-09-15 (agent end-to-end validation pass): a
// session's `project` is a real filesystem path, but experience-runtime.
// html can only ever load a script via a URL (it's an ordinary sandboxed
// WebView page, no filesystem access) -- the shorthand "default-project"
// case always worked because it resolves relative to the runtime host's
// own served origin (GatewayServer's /experience-host/ route), but an
// EDITABLE project returned by ensureDefaultProject (an absolute path
// under editableProjectsRoot(), entirely outside that tree) never had a
// URL to be served from at all. Confirmed live: createSession against
// such a path put the session straight into status ERROR, "Failed to
// load .../src/entrypoints/<id>.js". Computed here (not on the client,
// which has no filesystem access to know this root) and handed to
// ExperienceRuntimeBridge.js as `projectUrlBase` alongside the real
// `project` path (session identity/getSession keep using the real path
// unchanged) -- GatewayServer.js's matching `/experience-project/` route
// serves exactly this root, with the same realpath+isInside traversal
// guard every other AssetServer root already has. Returns null for the
// template-relative shorthand case, which needs no rewriting.
function computeProjectUrlBase(project) {
  const root = editableProjectsRoot();
  if (project !== root && !project.startsWith(root + path.sep)) return null;
  const relative = path.relative(root, project).split(path.sep).join("/");
  return `/experience-project/${relative}`;
}

// Resolves `project` to a real filesystem directory -- mirrors exactly how
// the client/runtime host resolve it (ExperienceRuntimeBridge.js's URL
// construction + experience-runtime.html's `${projectPath}/src/entrypoints/
// {id}.js`): an absolute path is used as-is (an editable project); a bare
// relative name (e.g. "default-project") is relative to the template-hosting
// root the SAME way GatewayServer's /experience-host/ route serves it.
// Used only for the createSession-time existence/compatibility checks below
// (item 4/5/7) -- never for anything the client itself needs, which keeps
// resolving this identically on its own via the URL, not this function.
function resolveProjectFsRoot(project, assetsRoot) {
  return path.isAbsolute(project) ? project : path.join(assetsRoot, project);
}

async function copyTree(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await fs.copyFile(from, to);
    }
  }
}

/**
 * Server-side half of the Experience Runtime Bridge (Phase 1B). This is the
 * stable interface agent integrations call into -- it never sends
 * or evaluates arbitrary JavaScript. Every call is a structured
 * operation/params request routed to the single active Experience session
 * (native shell -> experience_overlay WebView -> SDK dispatcher) and comes
 * back as a structured result or a typed error.
 *
 * Transport: the existing appServer.io Socket.IO connection to the desktop
 * client (the same one every other client<->backend command already uses,
 * e.g. DesktopWindowService's panel-click forwarding) -- not a new stack.
 * The desktop client's ExperienceRuntimeBridge.js relays requests into
 * native Rust (desktop.rs's "experience_request" action -> experience_bridge.rs
 * -> evaluate_javascript into the isolated Experience WebView's
 * window.__appmageRuntimeDispatch) and relays the JSON response back over
 * the same socket.
 */
export default class ExperienceRuntimeService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this._assetsRoot = config.experienceAssetsRoot || DEFAULT_EXPERIENCE_ASSETS_ROOT;
    this._templateRoot = path.join(this._assetsRoot, "default-project");
    /** @type {Map<string, {id:string, project:string, entrypoint:string, surfaceMode:string, status:string, createdAt:number}>} */
    this.sessions = new Map();
    this._pendingInvokes = new Map();
    this._nextCorrelationId = 1;
    this._eventSubscribers = new Set();
    this._eventLogs = new Map(); // sessionId -> { seq, items[] }
    this._surfaceHandles = new Map();
    this._socketForwardingSetup = false;
  }

  async initialize() {
    this._setupSocketForwarding();
  }

  _setupSocketForwarding() {
    if (this._socketForwardingSetup) return;
    if (!this.appServer?.io) {
      setTimeout(() => this._setupSocketForwarding(), 1000);
      return;
    }
    this._socketForwardingSetup = true;
    const trackSocket = (socket) => {
      socket.on("experience:invoke:response", (msg) => this._handleInvokeResponse(msg));
      socket.on("experience:event", (envelope) => this._handleEvent(envelope));
    };
    this.appServer.io.on("connection", trackSocket);
    // Bug fixed 2026-09-15 (Experience Runtime Bridge transport bug hunt):
    // `appServer.io` here is `SocketIoCompatibility`, NOT real Socket.IO --
    // its `.sockets.sockets` is `{ get(id) }` only, with no `.values()` to
    // enumerate existing connections (confirmed by reading
    // SocketIoCompatibility.js/EventTransport.js directly). The
    // `?.values?.()` chain silently evaluated to `undefined` and the `|| []`
    // fallback made this whole loop a permanent no-op -- so any connection
    // already established before this service's `initialize()` ran (a real,
    // common race at boot) never got `trackSocket` attached, and every
    // inbound event from that connection resolved with `handled=false`
    // forever (confirmed live via EventTransport.dispatchInbound
    // diagnostics). The real enumeration surface is the underlying
    // EventTransport's own `connections()` (a generator of connection
    // `state` objects), reached via `SocketIoCompatibility`'s public
    // `.transport` property, then wrapped per-state via the same
    // `createSocketFacade` the "connection" event itself uses -- so
    // `trackSocket` gets an identical facade either way.
    const transport = this.appServer.io.transport;
    if (transport?.connections && transport?.createSocketFacade) {
      for (const state of transport.connections()) {
        trackSocket(transport.createSocketFacade(state));
      }
    }
  }

  /**
   * `experience.ensureDefaultProject` -- agent-facing capability.
   *
   * First use: clones the immutable factory template (DEFAULT_TEMPLATE_ROOT)
   * into a user-editable copy under editableProjectsRoot(), and writes a
   * provenance marker recording which template version it was cloned from.
   * Later use: the provenance marker's presence means an editable project
   * already exists -- it is returned as-is, UNTOUCHED. This is the whole
   * point: an OS upgrade that ships a newer default-project template must
   * never silently overwrite a user's edits to their own clone. Detecting
   * "template moved on since this was cloned" is deliberately left to the
   * caller (the returned `provenance.templateVersion` vs. the live
   * template's own experience.yaml `template.version` lets an agent or a human
   * decide whether/how to offer a merge -- this method never does it
   * automatically).
   */
  async ensureDefaultProject() {
    const editableRoot = path.join(editableProjectsRoot(), "default");
    const provenancePath = path.join(editableRoot, PROVENANCE_FILE);

    let existing = null;
    try {
      existing = JSON.parse(await fs.readFile(provenancePath, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    if (existing) {
      // Additive upgrade only: new template files and new manifest entrypoints reach an existing project (so an agent can
      // DISCOVER experiences shipped after the project was cloned); nothing the user already has is ever overwritten.
      const upgraded = await this._mergeTemplateAdditions(editableRoot, existing);
      return { path: editableRoot, id: "default", created: false, provenance: upgraded.provenance, upgraded: upgraded.summary };
    }

    const templateManifest = await fs.readFile(path.join(this._templateRoot, "experience.yaml"), "utf8");
    const versionMatch = templateManifest.match(/version:\s*(\S+)/);
    const idMatch = templateManifest.match(/id:\s*(\S+)/);

    await copyTree(this._templateRoot, editableRoot);
    const provenance = {
      templateId: idMatch?.[1] || "org.appmage.environment.default",
      templateVersion: versionMatch?.[1] || "unknown",
      templateRoot: this._templateRoot,
      clonedAt: Date.now(),
      // lets a later upgrade refresh AGENT.md ONLY if the user never edited it (hash still matches what we installed)
      agentGuideSha: await fs.readFile(path.join(this._templateRoot, "AGENT.md")).then(sha256).catch(() => null),
    };
    await fs.writeFile(provenancePath, JSON.stringify(provenance, null, 2));
    // Reusable identity (2026-09-16 UX pass, item 5/6): register this clone
    // as a normal Projects workspace and write an agent-searchable
    // entrypoints document -- so "show me the respiratory model again"
    // resolves via the EXISTING Projects/Documents discovery architecture
    // (projects tool: workspaces -> document_search), never a new
    // Experience-specific search system. Best-effort and non-fatal: a
    // deployment without ProjectWorkspaceService (or one where "default" is
    // already registered under a different root) must not block Experience
    // project creation, which has worked standalone since Phase 1.
    await this._registerWithProjects(editableRoot).catch((err) => {
      this.log?.warn?.(`ExperienceRuntimeService: could not register the default Experience project with Projects (non-fatal): ${err.message}`);
    });
    return { path: editableRoot, id: "default", created: true, provenance };
  }

  /**
   * Additive template upgrade (see ensureDefaultProject). Copies template files the project does not have, adds template
   * entrypoints the project's experience.yaml does not list (editing the YAML document in place, so the user's comments and
   * entries survive), refreshes docs/entrypoints.md only when something was added, and REPORTS (never changes) files that
   * exist in both but differ, so a human or agent can choose to merge them. Idempotent: a second call adds nothing.
   */
  async _mergeTemplateAdditions(editableRoot, provenance) {
    const addedFiles = [], differs = [];
    const walk = async (dir, rel = "") => {
      const out = [];
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) out.push(...await walk(path.join(dir, entry.name), r)); else out.push(r);
      }
      return out;
    };
    let refreshedAgentGuide = false, agentGuideSha = provenance.agentGuideSha || null;
    for (const rel of await walk(this._templateRoot)) {
      if (rel === PROVENANCE_FILE || rel === "experience.yaml" || rel === "docs/entrypoints.md") continue;
      if (rel === "AGENT.md") { // platform-owned guide: refresh it only when provably unedited
        const [tplBuf, curBuf] = await Promise.all([fs.readFile(path.join(this._templateRoot, rel)), fs.readFile(path.join(editableRoot, rel)).catch(() => null)]);
        if (!curBuf) { await fs.writeFile(path.join(editableRoot, rel), tplBuf); agentGuideSha = sha256(tplBuf); refreshedAgentGuide = true; }
        else if (!curBuf.equals(tplBuf)) {
          if (agentGuideSha && sha256(curBuf) === agentGuideSha) { await fs.writeFile(path.join(editableRoot, rel), tplBuf); agentGuideSha = sha256(tplBuf); refreshedAgentGuide = true; }
          else if (differs.length < 50) differs.push(rel);   // edited by the user (or unknown history): report, never overwrite
        }
        continue;
      }
      const src = path.join(this._templateRoot, rel), dest = path.join(editableRoot, rel);
      try {
        await fs.access(dest);
        const [a, b] = await Promise.all([fs.readFile(src), fs.readFile(dest)]);
        if (!a.equals(b) && differs.length < 50) differs.push(rel);
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(src, dest);
        addedFiles.push(rel);
      }
    }
    const addedEntrypoints = [];
    try {
      const templateDoc = YAML.parse(await fs.readFile(path.join(this._templateRoot, "experience.yaml"), "utf8")) || {};
      const userPath = path.join(editableRoot, "experience.yaml");
      const userDoc = YAML.parseDocument(await fs.readFile(userPath, "utf8"));
      for (const [id, entry] of Object.entries(templateDoc.entrypoints || {})) {
        if (!userDoc.hasIn(["entrypoints", id])) { userDoc.setIn(["entrypoints", id], entry); addedEntrypoints.push(id); }
      }
      if (addedEntrypoints.length) await fs.writeFile(userPath, userDoc.toString({ lineWidth: 0 }));
    } catch (err) {
      this.log?.warn?.(`ExperienceRuntimeService: could not merge template entrypoints into the project manifest (non-fatal): ${err.message}`);
    }
    let next = provenance;
    if (addedFiles.length || addedEntrypoints.length || refreshedAgentGuide) {
      next = { ...provenance, agentGuideSha, upgrades: [...(provenance.upgrades || []).slice(-19), { at: Date.now(), files: addedFiles.length, entrypoints: addedEntrypoints, agentGuideRefreshed: refreshedAgentGuide }] };
      await fs.writeFile(path.join(editableRoot, PROVENANCE_FILE), JSON.stringify(next, null, 2));
      await this._writeEntrypointsDoc(editableRoot).catch(() => { /* docs/ may be absent in a hand-made project */ });
    }
    return { provenance: next, summary: { addedFiles, addedEntrypoints, refreshedAgentGuide, differsFromTemplate: differs } };
  }

  /** See ensureDefaultProject()'s header. Writes docs/entrypoints.md from the SAME experience.yaml createSession()/listEntryPoints() already read -- one source of truth, never a hand-duplicated copy. */
  async _registerWithProjects(editableRoot) {
    const projects = await this.appServer.getService("ProjectWorkspaceService");
    await projects.registerWorkspace({ id: "experience-default", title: "Default Environment (Experience)", root: editableRoot }, { activate: false });
    await this._writeEntrypointsDoc(editableRoot);
  }

  async _writeEntrypointsDoc(editableRoot) {
    const manifest = await this._readEntryPointManifest(editableRoot);
    const entries = Object.entries(manifest);
    const allTags = [...new Set(["experience", "entrypoints", "catalog", ...entries.flatMap(([, m]) => m.tags || [])])];
    const frontmatter = YAML.stringify({
      title: "Default Environment -- Entrypoints",
      description: "Agent-facing catalog of this Experience project's entrypoints: what each one is and its preferred presentation. Generated once from experience.yaml when this project was first created -- edit experience.yaml and re-generate (or edit this file directly) if it drifts.",
      tags: allTags,
    }, { lineWidth: 0 }).trimEnd();
    const body = entries.map(([id, meta]) => [
      `## ${id} -- ${meta.title || id}`,
      meta.description || "",
      `- tags: ${(meta.tags || []).join(", ") || "(none)"}`,
      `- presentation: ${this._derivePresentation(meta)}`,
      "",
    ].join("\n")).join("\n");
    await fs.writeFile(path.join(editableRoot, "docs", "entrypoints.md"), `---\n${frontmatter}\n---\n# Entrypoints\n\n${body}`);
  }

  /**
   * `experience.getCapabilities` -- Phase 5 item 6/11's static, PRE-session
   * discovery primitive. An ordinary read on this service, not a new
   * discovery framework: an agent/caller plans what to build BEFORE paying
   * for a session (WebProcess + native window), the same way it would
   * inspect any other AppMage subsystem's capabilities. `library/manifest.js`
   * stays the single source of truth for systems/controllers/prefabs --
   * this reads and returns that SAME file's content (via a sandboxed vm
   * eval, since it's a classic <script> that assigns
   * `window.AppMageLibraryManifest`, not a Node-importable module), never a
   * duplicated/hand-maintained copy. Distinct from the LIVE, per-session
   * `runtime.capabilities`/`runtime.systems`/etc. (via sendRequest), which
   * additionally reflect one running session's actual current state
   * (surface.mode, surface.inputMode) -- this static version's `surface`
   * field only lists what's SUPPORTED, not any session's live value.
   */
  async getCapabilities() {
    const manifest = await this._readLibraryManifest();
    let templateVersion = null;
    try {
      const yamlText = await fs.readFile(path.join(this._templateRoot, "experience.yaml"), "utf8");
      templateVersion = YAML.parse(yamlText)?.template?.version ?? null;
    } catch {
      // Template experience.yaml missing/unreadable -- leave null, not fatal.
    }
    let assetProviders = [];
    try {
      const assetService = await this.appServer.getService("AssetEngineService");
      assetProviders = (assetService?.providers || []).map((p) => p.id);
    } catch {
      // AssetEngineService not available in this appServer -- leave empty.
    }
    return {
      sdkVersion: SDK_VERSION,
      moduleAbiVersion: MODULE_ABI_VERSION,
      templateVersion,
      library: {
        systems: manifest.systems || [],
        controllers: manifest.controllers || [],
        prefabs: manifest.prefabs || [],
        modules: manifest.modules || [],
      },
      surface: {
        supportedModes: SURFACE_MODES,
        supportedInputModes: SURFACE_INPUT_MODES,
      },
      // Item 4 (audio etiquette): static discovery of the one fact an agent
      // needs before composing sound into an Experience -- ctx.audio exists
      // and never autoplays anything on its own. See sdk/audio.js's header
      // for the full policy this enforces.
      audio: {
        available: true, autoplayPolicy: "never-at-mount", masterVolumeControl: true, mute: true,
        notes: "Sound plays only after a user gesture (browser rule). Use project-absolute URLs (ctx.moduleRegistry.projectPath + '/assets/sounds/x.wav'); a bare 'assets/...' resolves against the host page, not the project. A cue that was requested is not proof it played: check the sound's ready/playing state.",
      },
      // Everything in a project hot-reloads through ONE verb. There is no "needs a restart" category.
      hotReload: {
        verb: "runtime.reloadModule",
        kinds: {
          system: "systems/<name> or library/systems/<name> -- swapped in place, state via serializeState/restoreState",
          entrypoint: "entrypoints/<id> -- re-mounted in the same session on a swept scene; state via the entrypoint's optional serializeState(ctx)/restoreState(ctx, state); rolled back (ENTRYPOINT_MOUNT_FAILED, rolledBack) if the new mount throws",
          helper: "any other module loaded with ctx.loadModule -- reloaded, then the entrypoint re-mounts so consumers pick it up",
        },
        list: "runtime.getReloadableModules",
        outsideAProject: ["native shell/host (Rust)", "the Babylon bundle", "server-side RPC/service code"],
      },
      // How an agent learns what the user did.
      events: {
        rpc: "ExperienceRuntimeRpc.getEvents { sessionId, sinceSeq, prefix, limit }",
        pushTopic: "experience:event-out",
        builtIn: ["interaction.select", "interaction.hover", "module.reloaded", "module.reload.failed", "runtime.ready", "runtime.error"],
        convention: "projects emit their own semantic events with ctx.emitEvent (e.g. comic.clue.found) next to the state change",
      },
      docs: {
        agentGuide: "AGENT.md at the root of every Experience project (read first)",
        installedAgentGuide: path.join(this._templateRoot, "AGENT.md"),   // always the current guide, even if a project's own copy is older or edited
        developerGuide: "project/docs/developer/experience-center/building-experiences.md",
        examples: ["solar-system", "racing", "space-flight", "detective-comic", "overlay-interactive", "presentation", "water-cycle", "atom"],
      },
      qualityProfiles: QUALITY_PROFILES,
      assets: { providers: assetProviders },
    };
  }

  /**
   * Reads a project's experience.yaml and returns its full, normalized
   * entrypoints map: `{ [id]: { file, title, description, tags, category,
   * preferredPresentation } }`. Each entrypoint's manifest entry may be
   * EITHER the legacy bare-string shorthand (just a file path -- title
   * falls back to the id, everything else stays undefined) or the newer
   * object form with real agent-facing metadata (2026-09-16 UX pass, item
   * 1/5/8). Never throws -- a missing/unreadable/unparseable
   * experience.yaml resolves to `{}`, matching createSession's own existing
   * "missing experience.yaml is not an error" posture.
   */
  async _readEntryPointManifest(projectRoot) {
    try {
      const yamlText = await fs.readFile(path.join(projectRoot, "experience.yaml"), "utf8");
      const parsed = YAML.parse(yamlText);
      const raw = parsed?.entrypoints || {};
      const normalized = {};
      for (const [id, value] of Object.entries(raw)) {
        if (typeof value === "string") {
          normalized[id] = { file: value, title: id };
        } else if (value && typeof value === "object") {
          normalized[id] = { file: value.file, title: value.title || id, description: value.description, tags: value.tags || [], category: value.category, preferredPresentation: value.preferredPresentation };
        }
      }
      return normalized;
    } catch {
      return {};
    }
  }

  /**
   * Presentation policy (item 1): an explicit `preferredPresentation` on
   * the entrypoint always wins (validated against SURFACE_MODES -- an
   * unrecognized value is ignored rather than trusted blindly). Otherwise
   * `category` drives CATEGORY_TO_PRESENTATION. Otherwise DEFAULT_PRESENTATION.
   * `meta` may be null/undefined (unknown entrypoint, no manifest entry) --
   * resolves to the same safe default either way.
   */
  _derivePresentation(meta) {
    if (meta?.preferredPresentation && SURFACE_MODES.includes(meta.preferredPresentation)) return meta.preferredPresentation;
    if (meta?.category && CATEGORY_TO_PRESENTATION[meta.category]) return CATEGORY_TO_PRESENTATION[meta.category];
    return DEFAULT_PRESENTATION;
  }

  /**
   * `experience.listEntryPoints` -- agent discovery primitive (item 6/8):
   * "which entrypoints does this project have, and what is each one, well
   * enough to pick the right one without opening source files." Read-only,
   * no session required. Each entry's `presentation` is the ALREADY-RESOLVED
   * value createSession() would pick by default if the caller doesn't
   * override surfaceMode -- so a caller can show/reason about it before
   * committing to a session.
   */
  async listEntryPoints({ project }) {
    // A person asks for "the solar system": no project means their own default project.
    if (!project) project = (await this.ensureDefaultProject()).path;
    const projectRoot = resolveProjectFsRoot(project, this._assetsRoot);
    const manifest = await this._readEntryPointManifest(projectRoot);
    const results = [];
    for (const [id, meta] of Object.entries(manifest)) {
      results.push({
        id, title: meta.title || id, description: meta.description || null,
        tags: meta.tags || [], category: meta.category || null,
        presentation: this._derivePresentation(meta),
      });
    }
    return results;
  }

  /** Reads library/manifest.js (the SAME file the browser-side runtime host loads) and extracts window.AppMageLibraryManifest via a sandboxed vm eval -- never a second, hand-maintained copy of this data. */
  async _readLibraryManifest() {
    const source = await fs.readFile(path.join(this._assetsRoot, "library", "manifest.js"), "utf8");
    const sandbox = {};
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: "library/manifest.js", timeout: 1000 });
    return sandbox.AppMageLibraryManifest || {};
  }

  /**
   * Creates a new Experience session. v1 enforces a single active session
   * here, at this policy layer -- NOT baked into the wire protocol, per the
   * hosting-model doc's explicit instruction. `project` is a filesystem path
   * the native/runtime host resolves entrypoints from (see
   * experience-runtime.html); `entrypoint` is the id declared in that
   * project's experience.yaml.
   */
  async createSession({ project, entrypoint = "default", surfaceMode, qualityProfile }) {
    // A person asks for "the solar system": no project means their own default project.
    if (!project) project = (await this.ensureDefaultProject()).path;
    let resolvedQuality = qualityProfile;
    if (resolvedQuality && !QUALITY_PROFILES.includes(resolvedQuality)) {
      const err = new Error(`Unknown qualityProfile: ${resolvedQuality} (expected one of ${QUALITY_PROFILES.join(", ")})`);
      err.code = "INVALID_PARAMS";
      throw err;
    }
    if (!resolvedQuality) {
      // Automatic default -- never mandatory for the caller (item 5): reuse
      // the existing T0-T4 hardware tier detection, don't build a second
      // profiler. Degrades to BALANCED, never throws, if the snapshot is
      // missing/unreadable (matches LocalAiHardwareProfiler.computeTier's
      // own "never throws" contract).
      try {
        const profiler = new LocalAiHardwareProfiler(this.appServer);
        const snapshot = await profiler.readSnapshot();
        const { tier } = LocalAiHardwareProfiler.computeTier(snapshot);
        resolvedQuality = TIER_TO_QUALITY_PROFILE[tier] || "BALANCED";
      } catch {
        resolvedQuality = "BALANCED";
      }
    }

    // Phase 5 item 4/5 (initial-load failure quality): fail with a clear,
    // structured error BEFORE ever creating a native window/WebProcess,
    // rather than only discovering "the project/entrypoint doesn't exist"
    // asynchronously via the runtime host's own boot-failure round trip
    // (still the fallback for anything these two checks can't catch, e.g.
    // a syntax error INSIDE an entrypoint that does exist).
    const projectRoot = resolveProjectFsRoot(project, this._assetsRoot);
    try {
      const stat = await fs.stat(projectRoot);
      if (!stat.isDirectory()) throw Object.assign(new Error("not a directory"), { code: "ENOTDIR" });
    } catch {
      const err = new Error(`Experience project not found: ${project}`);
      err.code = "PROJECT_NOT_FOUND";
      throw err;
    }
    const entrypointPath = path.join(projectRoot, "src", "entrypoints", `${entrypoint}.js`);
    try {
      await fs.access(entrypointPath);
    } catch {
      const err = new Error(`Entrypoint not found: "${entrypoint}" (expected ${entrypointPath})`);
      err.code = "ENTRYPOINT_NOT_FOUND";
      throw err;
    }

    // Presentation policy (item 1): only consulted when the caller didn't
    // explicitly pass surfaceMode -- an explicit caller choice (e.g. an
    // agent overriding based on user intent, "open the factory simulator
    // fullscreen") always wins outright over any declared/derived default.
    let resolvedSurfaceMode = surfaceMode;
    if (resolvedSurfaceMode && !SURFACE_MODES.includes(resolvedSurfaceMode)) {
      const err = new Error(`Unknown surfaceMode: ${resolvedSurfaceMode} (expected one of ${SURFACE_MODES.join(", ")})`);
      err.code = "INVALID_PARAMS";
      throw err;
    }
    if (!resolvedSurfaceMode) {
      const manifest = await this._readEntryPointManifest(projectRoot);
      resolvedSurfaceMode = this._derivePresentation(manifest[entrypoint]);
    }

    // Phase 5 item 7 (library versioning): a soft compatibility check, not
    // a migration system -- a project's experience.yaml MAY declare
    // `sdk.moduleAbiVersion`; if it does and it doesn't match this
    // runtime's own MODULE_ABI_VERSION, fail clearly now rather than let a
    // reloadable module misbehave unpredictably later. Missing/unparseable
    // experience.yaml is NOT an error (matches v1's "deterministic
    // detection, not enforcement for every project" scope) -- most
    // projects, including every one built so far, don't declare this.
    try {
      const yamlText = await fs.readFile(path.join(projectRoot, "experience.yaml"), "utf8");
      const declared = YAML.parse(yamlText)?.sdk?.moduleAbiVersion;
      if (declared && declared !== MODULE_ABI_VERSION) {
        const err = new Error(`Project requires Experience module ABI version "${declared}"; this runtime provides "${MODULE_ABI_VERSION}"`);
        err.code = "INCOMPATIBLE_PROJECT";
        throw err;
      }
    } catch (err) {
      if (err.code === "INCOMPATIBLE_PROJECT") throw err;
      // experience.yaml missing, unreadable, or not valid YAML -- not fatal.
    }

    // One experience runs at a time (v1): opening another replaces the running one, as the person expects from
    // "now take me to the solar system". Closing it loses nothing: its code is on disk. Only after every check above
    // passed, so a bad request never closes what is on screen. (2026-12-11: refusing with SESSION_LIMIT_REACHED made
    // the Assistant call the destructive destroySession first, an approval card on every switch.)
    const replaced = [];
    for (const running of [...this.sessions.values()]) {
      if ((await this.destroySession(running.id))?.ok) replaced.push(running.id);
    }

    const id = randomUUID();
    const session = { id, project, entrypoint, surfaceMode: resolvedSurfaceMode, qualityProfile: resolvedQuality, runtimeGeneration: 1, status: "CREATING", createdAt: Date.now() };
    this.sessions.set(id, session);
    const uiController = await this.appServer.getService("UiControllerService");
    const surfaceHandle = uiController.registerExternalTarget({
      surface: "experience_overlay", surfaceKind: "experience", appId: null,
      windowInstanceId: id, controllerInstanceId: `experience:${id}:${session.runtimeGeneration}`,
      readinessPhase: "loading", currentView: entrypoint, sessionId: id,
      project, entrypoint, runtimeGeneration: session.runtimeGeneration,
      runtimeOperations: ["runtime.getStatus", "runtime.getWorldState", "runtime.getEntity"]
    });
    this._surfaceHandles.set(id, surfaceHandle);
    this.appServer.io.emit("experience:create", { sessionId: id, project, projectUrlBase: computeProjectUrlBase(project), entrypoint, surfaceMode: resolvedSurfaceMode, qualityProfile: resolvedQuality });
    session.status = "LOADING";
    return { ...session, ...(replaced.length ? { replaced } : {}) };
  }

  /**
   * Sends a structured Runtime Bridge request to the active session and
   * awaits its response. This is the ONLY way to control/inspect a running
   * Experience -- there is no arbitrary-script path in this service.
   */
  /**
   * The session a request means: the one named, or, when none is named, the running one (one runs at a time), so a
   * shot list or an agent can say "the experience" without first looking up its id. Null when that is not one session.
   */
  _resolveSessionId(sessionId) {
    if (sessionId) return sessionId;
    const live = [...this.sessions.values()].filter((s) => !["STOPPING", "STOPPED"].includes(s.status));
    return live.length === 1 ? live[0].id : null;
  }

  async sendRequest(sessionId, operation, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    sessionId = this._resolveSessionId(sessionId);
    if (!sessionId) {
      const err = new Error("No experience is running (or more than one): name the session (listSessions)");
      err.code = "SESSION_NOT_FOUND";
      throw err;
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      const err = new Error(`Unknown Experience session: ${sessionId}`);
      err.code = "SESSION_NOT_FOUND";
      throw err;
    }
    if (session.status === "STOPPING" || session.status === "STOPPED") {
      const err = new Error(`Experience session is ${session.status.toLowerCase()}`);
      err.code = "SESSION_GONE";
      throw err;
    }
    // Phase 5 item 5 (runtime error quality): a request sent while the
    // runtime host is still booting, or after it already failed to boot,
    // has nothing listening on the other end -- it used to just sit for
    // the full REQUEST_TIMEOUT_MS (8s) and surface as a generic `TIMEOUT`,
    // giving a caller no signal that the REAL problem was "wrong session
    // state," not "this specific operation is slow." Fail fast with the
    // session's own status attached so a caller (or coding agent) knows to
    // poll getSession/wait for `runtime.ready` instead of retrying the
    // same sendRequest.
    //
    // "asset.notifyReady"/"asset.progress" are exempt from the CREATING/
    // LOADING half of this gate (2026-09-16, "make Experience practical"
    // pass -- real bug found live): neither is a caller/agent request
    // needing a live, fully-booted runtime to answer -- both are
    // AssetEngineService pushing internal state updates about a
    // ctx.assets.require() the entrypoint's OWN mount() already issued.
    // The WebView's message dispatcher is provably already running by the
    // time that require() call happened (mount() is already mid-execution
    // when it fires), so it's always safe to deliver these two pushes
    // regardless of whether the session has reached READY yet. Without
    // this exemption, ANY asset that resolves fast (seed provider,
    // already-cached, a small file) races ahead of the client's own
    // "runtime.ready" round trip and the notification is silently dropped
    // forever -- confirmed live: a real HRA model download completed in
    // under a second, session.status was still "LOADING", sendRequest
    // threw SESSION_NOT_READY, and the entrypoint's placeholder never got
    // swapped, with nothing visible to the caller (the throw was caught
    // and logged, not surfaced). Every other operation keeps the original
    // fail-fast behavior unchanged.
    const isBootTolerantPush = operation === "asset.notifyReady" || operation === "asset.progress";
    if (!isBootTolerantPush && (session.status === "CREATING" || session.status === "LOADING")) {
      const err = new Error(`Experience session is not ready yet (status: ${session.status})`);
      err.code = "SESSION_NOT_READY";
      err.status = session.status;
      throw err;
    }
    if (!isBootTolerantPush && session.status === "ERROR") {
      const err = new Error("Experience session failed to load and cannot accept requests");
      err.code = "SESSION_NOT_READY";
      err.status = session.status;
      throw err;
    }
    const correlationId = `corr-${this._nextCorrelationId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingInvokes.delete(correlationId);
        const err = new Error("Runtime Bridge request timed out");
        err.code = "TIMEOUT";
        reject(err);
      }, timeoutMs);
      this._pendingInvokes.set(correlationId, { resolve, reject, timer });
      this.appServer.io.emit("experience:invoke", { correlationId, sessionId, operation, params, timeoutMs });
    });
  }

  async destroySession(sessionId) {
    sessionId = this._resolveSessionId(sessionId);
    const session = sessionId ? this.sessions.get(sessionId) : null;
    if (!session) return { ok: false, reason: "not_found" };
    session.status = "STOPPING";
    this._surfaceHandles.get(sessionId)?.update({ readinessPhase: "stopping" });
    this.appServer.io.emit("experience:destroy", { sessionId });
    this.sessions.delete(sessionId);
    this._eventLogs.delete(sessionId);
    this._surfaceHandles.get(sessionId)?.unregister();
    this._surfaceHandles.delete(sessionId);
    return { ok: true };
  }

  getSession(sessionId) {
    const session = this.sessions.get(sessionId);
    return session ? { ...session } : null;
  }

  listSessions() {
    return [...this.sessions.values()].map((s) => ({ ...s }));
  }

  /**
   * Read the bounded event log of one session: everything the running Experience pushed (lifecycle events plus
   * whatever the project emits -- `interaction.select`, `comic.clue.found`, ...). `sinceSeq` makes polling cheap:
   * pass the `lastSeq` you got last time. `prefix` filters by event-name prefix.
   */
  getEvents({ sessionId, sinceSeq = 0, limit = 100, prefix = "" } = {}) {
    if (!this.sessions.has(sessionId)) {
      const err = new Error(`No such Experience session: ${sessionId}`); err.code = "SESSION_NOT_FOUND"; throw err;
    }
    const log = this._eventLogs.get(sessionId) || { seq: 0, items: [] };
    const items = log.items.filter((e) => e.seq > sinceSeq && (!prefix || e.event.startsWith(prefix))).slice(-Math.max(1, Math.min(500, limit)));
    return { sessionId, events: items, lastSeq: log.seq, dropped: Math.max(0, log.seq - log.items.length) };
  }

  /** Subscribe to Experience-pushed events (runtime.ready, entity.*, etc.). Returns an unsubscribe function. */
  onEvent(callback) {
    this._eventSubscribers.add(callback);
    return () => this._eventSubscribers.delete(callback);
  }

  _handleInvokeResponse(msg) {
    const pending = this._pendingInvokes.get(msg?.correlationId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this._pendingInvokes.delete(msg.correlationId);
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      const err = new Error(msg.error?.message || "Experience runtime error");
      err.code = msg.error?.code || "RUNTIME_ERROR";
      pending.reject(err);
    }
  }

  _handleEvent(envelope) {
    if (!envelope || typeof envelope.event !== "string" || typeof envelope.sessionId !== "string") return;
    const session = this.sessions.get(envelope.sessionId);
    if (!session) return;
    if (envelope.entrypoint && envelope.entrypoint !== session.entrypoint) return;
    if (envelope.runtimeGeneration !== undefined && Number(envelope.runtimeGeneration) !== session.runtimeGeneration) return;
    if (envelope.event === "runtime.ready") session.status = "READY";
    if (envelope.event === "runtime.error") session.status = "ERROR";
    if (envelope.event === "runtime.stopped") session.status = "STOPPED";
    this._surfaceHandles?.get(session.id)?.update({ readinessPhase: session.status.toLowerCase() });
    const eventOut = { sessionId: session.id, project: session.project, entrypoint: session.entrypoint, runtimeGeneration: session.runtimeGeneration, event: envelope.event, payload: envelope.payload ?? null, at: Date.now() };
    // Bounded per-session event log so an agent can learn what the USER did (interaction.*, comic.*, game events...)
    // by polling `getEvents`, and a push topic for live subscribers. Without this an interaction was invisible to agents.
    const log = this._eventLogs.get(session.id) || (this._eventLogs.set(session.id, { seq: 0, items: [] }), this._eventLogs.get(session.id));
    eventOut.seq = ++log.seq;
    log.items.push(eventOut);
    if (log.items.length > EVENT_LOG_MAX) log.items.splice(0, log.items.length - EVENT_LOG_MAX);
    try { this.appServer?.io?.emit("experience:event-out", eventOut); } catch { /* push is best-effort */ }
    for (const callback of this._eventSubscribers) {
      try {
        callback(eventOut);
      } catch (error) {
        this.log?.warn?.(`ExperienceRuntimeService event subscriber threw: ${error.message}`);
      }
    }
  }
}
