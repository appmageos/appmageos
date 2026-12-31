import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { OfficeFileService } from "../services/office/OfficeFileService.js";
import { OfficeRecoveryService } from "../services/office/OfficeRecoveryService.js";
import { OfficeRecentFilesService } from "../services/office/OfficeRecentFilesService.js";

export default class OfficeRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Office"];
  constructor(appServer) {
    super(appServer);
    this.fileService = new OfficeFileService(appServer);
    this.recoveryService = new OfficeRecoveryService(appServer);
    this.recentService = new OfficeRecentFilesService(appServer);
  }

  @rpcMethod({ risk: "read", paths: { path: "read" }, permission: "system-only",
    description: "Stat a file in the user filesystem",
    schema: z.object({ path: z.string() })
  })
  async statFile({ path: filePath }) {
    return this.fileService.stat(filePath);
  }

  @rpcMethod({ risk: "read", paths: { path: "read" }, permission: "system-only",
    description: "Read a file from the user filesystem",
    schema: z.object({ path: z.string() })
  })
  async readFile({ path: filePath }) {
    return this.fileService.readFile(filePath);
  }

  @rpcMethod({ loses: { replaces: "path" }, destinations: { content: "none" }, paths: { path: "write" }, permission: "system-only",
    description: "Write a document atomically to disk",
    schema: z.object({
      path: z.string(),
      content: z.any(),
      format: z.string().optional(),
      expectedMtime: z.number().nullable().optional(),
      expectedSize: z.number().nullable().optional()
    })
  })
  async writeFileAtomic({ path: filePath, content, format, expectedMtime }) {
    return this.fileService.writeFileAtomic(filePath, content, format, expectedMtime);
  }

  @rpcMethod({ destinations: { data: "none" }, paths: { path: "none" }, permission: "system-only",
    description: "Save an unsaved crash recovery snapshot",
    schema: z.object({
      sessionId: z.string(),
      path: z.string().nullable().optional(),
      title: z.string(),
      type: z.string(),
      format: z.string().nullable().optional(),
      timestamp: z.number(),
      data: z.any()
    })
  })
  async saveRecoverySnapshot(params) {
    return this.recoveryService.saveSnapshot(params);
  }

  @rpcMethod({ permission: "system-only",
    description: "Clear a crash recovery snapshot",
    schema: z.object({ sessionId: z.string() })
  })
  async clearRecoverySnapshot({ sessionId }) {
    return this.recoveryService.clearSnapshot(sessionId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List all crash recovery snapshots",
    schema: z.object({}).optional()
  })
  async listRecoverySnapshots() {
    return this.recoveryService.listSnapshots();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get recent files opened in Office",
    schema: z.object({}).optional()
  })
  async getRecentFiles() {
    return this.recentService.getRecentFiles();
  }

  @rpcMethod({ paths: { path: "none" }, permission: "system-only",
    description: "Record a file in recent history",
    schema: z.object({
      path: z.string(),
      title: z.string(),
      type: z.string(),
      format: z.string(),
      timestamp: z.number().optional()
    })
  })
  async recordRecentFile(params) {
    return this.recentService.recordRecentFile(params);
  }
}
