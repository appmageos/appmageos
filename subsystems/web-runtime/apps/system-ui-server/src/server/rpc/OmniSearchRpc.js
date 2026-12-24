import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * OmniSearchRpc: Exposes universal search queries, action dispatch, and provider discovery over RPC.
 */
export default class OmniSearchRpc extends BaseRpc {
  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Execute a unified search query across all active search providers.",
    schema: z.object({
      query: z.string(),
      category: z.string().optional().nullable(),
      limit: z.number().optional().nullable(),
      clientId: z.string().optional().nullable()
    })
  })
  async query({ query, category = "All", limit = 20, clientId = null } = {}, context = {}) {
    const service = await this.appServer.getService("OmniSearchService");
    if (!service) throw new Error("OmniSearchService not available");

    return service.query({
      query,
      category: category || "All",
      limit: limit || 20,
      clientId: clientId || context.socketId
    });
  }

  @rpcMethod({ destinations: { payload: "fetch", "payload.url": "fetch" }, paths: { "payload.filePath": "read" }, permission: "system-only",
    description: "Execute a primary or secondary action on an OmniSearch result item.",
    schema: z.object({
      providerId: z.string(),
      itemId: z.string(),
      actionId: z.string().optional(),
      payload: z.record(z.any()).optional(),
      elevationToken: z.string().optional().nullable()
    })
  })
  async executeAction({ providerId, itemId, actionId = "default", payload = {}, elevationToken = null } = {}, context = {}) {
    const service = await this.appServer.getService("OmniSearchService");
    if (!service) throw new Error("OmniSearchService not available");

    return service.executeAction({
      providerId,
      itemId,
      actionId,
      payload,
      context: { ...context, elevationToken }
    });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all registered search providers and their statuses.",
    schema: z.object({}).optional()
  })
  async listProviders() {
    const service = await this.appServer.getService("OmniSearchService");
    if (!service) throw new Error("OmniSearchService not available");

    return service.listProviders();
  }
}
