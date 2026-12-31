import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { approvedPlace, forAnApp } from "../permissions/ApprovedPlaces.js";

/**
 * The file name index behind launcher search and "files named": its state, a rebuild,
 * and the folders it covers (Settings > File search). On/off and hidden files are the settings
 * file-index.enabled and file-index.showHidden.
 */
export default class FileIndexRpc extends BaseRpc {
  static agentScope = "global";
  static ownerApps = ["org.appmage.Settings"];

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The file name index: on or off, files and folders indexed, last change, whether it is still reading or missing live updates (degraded), and the folders it covers.",
    schema: z.object({}).optional(),
    intents: ["is file search working", "how many files are indexed", "file index status"]
  })
  async getStatus() {
    const service = await this.appServer.getService("FileIndexService");
    return service.status();
  }

  @rpcMethod({ permission: "system-only",
    description: "Read every indexed folder again from scratch (only needed if search seems to miss files).",
    risk: "local-write",
    check: "FileIndexRpc.getStatus",
    schema: z.object({}).optional(),
    intents: ["rebuild the file index", "reindex my files"]
  })
  async rebuild() {
    const service = await this.appServer.getService("FileIndexService");
    return service.rebuild();
  }

  @rpcMethod({ paths: { path: "read" }, permission: "system-only",
    check: "FileIndexRpc.getStatus",
    description: "Add a folder to the file index's included folders (default: the whole home folder) or to its excluded folders (never indexed). Path absolute or ~/...; it must exist. Returns the saved settings.",
    schema: z.object({ list: z.enum(["included", "excluded"]), path: z.string().min(1).max(4096) }),
    intents: ["stop indexing this folder", "exclude a folder from search", "also index this folder"],
    example: { list: "excluded", path: "~/Archive" }
  })
  async addFolder({ list, path }) {
    const service = await this.appServer.getService("FileIndexService");
    return service.addFolder(list, path);
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    risk: "local-write",
    check: "FileIndexRpc.getStatus",
    description: "Remove a folder from the file index's included or excluded folders. Returns the saved settings.",
    intents: ["don't search in a folder any more"],
    schema: z.object({ list: z.enum(["included", "excluded"]), path: z.string().min(1).max(4096) }),
    example: { list: "excluded", path: "~/Archive" }
  })
  async removeFolder({ list, path }) {
    const service = await this.appServer.getService("FileIndexService");
    return service.removeFolder(list, path);
  }

  @rpcMethod({ risk: "read", paths: { under: "read" }, permission: "files.read",
    description: "Files and folders by name from the file index (every word must appear in the name; * and ? are wildcards), best match first. under: only inside this folder. Null when the index is off or not running.",
    schema: z.object({
      query: z.string().min(1).max(256),
      limit: z.number().int().min(1).max(200).optional(),
      under: z.string().max(4096).optional(),
      kind: z.enum(["file", "folder"]).optional()
    })
  })
  async search({ query, limit = 20, under = null, kind = null }) {
    const service = await this.appServer.getService("FileIndexService");
    return service.search({ q: query, limit, under: under && forAnApp() ? await approvedPlace(under, "target") : under, kind });
  }
}
