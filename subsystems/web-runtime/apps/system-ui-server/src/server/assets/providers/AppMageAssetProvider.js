// Asset Engine provider: "AppMageAssetProvider" -- federated multi-source
// 3D asset search/resolve via OSPortal's public AssetSearch surface
// (`/public/asset-search/...`, PublicHttpService.js on the OSPortal side --
// see project/docs/architecture/research/experience-runtime-bridge-codex-
// interface.md and the asset-federation research pass this implements).
//
// Same duck-typed provider contract every other Asset Engine provider
// already uses (BuiltInSeedProvider/PolyHavenProvider): { id, search(query),
// describe(sourceId), resolve(sourceId) }. AssetEngineService itself needs
// ZERO changes beyond registering an instance of this class -- the
// provider-neutral architecture already fully supports this.
//
// TRANSPORT: the same public, unauthenticated OSPortal REST model already
// proven by App Center/Subsystem discovery (OSPortalPublicClient.js) --
// deliberately NOT the machine-JWT/agentToken path (OSSupernet's own
// concern) and NOT a new RPC surface. A fresh, unenrolled machine with no
// logged-in OSPortal account can search/resolve assets the same way it
// already fetches the App Center catalog today.
//
// ACQUISITION: this class NEVER downloads asset bytes itself. `resolve()`
// returns exactly the same {downloadUrl, downloadSize?, suggestedFileName?,
// providerMd5?} shape PolyHavenProvider.resolve() already returns --
// AssetEngineService.download() routes it through the existing OS
// DownloadManager completely unmodified. Whether that URL points directly
// at an upstream provider (unauthenticated/redistribution-unclear sources)
// or at OSPortal's own R2-backed cache (once genuinely cacheable/
// redistributable sources are proxied there) is an OSPortal-side policy
// decision (`acquisitionPolicy`) -- this provider is agnostic to which.
export class AppMageAssetProvider {
  static id = "appmage-search";
  get id() { return AppMageAssetProvider.id; }

  constructor({ client } = {}) {
    if (!client) throw new TypeError("AppMageAssetProvider requires an OSPortalPublicClient");
    this._client = client;
  }

  /** Never throws -- a federated search source that's temporarily unreachable degrades to zero results, exactly like PolyHavenProvider.search()'s own precedent, so one flaky provider never breaks AssetEngineService.search()'s Promise.all fan-out for every other provider. */
  async search(query = {}) {
    try {
      const params = new URLSearchParams();
      if (query.text) params.set("text", String(query.text));
      if (query.type) params.set("type", String(query.type));
      if (Array.isArray(query.tags) && query.tags.length) params.set("tags", query.tags.join(","));
      if (query.category) params.set("category", String(query.category));
      if (query.license) params.set("license", String(query.license));
      if (query.limit) params.set("limit", String(Math.min(Number(query.limit) || 25, 50)));
      const data = await this._client.getJson(`/public/asset-search/search?${params.toString()}`);
      const results = Array.isArray(data?.results) ? data.results : [];
      return results.map((entry) => this._normalize(entry));
    } catch {
      return [];
    }
  }

  async describe(sourceId) {
    try {
      const data = await this._client.getJson(`/public/asset-search/describe?assetId=${encodeURIComponent(sourceId)}`);
      return data?.asset ? this._normalize(data.asset) : null;
    } catch {
      return null;
    }
  }

  /**
   * Unlike search()/describe(), a resolve() failure is NOT swallowed here --
   * AssetEngineService.download() needs a real thrown error to mark the
   * asset "failed" and surface a structured RESOLVE_FAILED to the caller.
   *
   * 30s timeout (vs. the client's normal 6s default): a model asset's
   * resolve can involve OSPortal genuinely fetching+packing a multi-file
   * glTF on a cold cache (see OSPortalPublicClient.getJson()'s own
   * comment) -- a real, occasionally slow, one-time cost, not a hung
   * request. Every LATER resolve of the same asset hits OSPortal's own
   * cache and returns fast; this timeout only needs to cover the first.
   */
  async resolve(sourceId) {
    const data = await this._client.getJson(`/public/asset-search/resolve?assetId=${encodeURIComponent(sourceId)}`, { timeoutMs: 30_000 });
    if (!data?.downloadUrl) return null;
    return {
      downloadUrl: data.downloadUrl,
      downloadSize: data.downloadSize ?? null,
      suggestedFileName: data.suggestedFileName || null,
      providerMd5: data.contentHash || null,
    };
  }

  /**
   * OSPortal already returns entries normalized to this exact Asset shape
   * (server-side federation is the whole point -- AppMageOS never needs
   * per-upstream-provider normalization logic of its own for these).
   * Re-namespaces `id`/`source` under THIS provider's id so a federated
   * asset (e.g. originally from Poly Haven, via OSPortal) is addressed as
   * "appmage-search:<opaque-id>", never colliding with AppMageOS's own
   * direct PolyHavenProvider entries for the same underlying content.
   *
   * BUG FIXED LIVE (2026-09-16): `sourceId` here MUST be OSPortal's own
   * already-namespaced `entry.id` (e.g. "polyhaven:Barrel_01"), not the
   * raw upstream-only `entry.sourceId` ("Barrel_01") -- describe()/resolve()
   * pass this straight back to OSPortal's `/public/asset-search/...`
   * endpoints, which need the "<upstreamSource>:<upstreamSourceId>" form
   * to route to the correct provider adapter server-side. Using the raw
   * sourceId 404'd every resolve() call for a federated asset (confirmed
   * live against a real local OSPortal instance) -- AssetEngineService's
   * download() surfaced it correctly as a structured RESOLVE_FAILED,
   * exactly as designed, which is how this was caught.
   */
  _normalize(entry) {
    return {
      ...entry,
      id: `${AppMageAssetProvider.id}:${entry.id}`,
      source: AppMageAssetProvider.id,
      sourceId: entry.id,
      provenance: { ...(entry.provenance || {}), provider: AppMageAssetProvider.id, upstreamSource: entry.provenance?.provider || entry.source || null },
    };
  }
}
