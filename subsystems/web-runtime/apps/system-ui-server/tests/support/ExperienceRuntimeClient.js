// ExperienceRuntimeClient -- an ergonomic, transport-agnostic wrapper
// around the REAL stable public Experience operations
// (ExperienceRuntimeRpc / AssetEngineRpc), used by test/support code and
// (later) by whatever wires the actual AppMage agent into this subsystem.
//
// WHAT THIS IS: a typed convenience layer over real RPC calls -- every
// method here maps to exactly one existing, documented operation (see
// project/docs/architecture/research/experience-runtime-bridge-codex-
// interface.md for the authoritative contract this wraps). No operation
// here is invented; nothing here has a Runtime Bridge equivalent that
// doesn't already exist.
//
// WHAT THIS IS NOT (see that same doc's "Architectural clarification"
// section): not a second public agent API, not a planning layer, not an
// Actions replacement, not a discovery catalog, not a live-target
// registry. It does not decide WHAT to build or WHEN to call anything --
// it only makes each individual real call less tedious to issue
// correctly. The generic Actions/contracts layer is the thing that
// will eventually select and sequence these calls; this class exists so
// that layer (and, until it's ready, this repo's own tests) doesn't have
// to hand-construct base64 RPC envelopes to do it.
//
// TRANSPORT: constructor takes any `transport` with `call(method, params)`
// (throws Error w/ `.code` on failure, matching every real RPC error
// shape), `writeFile(remotePath, content)`, and `run(shellCommand)` --
// JustInstanceTransport.js is the one real implementation (talks to a
// live dev instance the same way manual investigation always has), but
// nothing here assumes that specific mechanism.
export class ExperienceRuntimeClient {
  constructor(transport) {
    this._t = transport;
  }

  // ---- Static discovery (no session) ----

  /** SDK/module-ABI version, reusable library, supported surfaces, quality profiles, asset providers -- ExperienceRuntimeRpc.getCapabilities. */
  async discoverExperience() {
    return this._t.call("ExperienceRuntimeRpc.getCapabilities", {});
  }

  // ---- Project operations ----

  /** Clones the factory template into a user-editable project on first use; idempotent after. Returns {path, id, created, provenance}. */
  async ensureProject() {
    return this._t.call("ExperienceRuntimeRpc.ensureDefaultProject", {});
  }

  /** Writes one project file's content to an absolute path (project filesystem editing -- no dedicated RPC for this; it's plain file access, the same as any AppMage project). */
  async writeProjectFile(absolutePath, content) {
    await this._t.writeFile(absolutePath, content);
  }

  async makeProjectDir(absolutePath) {
    await this._t.run(`mkdir -p ${JSON.stringify(absolutePath)}`);
  }

  // ---- Session lifecycle ----

  /** ExperienceRuntimeRpc.createSession. */
  async launch(project, entrypoint, surfaceMode = "bounded", qualityProfile) {
    return this._t.call("ExperienceRuntimeRpc.createSession", { project, entrypoint, surfaceMode, qualityProfile });
  }

  async getSession(sessionId) {
    return this._t.call("ExperienceRuntimeRpc.getSession", { sessionId });
  }

  async listSessions() {
    return this._t.call("ExperienceRuntimeRpc.listSessions", {});
  }

  async destroy(sessionId) {
    return this._t.call("ExperienceRuntimeRpc.destroySession", { sessionId });
  }

  /** What the running Experience has pushed (lifecycle + project events such as interaction.select). Poll with sinceSeq = previous lastSeq. */
  async getEvents(sessionId, { sinceSeq = 0, limit = 100, prefix = "" } = {}) {
    return this._t.call("ExperienceRuntimeRpc.getEvents", { sessionId, sinceSeq, limit, prefix });
  }

  /** Polls getSession until status is READY or ERROR (or a terminal status), or throws on timeout. Returns the final session record. */
  async waitReady(sessionId, { timeoutMs = 10000, intervalMs = 300 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const session = await this.getSession(sessionId);
      if (!session) throw Object.assign(new Error(`Session vanished while waiting: ${sessionId}`), { code: "SESSION_NOT_FOUND" });
      if (session.status === "READY" || session.status === "ERROR") return session;
      if (Date.now() > deadline) throw Object.assign(new Error(`Timed out waiting for session ${sessionId} to become READY (last status: ${session.status})`), { code: "WAIT_READY_TIMEOUT" });
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  // ---- Runtime request (the one generic transport for everything below) ----

  async sendRequest(sessionId, operation, params = {}) {
    return this._t.call("ExperienceRuntimeRpc.sendRequest", { sessionId, operation, params });
  }

  // ---- Inspection convenience (each just sendRequest with a fixed operation) ----

  getStatus(sessionId) { return this.sendRequest(sessionId, "runtime.getStatus"); }
  getWorldState(sessionId) { return this.sendRequest(sessionId, "runtime.getWorldState"); }
  listEntities(sessionId) { return this.sendRequest(sessionId, "runtime.listEntities"); }
  getEntity(sessionId, id) { return this.sendRequest(sessionId, "runtime.getEntity", { id }); }
  listSystems(sessionId) { return this.sendRequest(sessionId, "runtime.listSystems"); }
  getMetrics(sessionId) { return this.sendRequest(sessionId, "runtime.getMetrics"); }
  liveCapabilities(sessionId) { return this.sendRequest(sessionId, "runtime.capabilities"); }
  listCapabilityNames(sessionId) { return this.sendRequest(sessionId, "runtime.getCapabilities"); }

  /** The generic mutation path: calls a project-registered capability. */
  invoke(sessionId, method, args = []) {
    return this.sendRequest(sessionId, "runtime.invoke", { method, args });
  }

  setState(sessionId, key, value) {
    return this.sendRequest(sessionId, "runtime.set", { key, value });
  }

  listReloadableModules(sessionId) {
    return this.sendRequest(sessionId, "runtime.getReloadableModules");
  }

  reload(sessionId, moduleId) {
    return this.sendRequest(sessionId, "runtime.reloadModule", { moduleId });
  }

  setSurface(sessionId, method, args = []) {
    // No bare surface.* Runtime Bridge operation exists (by design -- see
    // this file's header) -- surface control always goes through a
    // project-registered capability the same as any other project
    // behavior. `method` is that capability's name (e.g. "setSurfaceMode").
    return this.invoke(sessionId, method, args);
  }

  // ---- Assets (AssetEngineRpc -- independent of any session) ----

  searchAssets(params) { return this._t.call("AssetEngineRpc.search", params); }
  resolveAsset(assetId) { return this._t.call("AssetEngineRpc.resolve", { assetId }); }
  downloadAsset(assetId) { return this._t.call("AssetEngineRpc.download", { assetId }); }
  getAssetLicense(assetId) { return this._t.call("AssetEngineRpc.getLicense", { assetId }); }
}
