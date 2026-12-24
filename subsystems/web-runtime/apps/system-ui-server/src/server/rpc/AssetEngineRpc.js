import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * Stable RPC facade for the OS-level Asset Engine (item 5). Provider-neutral
 * -- callers never see which provider (seed/Poly Haven/future OSPortal/AI)
 * an asset came from, only the normalized metadata contract. See
 * AssetEngineService.js for the implementation and
 * project/docs/architecture/specs/environment-host-asset-engine.md for the
 * architecture this sits on.
 */
export default class AssetEngineRpc extends BaseRpc {
  static ownerApps = [];
  async service() { return this.appServer.getService("AssetEngineService"); }

  async envelope(operation, callback) {
    try {
      return { schemaVersion: 1, ok: true, operation, data: await callback() };
    } catch (error) {
      return { schemaVersion: 1, ok: false, operation, error: { code: error.code || "ASSET_ENGINE_ERROR", message: error.message } };
    }
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Search for assets across every provider (or the local index only, with cachedOnly).",
    schema: z.object({
      text: z.string().max(200).optional(),
      tags: z.array(z.string().max(60)).max(20).optional(),
      category: z.string().max(100).optional(),
      type: z.string().max(50).optional(),
      license: z.string().max(50).optional(),
      provider: z.string().max(50).optional(),
      cachedOnly: z.boolean().optional(),
      limit: z.number().int().positive().max(100).optional(),
    }).optional(),
  })
  search(query) { return this.envelope("asset.search", async () => (await this.service()).search(query || {})); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get full normalized metadata for one asset id (\"<source>:<sourceId>\").", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  describe({ assetId }) { return this.envelope("asset.describe", async () => (await this.service()).describe(assetId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Resolve an asset id to what a download would fetch, without fetching it.", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  resolve({ assetId }) { return this.envelope("asset.resolve", async () => (await this.service()).resolve(assetId)); }

  @rpcMethod({ permission: "system-only", description: "Download and content-address one asset via the existing OS Download Manager (no-op if already cached under the same content hash).", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  download({ assetId }) { return this.envelope("asset.download", async () => (await this.service()).download(assetId)); }

  @rpcMethod({ permission: "system-only", description: "Cancel an in-progress asset download.", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  cancelDownload({ assetId }) { return this.envelope("asset.cancelDownload", async () => (await this.service()).cancelDownload(assetId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get the current download status/progress for one asset.", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  getDownloadStatus({ assetId }) { return this.envelope("asset.getDownloadStatus", async () => (await this.service()).getDownloadStatus(assetId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List cached assets, optionally filtered like search().", schema: z.object({ type: z.string().max(50).optional(), tags: z.array(z.string().max(60)).max(20).optional(), limit: z.number().int().positive().max(100).optional() }).optional() })
  getCached(query) { return this.envelope("asset.getCached", async () => (await this.service()).getCached(query || {})); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get one asset's indexed record by id.", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  getById({ assetId }) { return this.envelope("asset.getById", async () => (await this.service()).getById(assetId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Find the (globally shared) cached asset whose content hash matches.", schema: z.object({ hash: z.string().min(1).max(128) }) })
  getByHash({ hash }) { return this.envelope("asset.getByHash", async () => (await this.service()).getByHash(hash)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get an asset's normalized metadata record.", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  getMetadata({ assetId }) { return this.envelope("asset.getMetadata", async () => (await this.service()).getMetadata(assetId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get an asset's license/attribution fields only.", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  getLicense({ assetId }) { return this.envelope("asset.getLicense", async () => (await this.service()).getLicense(assetId)); }

  @rpcMethod({ permission: "system-only", description: "Normalize/prepare a cached asset for use (v1: passthrough -- no format-conversion pipeline yet).", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  prepare({ assetId }) { return this.envelope("asset.prepare", async () => (await this.service()).prepare(assetId)); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Verify a cached asset's content still matches its recorded hash.", schema: z.object({ assetId: z.string().min(1).max(300) }) })
  validate({ assetId }) { return this.envelope("asset.validate", async () => (await this.service()).validate(assetId)); }
}
