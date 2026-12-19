// AppMage Experience SDK -- AssetSet (Asset Engine v1, item 12; extended
// 2026-09-16 "agent-operable failures" pass).
//
// The project-facing abstraction over logical asset requirements. It
// declares what's needed, tracks readiness, and exposes the loaded runtime
// resource -- it is NOT a cache or catalog. Discovery/download/provenance
// live entirely in the OS-level Asset Engine (AssetEngineService, a
// separate process from this sandboxed Experience WebView); this class's
// only job is the round trip:
//
//   assets.require(logicalId, spec)
//     -> render a primitive placeholder immediately (caller-supplied)
//     -> emit "asset.requested" outward (via the same generic runtime.emit
//        channel module.reload.* already uses -- no new native code)
//     -> OS AssetEngineService resolves/downloads/caches, then pushes
//        "asset.notifyReady" back in as a normal Runtime Bridge request
//        (see experience-runtime.html's dispatcher)
//     -> the registered onReady callback swaps the placeholder for the
//        real resource; ctx.scheduler.invalidate() is called automatically
//
// HARD INVARIANT (2026-09-16, "agent flying blind" pass): no requirement
// may remain in a non-terminal status forever. Every requirement reaches
// "ready" or "failed" -- "failed" always carries a structured
// {code, message, stage, recoverable, retryable} error, queryable via
// `assets.get(logicalId)` and aggregated into `runtime.getErrors()` (see
// experience-context.js's recordError()). A requirement that stalls
// (server never responds, download hangs, the notification is lost)
// times out into "failed" rather than staying "requested"/"downloading"
// silently -- this is the exact failure mode that let a real bug (the
// asset.notifyReady LOADING-status race) hide for an entire debugging
// session with nothing queryable telling an agent anything was wrong.
const TERMINAL_STATUSES = new Set(["ready", "failed"]);
const DEFAULT_TIMEOUT_MS = 30_000;

class AssetSet {
  constructor(ctx) {
    this._ctx = ctx;
    this._requirements = new Map(); // logicalId -> requirement record
    this._credits = new Map(); // contentHash -> credit entry (see _recordCredit)
  }

  /**
   * Declares a logical asset requirement. `onReady(resolved)` is called
   * once (at most) when the OS Asset Engine resolves something -- `resolved`
   * is `{ localPath, contentHash, metadata }`. Returns the requirement
   * record immediately (status "requested") so callers can render a
   * placeholder without waiting.
   *
   * `timeoutMs` (default 30s, `0` disables): if no terminal notification
   * arrives in time, the requirement fails with `{code:"TIMEOUT"}` rather
   * than staying pending forever -- covers both a genuinely slow/hung
   * server-side resolve+download AND a notification that never arrives at
   * all (lost message, a bug in the delivery path).
   */
  require(logicalId, spec = {}, { onReady = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const existing = this._requirements.get(logicalId);
    if (existing) return existing;
    const requirement = {
      logicalId, spec, status: "requested", onReady,
      resolvedRef: null, modelResult: null, error: null,
      createdAt: Date.now(), updatedAt: Date.now(),
      _managedExternally: false, _timeoutHandle: null,
    };
    this._requirements.set(logicalId, requirement);
    this._ctx.emitEvent("asset.requested", { logicalId, spec });
    this._armTimeout(requirement, timeoutMs, "requested");
    return requirement;
  }

  /**
   * Generic real-model loading, folded into the SAME requirement lifecycle
   * `require()` uses -- so a caller gets one status/error surface
   * ("requested" -> "downloading" -> "loading_model" -> "ready"/"failed")
   * instead of needing to hand-wire loadModel()/attachModel() and its own
   * error handling per call site (which is exactly what let a real load
   * failure end up unqueryable, jammed into a fixed-width 3D label -- see
   * respiratory-system.js's git history for the entrypoint that first hit
   * this). `entity` is the placeholder Entity whose mesh gets replaced in
   * place via `entity.attachModel()` once the model loads.
   */
  requireModel(logicalId, spec, entity, { targetSize = null, preserveTransform = true, pluginExtension = ".glb", timeoutMs = DEFAULT_TIMEOUT_MS, modelTimeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const requirement = this.require(logicalId, spec, {
      timeoutMs,
      onReady: async (resolved) => {
        if (entity.destroyed) {
          this._fail(requirement, { code: "ENTITY_DESTROYED", message: `Entity "${entity.id}" was destroyed before its model finished loading`, stage: "mesh_attach", recoverable: false, retryable: false });
          return;
        }
        requirement.status = "loading_model";
        requirement.updatedAt = Date.now();
        this._ctx.emitEvent("model.loading", { logicalId, entityId: entity.id });
        this._notifyLocal(requirement);
        this._armTimeout(requirement, modelTimeoutMs, "loading_model");
        try {
          const container = await this.loadModel(resolved.localPath, { pluginExtension });
          clearTimeout(requirement._timeoutHandle);
          if (entity.destroyed) {
            this._fail(requirement, { code: "ENTITY_DESTROYED", message: `Entity "${entity.id}" was destroyed while its model was loading`, stage: "mesh_attach", recoverable: false, retryable: false });
            return;
          }
          const attachResult = entity.attachModel(container, { babylon: this._ctx.babylon, targetSize, preserveTransform, metadata: resolved.metadata });
          if (!attachResult.ok) {
            this._fail(requirement, { code: "MESH_ATTACH_FAILED", message: `attachModel failed: ${attachResult.reason}`, stage: "mesh_attach", recoverable: true, retryable: false });
            return;
          }
          requirement.modelResult = attachResult;
          requirement.status = "ready";
          requirement.updatedAt = Date.now();
          this._ctx.emitEvent("model.ready", { logicalId, entityId: entity.id, boundingBox: attachResult.boundingBox });
          this._notifyLocal(requirement);
        } catch (err) {
          this._fail(requirement, { code: err.code || "MODEL_LOAD_FAILED", message: err.message, stage: err.stage || "model_fetch", recoverable: true, retryable: true });
        }
        this._ctx.scheduler.invalidate();
      },
    });
    requirement._managedExternally = true; // _onAssetReady must not auto-complete this to "ready" -- the onReady wrapper above owns every transition past "downloading"
    return requirement;
  }

  _armTimeout(requirement, timeoutMs, stage) {
    clearTimeout(requirement._timeoutHandle);
    if (!timeoutMs) return;
    requirement._timeoutHandle = setTimeout(() => {
      if (TERMINAL_STATUSES.has(requirement.status)) return;
      this._fail(requirement, {
        code: "TIMEOUT",
        message: `Asset "${requirement.logicalId}" did not complete stage "${stage}" within ${timeoutMs}ms`,
        stage,
        recoverable: true,
        retryable: true,
      });
    }, timeoutMs);
  }

  _fail(requirement, error) {
    if (TERMINAL_STATUSES.has(requirement.status)) return; // already terminal -- never double-report (e.g. a timeout racing a late real response)
    clearTimeout(requirement._timeoutHandle);
    requirement.status = "failed";
    requirement.error = { ...error, at: Date.now() };
    requirement.updatedAt = Date.now();
    this._ctx.recordError?.({ ...requirement.error, operation: "asset", assetId: requirement.logicalId });
    this._ctx.emitEvent("asset.failed", { logicalId: requirement.logicalId, error: requirement.error });
    this._notifyLocal(requirement);
    this._ctx.scheduler.invalidate();
  }

  /** Same-page pub/sub (distinct from emitEvent()'s outbound-to-native push) -- lets a project's OWN code (e.g. an entrypoint updating a status label) react to a requirement's status changing without a native round trip. Mirrors the existing ctx.events precedent (sdk/entry-point.js's entrypointLoaded/entrypointChanged). */
  _notifyLocal(requirement) {
    this._ctx.events.dispatchEvent(new CustomEvent("assetStatusChanged", {
      detail: { logicalId: requirement.logicalId, status: requirement.status, error: requirement.error, resolvedRef: requirement.resolvedRef },
    }));
  }

  get(logicalId) {
    return this._requirements.get(logicalId) || null;
  }

  list() {
    return [...this._requirements.values()].map((r) => ({ logicalId: r.logicalId, status: r.status, resolvedRef: r.resolvedRef, error: r.error }));
  }

  /**
   * Generic real-model loading: the normal Babylon asset-container path
   * (SceneLoader.LoadAssetContainerAsync), nothing custom. Takes a
   * FILESYSTEM path (typically `resolved.localPath` from a `require()`
   * onReady callback -- the OS Asset Engine's own local content-addressed
   * cache, already downloaded via the existing DownloadManager path) and
   * an explicit `pluginExtension` (default ".glb") since cached objects
   * are stored as `objects/sha256/<hash>` with NO file extension --
   * Babylon's loader picks its plugin by extension unless told otherwise,
   * so this is required, not cosmetic.
   *
   * Format-agnostic in principle (whatever loader plugins this bundle has
   * registered -- currently glTF/GLB only, see build-tools/entry.js's own
   * header for why); has ZERO knowledge of what the model IS (anatomy,
   * furniture, a vehicle) -- that only ever lives in the caller's own
   * `spec`/`metadata`, never here.
   *
   * IMPORTANT (real bug found live, 2026-09-16): `localPath` is NOT loaded
   * via a `file://` URL. This page is served over http(s), and WebKit
   * unconditionally blocks a `file://` fetch from an http(s) page --
   * confirmed live with a plain fetch(), not just Babylon's internal
   * loader ("Error status: 0", no further detail). Instead, `localPath`
   * (always `.../assets/objects/sha256/<hash>`, per AssetEngineService.
   * js's own OBJECTS_ROOT) is rewritten to this SAME origin's
   * `/experience-asset-cache/<hash>` route (GatewayServer.js's
   * `experienceAssetCache`, an ordinary same-pattern AssetServer root).
   *
   * Prefer `requireModel()` over calling this directly -- it gives you the
   * full tracked status/error lifecycle for free. Call this directly only
   * when you need the raw AssetContainer without AssetSet's own
   * requirement-tracking (e.g. loading a second, non-primary model for an
   * already-ready entity).
   */
  async loadModel(localPath, { pluginExtension = ".glb" } = {}) {
    const { SceneLoader } = this._ctx.babylon;
    const hash = String(localPath).split("/").pop();
    const url = `/experience-asset-cache/${hash}`;
    try {
      const container = await SceneLoader.LoadAssetContainerAsync("", url, this._ctx.scene, undefined, pluginExtension);
      // Real bug found live (2026-09-16), root-caused via the Babylon.js
      // forum (confirmed independently against this repo's own code: zero
      // prior occurrences of addAllToScene/addToScene anywhere in sdk/):
      // LoadAssetContainerAsync loads every mesh/material/etc. into a
      // STANDALONE AssetContainer, disconnected from the live scene's
      // render/active-mesh lists -- the loaded objects are fully real and
      // correctly constructed (which is exactly why every diagnostic this
      // session added -- position, scaling, vertex counts, material
      // properties, bounding boxes -- kept reading back correct) but the
      // renderer never iterates them because they were never actually
      // added to the scene. `addAllToScene()` is the documented,
      // required call to finish the transfer; skipping it is the "loads
      // fine, every property checks out, renders as nothing" failure mode
      // this session chased for hours.
      container.addAllToScene();
      return container;
    } catch (err) {
      const wrapped = new Error(`AssetSet.loadModel: failed to load "${localPath}" (via ${url}) as ${pluginExtension}: ${err.message}`);
      wrapped.cause = err;
      wrapped.code = "MODEL_LOAD_FAILED";
      wrapped.stage = "model_fetch";
      throw wrapped;
    }
  }

  /** Called by the runtime dispatcher's "asset.progress" case -- server-pushed intermediate stage updates (e.g. "downloading" once a candidate is chosen). Not part of the project-facing API. */
  _onAssetProgress({ logicalId, status }) {
    const requirement = this._requirements.get(logicalId);
    if (!requirement || TERMINAL_STATUSES.has(requirement.status)) return;
    if (requirement._managedExternally && requirement.status === "loading_model") return; // requireModel() has already moved past the server-side stages -- a late/stale progress push must not move it backward
    requirement.status = status;
    requirement.updatedAt = Date.now();
    this._ctx.emitEvent(`asset.${status}`, { logicalId });
    this._notifyLocal(requirement);
  }

  /** Called by the runtime dispatcher's "asset.notifyReady" case -- not part of the project-facing API. */
  _onAssetReady({ logicalId, ok, localPath, contentHash, metadata, error }) {
    const requirement = this._requirements.get(logicalId);
    if (!requirement || TERMINAL_STATUSES.has(requirement.status)) return; // stale/unknown/already-timed-out -- ignore, don't throw or double-report
    if (!ok) {
      const structured = error && typeof error === "object" ? error : { code: "RESOLVE_FAILED", message: String(error || "unknown error"), stage: "resolve" };
      this._fail(requirement, { recoverable: true, retryable: true, ...structured });
      return;
    }
    clearTimeout(requirement._timeoutHandle);
    requirement.resolvedRef = { localPath, contentHash, metadata };
    requirement.updatedAt = Date.now();
    this._recordCredit(logicalId, contentHash, metadata);
    this._ctx.emitEvent("asset.ready", { logicalId, resolvedRef: requirement.resolvedRef });
    if (!requirement._managedExternally) requirement.status = "ready"; // requireModel()'s onReady wrapper owns every transition past this point for a model-backed requirement
    try {
      requirement.onReady?.(requirement.resolvedRef);
    } finally {
      if (!requirement._managedExternally) this._notifyLocal(requirement);
      this._ctx.scheduler.invalidate();
    }
  }

  // ---- automatic attribution (completion bar U3) ----------------------
  // Every resolved asset's licence/credit is registered here with no project
  // code involved, and any credit the licence requires is shown on screen in
  // a non-interactive strip. CC0/public-domain assets are recorded (so
  // runtime.getCredits is complete) but not displayed.
  _recordCredit(logicalId, contentHash, metadata) {
    if (!metadata) return;
    const key = contentHash || metadata.id || logicalId;
    const license = String(metadata.license || "");
    const entry = {
      key, logicalId, assetId: metadata.id || null, name: metadata.name || null,
      provider: metadata.provider || metadata.source || null, sourceUrl: metadata.sourceUrl || null,
      license: license || null, licenseUrl: metadata.licenseUrl || null, attribution: metadata.attribution || null,
      required: !!metadata.attribution || (license !== "" && !/^(cc0|public.?domain|pd)/i.test(license)),
    };
    this._credits.set(key, entry);
    this._renderCredits();
  }

  getCredits() {
    return [...this._credits.values()];
  }

  _renderCredits() {
    const shown = this.getCredits().filter((c) => c.required);
    let el = document.getElementById("appmage-credits");
    if (!shown.length) { el?.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "appmage-credits";
      el.style.cssText = "position:fixed;left:8px;bottom:6px;max-width:60vw;font:11px/1.35 system-ui,sans-serif;color:#fff;text-shadow:0 0 3px #000,0 0 3px #000;pointer-events:none;user-select:none;z-index:2147483000;";
      document.body.appendChild(el);
    }
    // One line per distinct credit (twelve organ models from the same atlas are ONE credit, "N models"), not one per asset.
    const lines = new Map();
    for (const c of shown) { const text = c.attribution || [c.name, c.provider, c.license].filter(Boolean).join(" - "); lines.set(text, (lines.get(text) || 0) + 1); }
    el.textContent = [...lines].map(([text, n]) => (n > 1 ? `${text} (${n} models)` : text)).join(" | ");
  }

  /** Deterministic disposal -- drops requirement bookkeeping (and any pending timeout) -- does NOT touch the shared disk cache (that's the OS Asset Engine's, and other projects/sessions may still reference it). */
  dispose() {
    for (const requirement of this._requirements.values()) clearTimeout(requirement._timeoutHandle);
    this._requirements.clear();
    this._credits.clear();
    document.getElementById("appmage-credits")?.remove();
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.AssetSet = AssetSet;
