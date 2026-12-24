import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * Stable RPC facade for the Experience Runtime Bridge (Phase 1B). This is
 * the interface documented for agent integration -- every method is
 * a structured request/response, no arbitrary script ever crosses this
 * boundary. See ExperienceRuntimeService.js for the transport implementation
 * and project/docs/architecture/research/
 * experience-host-shared-shell-hosting-model.md for the architecture this
 * sits on.
 */
export default class ExperienceRuntimeRpc extends BaseRpc {
  static agentScope = "global";
  static ownerApps = [];
  async service() { return this.appServer.getService("ExperienceRuntimeService"); }

  async envelope(operation, callback) {
    try {
      return { schemaVersion: 1, ok: true, operation, data: await callback() };
    } catch (error) {
      return {
        schemaVersion: 1,
        ok: false,
        operation,
        error: { code: error.code || "EXPERIENCE_RUNTIME_ERROR", message: error.message },
      };
    }
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Ensure the user-editable default Experience project exists (cloning the immutable factory template on first use only) and return its path/provenance. Never overwrites an existing editable copy.",
    schema: z.object({}).optional(),
  })
  ensureDefaultProject() {
    return this.envelope("experience.ensureDefaultProject", async () => (await this.service()).ensureDefaultProject());
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Static, pre-session discovery: SDK/module-ABI version, the reusable library's systems/controllers/prefabs, supported surface/input modes, quality profiles, and Asset Engine providers. Lets a caller plan what to build before creating a session (which allocates a real WebProcess/native window).",
    schema: z.object({}).optional(),
  })
  getCapabilities() {
    return this.envelope("experience.getCapabilities", async () => (await this.service()).getCapabilities());
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    everyday: true, intents: ["what experiences can I open", "list the experiences", "which 3D experiences are there"],
    description: "List the experiences a person can open (the Experience Center's showcases: solar system, human anatomy, space flight, racing, detective comic, water cycle, atom...). Without project it lists the person's own default project. Each entrypoint has discovery metadata (title/description/tags/category) and each one's resolved presentation (the surfaceMode createSession would pick by default if not overridden). Read-only, no session required -- item 6/8's 'pick the right entrypoint from metadata' primitive.",
    schema: z.object({ project: z.string().min(1).max(1000).optional() }).optional(),
  })
  listEntryPoints({ project } = {}) {
    return this.envelope("experience.listEntryPoints", async () => (await this.service()).listEntryPoints({ project }));
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Read what the running Experience has pushed, in order: lifecycle events plus whatever the project emits (`interaction.select`/`interaction.hover` from the selection helper, `comic.*`, game events...). This is how an agent learns what the USER did. Poll cheaply with `sinceSeq` (pass the previous `lastSeq`); filter with `prefix` (e.g. \"interaction.\"). Bounded to the last 500 events per session.",
    schema: z.object({
      sessionId: z.string().min(1).max(200),
      sinceSeq: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      prefix: z.string().max(100).optional(),
    }),
  })
  getEvents({ sessionId, sinceSeq, limit, prefix }) {
    return this.envelope("experience.getEvents", async () => (await this.service()).getEvents({ sessionId, sinceSeq, limit, prefix }));
  }

  @rpcMethod({ permission: "system-only",
    everyday: true, intents: ["show me the solar system", "open an experience", "start the human anatomy experience", "now take me to the solar system", "switch to another experience"],
    description: "Open an experience (start a session on one entrypoint, e.g. entrypoint \"solar-system\"; see listEntryPoints). Without project it opens from the person's own default project. One runs at a time: opening another replaces the running one (closed for you, listed in replaced); no destroySession needed.",
    schema: z.object({
      project: z.string().min(1).max(1000).optional(),
      entrypoint: z.string().min(1).max(200).optional(),
      surfaceMode: z.enum(["overlay", "bounded", "window", "presentation", "fullscreen"]).optional(),
      qualityProfile: z.enum(["LOW", "BALANCED", "HIGH", "CINEMATIC"]).optional(),
    }),
  })
  createSession({ project, entrypoint, surfaceMode, qualityProfile }) {
    return this.envelope("experience.createSession", async () =>
      (await this.service()).createSession({ project, entrypoint, surfaceMode, qualityProfile }));
  }

  // local-write: it reads or changes the experience on this screen (invoke, set, reloadModule); nothing leaves the
  // machine. Undeclared, the Auto reviewer classed a live reload as outward and stopped for the person (2026-12-09).
  @rpcMethod({ destinations: { params: "fetch" }, permission: "system-only", risk: "local-write",
    description: "Send a structured Runtime Bridge request (runtime.getStatus/listEntities/invoke/set/reloadModule/etc.) to an active Experience session and await its response.",
    schema: z.object({
      sessionId: z.string().min(1).max(200).optional().describe("Leave out for the running experience (one runs at a time)"),
      operation: z.string().min(1).max(200),
      params: z.record(z.unknown()).optional(),
      timeoutMs: z.number().int().positive().max(60000).optional(),
    }),
  })
  sendRequest({ sessionId, operation, params, timeoutMs }) {
    return this.envelope("experience.sendRequest", async () =>
      (await this.service()).sendRequest(sessionId, operation, params, timeoutMs));
  }

  @rpcMethod({ permission: "system-only", everyday: true, intents: ["close the experience", "stop the experience"], description: "Close an experience: destroy its session and tear down its WebProcess (listSessions gives the id; leave it out to close the running one).", schema: z.object({ sessionId: z.string().min(1).max(200).optional() }).optional() })
  destroySession({ sessionId } = {}) {
    return this.envelope("experience.destroySession", async () => (await this.service()).destroySession(sessionId));
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get one Experience session's descriptor and lifecycle status.", schema: z.object({ sessionId: z.string().min(1).max(200) }) })
  getSession({ sessionId }) {
    return this.envelope("experience.getSession", async () => (await this.service()).getSession(sessionId));
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List all known Experience sessions.", schema: z.object({}).optional() })
  listSessions() {
    return this.envelope("experience.listSessions", async () => (await this.service()).listSessions());
  }
}
