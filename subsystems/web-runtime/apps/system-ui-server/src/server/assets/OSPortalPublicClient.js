// OSPortalPublicClient -- thin shared client for OSPortal's PUBLIC,
// unauthenticated REST surface (the `/public/...` namespace already proven
// by App Center's catalog fetch and Subsystem's manifest fetch -- see
// AppCenterService.fetchCatalogText()/SubsystemService.
// discoverAvailableSubsystems() for the two existing, independently
// hand-rolled implementations of this exact same pattern).
//
// SCOPE (2026-09-16 architecture-boundary decision, repository-grounded
// research pass): AppCenterService/SubsystemService/WallpaperService are
// NOT migrated onto this client in this pass -- they work today and
// changing them adds release risk for no immediate benefit. This class
// exists so the ONE NEW consumer this pass adds (AppMageAssetProvider,
// providers/AppMageAssetProvider.js) doesn't hand-roll a FOURTH copy of
// "resolve portal URL, fetch with a timeout, handle failure cleanly."
// Migrating the three existing ad-hoc implementations onto this is
// deliberately left as later work.
//
// Deliberately NOT modeled on fetchCatalogText()'s disk-cache-with-TTL
// behavior: that exists because App Center's catalog is load-bearing for
// desktop-session startup and must survive a portal outage. Asset search
// is an interactive, on-demand operation -- a transient failure should
// simply surface as "no results this time," not silently serve a
// (possibly very stale) disk cache. Callers needing offline resilience
// (AppMageAssetProvider.search()) catch and degrade to an empty result
// themselves, matching PolyHavenProvider's own established pattern for
// exactly the same reason.
//
// Never puts provider-specific HTTP DOWNLOAD logic here or in any caller --
// this client only ever fetches small JSON metadata responses. The actual
// asset bytes always flow through the existing DownloadManager path (see
// AssetEngineService.download()), never through this client.
const DEFAULT_TIMEOUT_MS = 6_000;

export class OSPortalPublicClient {
  constructor({ appServer, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this._appServer = appServer;
    this._fetch = fetchImpl;
    this._timeoutMs = timeoutMs;
    this._cachedBaseUrl = null;
  }

  async _baseUrl() {
    if (this._cachedBaseUrl) return this._cachedBaseUrl;
    try {
      const supernet = await this._appServer.getService("OSSupernet");
      this._cachedBaseUrl = String(await supernet.getPortalUrl()).replace(/\/$/, "");
    } catch {
      // Same last-resort fallback shape AppCenterService/SubsystemService
      // already use when OSSupernet itself isn't available yet -- never a
      // second, independently-drifting default (see AGENTS.md's
      // "OSPortal URL" rule).
      const { resolveBuildDefaultPortalUrl } = await import("../services/portalUrlDefaults.js");
      this._cachedBaseUrl = String(resolveBuildDefaultPortalUrl()).replace(/\/$/, "");
    }
    return this._cachedBaseUrl;
  }

  /**
   * GET a public JSON endpoint under OSPortal's `/public/...` namespace.
   * `pathAndQuery` starts with "/public/". Throws on any failure (network,
   * non-2xx, non-JSON) -- callers decide how to degrade.
   *
   * `timeoutMs` (optional): overrides this client's own default for this
   * one call. Real need found live (2026-09-16): `resolve` on a model
   * asset can now do genuine work server-side on a cold cache (OSPortal's
   * PolyHavenAdapter fetching a multi-file glTF's several pieces and
   * packing them into one real .glb via gltf-pipeline) -- the 6s default
   * (right for a plain metadata lookup) isn't enough for that, confirmed
   * live ("The operation timed out" surfaced all the way up through
   * AssetEngineService as a DOWNLOAD_FAILED). search()/describe() stay on
   * the fast default; only AppMageAssetProvider.resolve() passes a longer
   * one.
   */
  async getJson(pathAndQuery, { timeoutMs } = {}) {
    const base = await this._baseUrl();
    const url = `${base}${pathAndQuery}`;
    const response = await this._fetch(url, {
      signal: AbortSignal.timeout(timeoutMs ?? this._timeoutMs),
      headers: { "user-agent": "AppMageOS-AssetSearch/1", accept: "application/json" },
    });
    if (!response.ok) {
      const err = new Error(`AppMage Account request failed (${response.status}): ${url}`);
      err.status = response.status;
      throw err;
    }
    return response.json();
  }
}
