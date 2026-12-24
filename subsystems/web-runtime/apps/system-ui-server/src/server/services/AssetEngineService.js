// AssetEngineService -- OS-level Asset Engine v1 (environment-host-asset-
// engine.md items 5-14). Provider-neutral: no Experience/Babylon code here,
// and no project ever learns which provider an asset came from. Owns
// discovery (providers), the content-addressed shared cache, the SQLite
// index, and routes every network fetch through the EXISTING Download
// Manager (LocalModelDownloadService's exact proven pattern) -- this file
// implements zero HTTP download logic of its own.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BaseService, SharedStores } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AssetIndexDatabase } from "../assets/AssetIndexDatabase.js";
import { BuiltInSeedProvider } from "../assets/providers/BuiltInSeedProvider.js";
import { AppMageAssetProvider } from "../assets/providers/AppMageAssetProvider.js";
import { OSPortalPublicClient } from "../assets/OSPortalPublicClient.js";
import { assertInternetForDownload } from "../assets/NetworkGate.js";
import { createDefaultRoot1Client } from "../ai/LocalModelDownloadService.js";
import { pollUntilTerminal, failureCode, DownloadFailedError, NETWORK_UNAVAILABLE } from "../helpers/download-job.js";

const sharedStores = new SharedStores();
const DOWNLOAD_STAGING = "/var/cache/appmage/downloads/assets";

/**
 * Splits "<providerId>:<sourceId>" on the FIRST colon only. Fixed
 * 2026-09-16: a federated asset's own sourceId can itself contain a colon
 * (e.g. "appmage-search:polyhaven:SchoolChair_01", where AppMageAssetProvider's
 * sourceId is OSPortal's own "polyhaven:SchoolChair_01" addressable id --
 * see AppMageAssetProvider.js's _normalize() fix). The previous
 * `String(assetId).split(":")` array-destructure silently discarded
 * everything after the second colon, so resolve()/download() sent a
 * truncated sourceId ("polyhaven") to the provider -- caught live via a
 * real 502 from OSPortal's resolve route.
 */
function splitAssetId(assetId) {
  const str = String(assetId);
  const idx = str.indexOf(":");
  if (idx === -1) return { source: str, sourceId: str };
  return { source: str.slice(0, idx), sourceId: str.slice(idx + 1) };
}

function indexDbPath() {
  const home = process.env.HOME || os.homedir();
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "appmage", "assets", "index.db");
}

async function hashFile(filePath) {
  const hash = createHash("sha256");
  const data = await fs.readFile(filePath);
  hash.update(data);
  return hash.digest("hex");
}

// Inline providers (the built-in seed set) materialize content in-process and never need the network.
function resolvedIsInline(provider) { return provider?.id === "seed"; }

export default class AssetEngineService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.index = new AssetIndexDatabase(config.indexDbPath || indexDbPath());
    // AppMageAssetProvider (federated search via OSPortal, 2026-09-16 asset
    // federation pass) needs `appServer` to resolve the portal URL through
    // OSSupernet -- constructed here, not module-level, so it shares the
    // same config-injection escape hatch (`config.providers`) every other
    // provider/test in this file already uses.
    // Real bug found live (2026-09-16): a direct client-side PolyHavenProvider
    // used to sit alongside AppMageAssetProvider here, both exposing the
    // SAME upstream Poly Haven catalog under similar-looking asset ids --
    // and the direct one had no way to turn a model's multi-file glTF
    // (JSON + .bin + textures, no single downloadable file) into something
    // loadable, so it silently handed back a texture instead (confirmed
    // live: Babylon's glTF loader rejected it with "Unexpected magic").
    // OSPortal's own PolyHavenAdapter (reached through AppMageAssetProvider
    // below) is the one place that actually knows how to pack a multi-file
    // glTF into a real .glb (via gltf-pipeline) -- removed the direct
    // provider entirely rather than patch it to defer to the other one;
    // OSPortal is the single authoritative federated asset source now,
    // per project/docs/architecture/specs/environment-host-asset-engine.md's
    // updated provider section.
    this.providers = config.providers || [
      new BuiltInSeedProvider(),
      new AppMageAssetProvider({ client: new OSPortalPublicClient({ appServer }) }),
    ];
    this._providerById = new Map(this.providers.map((p) => [p.id, p]));
    this._root1Client = config.root1Client || null;
    this._pendingDownloads = new Map(); // jobId -> {promise}
    this._downloadStatus = new Map(); // assetId -> latest job status snapshot
  }

  async initialize() {
    await this.index.init();
    // Event glue (item 12/17's full round trip): a running Experience's
    // AssetSet.require() emits "asset.requested" as a normal runtime.emit
    // event -- reuses the EXACT transport already proven for module.reload.*
    // events, zero new native/bridge code. This service is the one and only
    // subscriber that turns that into real work and pushes the answer back.
    const experienceRuntime = await this.appServer.getService("ExperienceRuntimeService").catch(() => null);
    if (experienceRuntime) {
      experienceRuntime.onEvent((event) => {
        if (event.event === "asset.requested") this._handleAssetRequested(event).catch((err) => {
          this.log?.warn?.(`AssetEngineService: asset.requested handling failed: ${err.message}`);
        });
      });
      this._experienceRuntime = experienceRuntime;
    }
  }

  async _root1() {
    if (!this._root1Client) this._root1Client = await createDefaultRoot1Client();
    return this._root1Client;
  }

  // ---- discovery -------------------------------------------------------

  async search(query = {}) {
    const cached = query.cachedOnly ? await this.index.search(query) : [];
    if (query.cachedOnly) return cached;
    const results = await Promise.all(this.providers.map((p) => p.search(query).catch(() => [])));
    const merged = results.flat();
    for (const asset of merged) {
      const existing = await this.index.getById(asset.id);
      await this.index.upsert({ ...asset, localStatus: existing?.localStatus || "not_cached", contentHash: existing?.contentHash || null, localObjectId: existing?.localObjectId || null });
    }
    return this.index.search(query);
  }

  async describe(assetId) {
    return this.index.getById(assetId);
  }

  async getMetadata(assetId) {
    return this.index.getById(assetId);
  }

  async getLicense(assetId) {
    const asset = await this.index.getById(assetId);
    if (!asset) return null;
    return {
      license: asset.license, licenseUrl: asset.licenseUrl, attribution: asset.attribution,
      // Added for the asset-federation pass -- null for any provider that
      // hasn't set them (BuiltInSeedProvider, PolyHavenProvider today), a
      // real object for a federated OSPortal result. Never inferred; only
      // ever exactly what the provider that produced this asset declared.
      licensePolicy: asset.licensePolicy ?? null,
      acquisitionPolicy: asset.acquisitionPolicy ?? null,
    };
  }

  async getById(assetId) {
    return this.index.getById(assetId);
  }

  async getByHash(hash) {
    return this.index.getByHash(hash);
  }

  async getCached(query = {}) {
    return this.index.search({ ...query, cachedOnly: true });
  }

  /** Provider-level resolve -- what a download would fetch, without fetching it. */
  async resolve(assetId) {
    const { source, sourceId } = splitAssetId(assetId);
    const provider = this._providerById.get(source);
    if (!provider) { const e = new Error(`Unknown asset source: ${source}`); e.code = "PROVIDER_NOT_FOUND"; throw e; }
    const resolved = await provider.resolve(sourceId);
    if (!resolved) { const e = new Error(`Could not resolve asset: ${assetId}`); e.code = "RESOLVE_FAILED"; throw e; }
    return resolved;
  }

  // ---- validation --------------------------------------------------------

  async validate(assetId) {
    const asset = await this.index.getById(assetId);
    if (!asset) return { ok: false, reason: "not_indexed" };
    if (asset.localStatus !== "cached" || !asset.localObjectId) return { ok: false, reason: "not_cached" };
    if (!await sharedStores.hasAsset(asset.localObjectId)) return { ok: false, reason: "object_missing" };
    const objectPath = sharedStores.assetPath(asset.localObjectId);
    try {
      const actualHash = await hashFile(objectPath);
      return { ok: actualHash === asset.localObjectId, reason: actualHash === asset.localObjectId ? null : "hash_mismatch" };
    } catch {
      return { ok: false, reason: "object_missing" };
    }
  }

  /** v1: normalize/prepare is a passthrough -- no format conversion pipeline exists yet. Kept as a real, separate op so a real implementation can land later without a new RPC surface. */
  async prepare(assetId) {
    const asset = await this.index.getById(assetId);
    if (!asset) { const e = new Error(`Unknown asset: ${assetId}`); e.code = "ASSET_NOT_FOUND"; throw e; }
    return { assetId, prepared: true, objectPath: await sharedStores.hasAsset(asset.localObjectId ?? "") ? sharedStores.assetPath(asset.localObjectId) : null };
  }

  // ---- download / cache --------------------------------------------------

  async _platform() {
    try { return await this.appServer?.getService?.("PlatformCapabilityService"); } catch { return null; }
  }

  async getDownloadStatus(assetId) {
    return this._downloadStatus.get(assetId) || null;
  }

  async cancelDownload(assetId) {
    const status = this._downloadStatus.get(assetId);
    if (!status?.jobId) return { ok: false, reason: "no_active_job" };
    const root1 = await this._root1();
    await root1.cancel(status.jobId);
    return { ok: true };
  }

  /**
   * Downloads (or, for the seed provider, materializes inline content) and
   * content-addresses one asset. Idempotent: if the SAME content hash is
   * already cached (from ANY asset id, ANY project), no network/inline work
   * happens again -- this is the whole point of a shared, content-addressed
   * store (item 7/14's "no redownload" requirement).
   */
  async download(assetId) {
    let asset = await this.index.getById(assetId);
    const { source, sourceId } = splitAssetId(assetId);
    const provider = this._providerById.get(source);
    if (!provider) { const e = new Error(`Unknown asset source: ${source}`); e.code = "PROVIDER_NOT_FOUND"; throw e; }
    if (!asset) {
      const described = await provider.describe(sourceId);
      if (!described) { const e = new Error(`Unknown asset: ${assetId}`); e.code = "ASSET_NOT_FOUND"; throw e; }
      await this.index.upsert({ ...described, localStatus: "not_cached" });
      asset = await this.index.getById(assetId);
    }
    // Something else may stand in the index than in the store: an entry that was not what its name says was removed.
    if (asset.localStatus === "cached" && asset.localObjectId && await sharedStores.hasAsset(asset.localObjectId)) {
      return { assetId, contentHash: asset.localObjectId, localPath: sharedStores.assetPath(asset.localObjectId), alreadyCached: true };
    }

    // Stop BEFORE touching the index or the Download Manager when the machine definitely has no
    // internet: otherwise a doomed job is created, the asset is marked "failed", and the user is
    // shown a failed-transfer toast for something that was never going to work.
    if (!resolvedIsInline(provider)) await assertInternetForDownload(await this._platform());

    await this.index.upsert({ ...asset, localStatus: "downloading" });
    this._downloadStatus.set(assetId, { state: "downloading", percent: null });

    const resolved = await provider.resolve(sourceId);
    if (!resolved) { await this.index.upsert({ ...asset, localStatus: "failed" }); const e = new Error(`Could not resolve ${assetId}`); e.code = "RESOLVE_FAILED"; throw e; }

    let stagedPath;
    try {
      stagedPath = resolved.inline
        ? await this._materializeInline(assetId, resolved)
        : await this._downloadViaDownloadManager(assetId, resolved);

      const contentHash = await hashFile(stagedPath);
      const objectPath = sharedStores.assetPath(contentHash);
      // Every account and the gateway read it, so root stores it, under the hash it reads itself.
      const { alreadyThere } = await (await this._root1()).addSharedAsset(contentHash, stagedPath);
      await fs.unlink(stagedPath).catch(() => {}); // the Download Manager's own copy stays with it

      await this.index.upsert({ ...asset, localStatus: "cached", localObjectId: contentHash, contentHash, downloadSize: resolved.downloadSize ?? asset.downloadSize ?? null });
      this._downloadStatus.set(assetId, { state: "succeeded", percent: 100 });
      return { assetId, contentHash, localPath: objectPath, alreadyCached: alreadyThere };
    } catch (err) {
      await this.index.upsert({ ...asset, localStatus: "failed" });
      this._downloadStatus.set(assetId, { state: "failed", error: err.message });
      throw err;
    }
  }

  async _materializeInline(assetId, resolved) {
    // Deliberately NOT under DOWNLOAD_STAGING (/var/cache/appmage/downloads/...)
    // -- that tree is created/owned by the privileged download-worker
    // (confirmed live: this service, running as the desktop session user,
    // gets EACCES creating it directly). Inline/seed content never touches
    // the Download Manager at all, so it has no business staging there --
    // a plain user-writable temp dir is the correct, and simpler, choice.
    const home = process.env.HOME || os.homedir();
    const stageDir = path.join(process.env.XDG_CACHE_HOME || path.join(home, ".cache"), "appmage", "assets-staging");
    await fs.mkdir(stageDir, { recursive: true });
    const stagedPath = path.join(stageDir, `${assetId.replace(/[^a-zA-Z0-9_.-]/g, "_")}-${randomUUID()}`);
    await fs.writeFile(stagedPath, resolved.inline, "utf8");
    return stagedPath;
  }

  async _downloadViaDownloadManager(assetId, resolved) {
    const root1 = await this._root1();
    const job = await root1.create({
      provider: "http",
      destinationClass: "asset-artifact",
      artifact: `${assetId.replace(":", "/")}/${resolved.suggestedFileName || "asset"}`,
      sources: [resolved.downloadUrl],
      title: assetId,
    });
    if (!job?.ok || !job?.jobId) throw new Error(`DownloadManager.create failed for ${assetId}: ${job?.error || "no jobId returned"}`);
    this._downloadStatus.set(assetId, { state: "downloading", percent: 0, jobId: job.jobId });

    // The shared poll has a deadline (a job that stops changing ends as "stalled").
    // Experiences fail fast instead of waiting for the network (NetworkGate semantics): a worker
    // that could not reach the source is OFFLINE, like the gate's own answer before the start.
    const asAssetError = (failure) => {
      this.log?.warn?.("asset download failed", { assetId, code: failure.code, detail: failure.detail ?? null });
      return Object.assign(failure, { reason: failure.code, code: failure.code === NETWORK_UNAVAILABLE ? "OFFLINE" : "DOWNLOAD_FAILED" });
    };
    let finalRecord;
    try {
      finalRecord = await pollUntilTerminal({ root1, jobId: job.jobId, log: this.log, pollIntervalMs: this._pollIntervalMs ?? 1000,
        ...(this._stallMs ? { stallMs: this._stallMs } : {}),
        onTick: (record) => this._downloadStatus.set(assetId, { state: "downloading", percent: record.progress ?? null, jobId: job.jobId }) });
    } catch (error) {
      throw error instanceof DownloadFailedError ? asAssetError(error) : error;
    }
    if (finalRecord.state !== "succeeded") throw asAssetError(new DownloadFailedError(failureCode(finalRecord), finalRecord.reason ?? null));

    return finalRecord.path || path.join(DOWNLOAD_STAGING, `${assetId.replace(":", "/")}/${resolved.suggestedFileName || "asset"}`);
  }

  // ---- the asset.requested -> asset.notifyReady round trip --------------

  /**
   * Progressive resolution (item 11): built-in seed first (instant, no
   * network), then anything already cached, then a live provider
   * search+download. Whichever tier answers first is what gets pushed back
   * -- a project asking again later (e.g. after a background upgrade) is a
   * future enhancement, not v1's job.
   */
  /**
   * Failure/progress payloads sent back here always carry a structured
   * `{code, stage, recoverable, retryable}` shape (2026-09-16, "agent
   * flying blind" pass) -- AssetSet._onAssetReady()/_onAssetProgress() on
   * the client side read this directly into the requirement's queryable
   * `error` field. `stage` names exactly which real phase failed (search/
   * resolve/download) since "resolving"/"downloading" are not genuinely
   * separately observable server-side today (search+download both happen
   * inside this one method before any callback) -- being honest about
   * that here, rather than fabricating live progress streaming that
   * doesn't exist, while still telling the client SOMETHING is happening
   * via one real progress push once a candidate is chosen.
   */
  async _handleAssetRequested(event) {
    const { sessionId, payload } = event;
    const { logicalId, spec = {} } = payload || {};
    if (!sessionId || !logicalId) return;

    const notifyProgress = (status) => this._experienceRuntime.sendRequest(sessionId, "asset.progress", { logicalId, status }).catch(() => {});
    const notifyFailed = (error) => this._experienceRuntime.sendRequest(sessionId, "asset.notifyReady", { logicalId, ok: false, error }).catch(() => {});

    let candidates;
    try {
      if (typeof spec.assetId === "string" && spec.assetId) {
        // Exact asset requested (e.g. a specific anatomical model): no fuzzy matching. Cached -> use it; otherwise the
        // network gate applies exactly as for a download, and download() resolves the id through its provider.
        const known = await this.index.getById(spec.assetId);
        if (!(known?.localStatus === "cached" && known.localObjectId)) await assertInternetForDownload(await this._platform());
        candidates = [{ id: spec.assetId }];
      } else {
      candidates = await this.providers[0].search(spec).catch(() => []); // seed provider first
      if (candidates.length === 0) {
        const cached = await this.index.search({ ...spec, cachedOnly: true });
        if (cached.length === 0) await assertInternetForDownload(await this._platform()); // live search + download both need the network
        candidates = cached.length ? cached : await this.search(spec);
      }
      }
    } catch (err) {
      const offline = err.code === "OFFLINE";
      await notifyFailed({ code: offline ? "OFFLINE" : "SEARCH_FAILED", message: err.message, stage: offline ? "network" : "search", recoverable: true, retryable: true, ...(offline ? { details: err.details } : {}) });
      return;
    }

    const chosen = candidates[0];
    if (!chosen) {
      await notifyFailed({ code: "NO_MATCHING_ASSET", message: `No asset matched spec ${JSON.stringify(spec)}`, stage: "resolve", recoverable: true, retryable: false });
      return;
    }

    await notifyProgress("downloading");
    try {
      const downloaded = await this.download(chosen.id);
      const metadata = await this.index.getById(chosen.id);
      await this._experienceRuntime.sendRequest(sessionId, "asset.notifyReady", {
        logicalId, ok: true, localPath: downloaded.localPath, contentHash: downloaded.contentHash, metadata,
      });
    } catch (err) {
      const offline = err.code === "OFFLINE";
      await notifyFailed({ code: err.code || "DOWNLOAD_FAILED", message: err.message, stage: offline ? "network" : "download", recoverable: true, retryable: true, details: { assetId: chosen.id, ...(offline ? err.details : {}) } });
    }
  }
}
