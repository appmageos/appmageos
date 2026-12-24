import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

const id = z.string().min(3).max(320);
const generation = z.number().int().positive();
const base = { deviceId: id, inventoryGeneration: generation };

export default class DiskRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Settings";
  }

  async service() {
    return this.appServer.getService("DiskService");
  }

  async mutate(context, operation) {
    const elevation = await this.appServer.getService("OSElevationService");
    if (!elevation.verifyElevationToken(context?.elevationToken, { appId: this.appId, scopes: ["disk.manage"] })) {
      throw new Error("Administrator elevation for this app and disk scope is required.");
    }
    return operation();
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "Get stable disk inventory.",
    schema: z.object({ refresh: z.boolean().optional() }).optional()
  })
  async inventory(payload = {}) {
    return (await this.service()).inventory(Boolean(payload.refresh));
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get comprehensive storage categories breakdown and pool status.",
    schema: z.object({}).optional()
  })
  async getStorageCategories() {
    return (await this.service()).getStorageCategories();
  }

  @rpcMethod({ paths: { directoryPath: "read" }, permission: "system-only",
    risk: "read",
    description: "Analyze storage pool or directory space usage.",
    schema: z.object({
      directoryPath: z.string().optional(),
      scope: z.enum(["pool", "home", "apps", "subsystems", "logs"]).optional(),
      limit: z.number().int().min(1).max(100).optional()
    }).optional()
  })
  async analyzeDirectory(payload = {}) {
    return (await this.service()).analyzeDirectory(payload || {});
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "Cache sizes: this account's caches per app (with whether each can be cleared now) and every account's total.",
    schema: z.object({}).optional()
  })
  async getCaches() {
    return (await this.service()).getCaches();
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Clear one of this account's caches (a key from getCaches). Refused while its app is running.",
    schema: z.object({ key: z.string().min(1).max(200) })
  })
  async clearCache(payload) {
    return (await this.service()).clearCache(payload);
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "privileged",
    description: "Clear another account's whole cache. Administrator only; refused while that account is signed in.",
    schema: z.object({ uid: z.number().int().min(1000).max(60513) })
  })
  async clearAccountCache(payload, context) {
    return this.mutate(context, async () => (await this.service()).clearAccountCache(payload));
  }

  @rpcMethod({ permission: "system-only", risk: "read",
    description: "The data kept from deleted user accounts, for an administrator (empty for anyone else): name, date, size (null while it is measured), whether it is being erased, and whether erasing it failed. canErase: erasing is available.",
    schema: z.object({}).optional()
  })
  async listKeptAccounts() {
    return (await this.service()).listKeptAccounts();
  }

  @rpcMethod({ paths: { target: "none" }, permission: "system-only", agent: false, risk: "destructive",
    description: "Erase the data kept from one deleted user account, for good. Administrator only. Human-only.",
    schema: z.object({ target: z.string().regex(/^([0-9a-f]{32}|leftover)-[0-9a-f]{32}$/) })
  })
  async eraseKeptAccount(payload, context) {
    return this.mutate(context, async () => (await this.service()).eraseKeptAccount(payload));
  }

  @rpcMethod({ permission: "system-only",
    description: "Free up storage space by safely clearing caches, trash, and old system logs.",
    schema: z.object({
      targets: z.array(z.enum(["caches", "trash", "logs", "containers"])).optional()
    }).optional()
  })
  async cleanStorage(payload = {}, context) {
    return this.mutate(context, async () => (await this.service()).cleanStorage(payload || {}));
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "local-write",
    description: "Safely mount, unmount, or eject removable media.",
    schema: z.object({ ...base, action: z.enum(["mount", "unmount", "eject"]) })
  })
  async removable(payload, context) {
    return this.mutate(context, async () => (await this.service()).removable(payload));
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Erase and format an acknowledged non-system disk generation.",
    schema: z.object({
      ...base,
      filesystem: z.enum(["ext4", "btrfs", "xfs", "vfat", "exfat", "ntfs"]),
      label: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/),
      erase: z.literal(true)
    })
  })
  async format(payload, context) {
    return this.mutate(context, async () => (await this.service()).format(payload));
  }

  @rpcMethod({ permission: "system-only", agent: false,
    risk: "privileged",
    description: "Run a typed AppMage Btrfs pool operation.",
    schema: z.object({
      action: z.enum(["add", "remove", "replace", "scrub", "balance", "grow"]),
      inventoryGeneration: generation,
      deviceId: id.optional(),
      sourceDeviceId: id.optional(),
      targetDeviceId: id.optional(),
      deviceNumber: z.number().int().positive().optional(),
      usagePercent: z.number().int().min(0).max(90).optional(),
      confirm: z.literal(true)
    })
  })
  async btrfs(payload, context) {
    return this.mutate(context, async () => (await this.service()).btrfs(payload));
  }
}
