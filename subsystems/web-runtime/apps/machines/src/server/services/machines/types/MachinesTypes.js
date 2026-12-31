import { z } from "@appmage/app-sdk/server";

/**
 * AppMageOS Machines V1 — Canonical Domain Types & Validation Schemas
 *
 * NOTE: Intent-only persistence. Runtime status (creating, running, stopped, degraded, etc.)
 * is deliberately EXCLUDED from metadata persistence schemas and maintained exclusively
 * in the in-memory MachinesStateStore dynamically populated by provider events.
 */

export const boxFolder = z.object({ id: z.string().min(1).max(240), mode: z.enum(["ro", "rw"]) }).strict();
export const boxFolders = z.array(boxFolder).max(32).optional();

export const MachineRuntimeType = z.enum([
  "android-box",
  "podman-container",
  "incus-container",
  "incus-vm"
]);

/** Entity ids are opaque and become file names: no separators, no leading dot, bounded. */
export const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
export const isOpaqueId = value => typeof value === "string" && OPAQUE_ID_PATTERN.test(value) && !value.includes("..");
export const machineId = z.string().regex(OPAQUE_ID_PATTERN, "Invalid identifier").refine(value => !value.includes(".."), "Invalid identifier");

/** For a caller that can't wait long (os-cfg, the Assistant): see OperationManager.answerWithin. */
export const answerWithinMs = z.number().int().min(100).max(600_000).optional()
  .describe("Answer after this time also when the work is not done: {stillRunning:true, operationId, message}. The work goes on. Don't start it again");

export const MachineScope = z.enum([
  "user",
  "device"
]);

export const ResourceType = z.enum([
  "volume",
  "mount",
  "network",
  "port",
  "device",
  "gpu",
  "secret-reference"
]);

export const ResourceOwnership = z.enum([
  "environment",
  "workload",
  "component",
  "external"
]);

export const CanonicalHealthState = z.enum([
  "creating",
  "updating",
  "starting",
  "running",
  "degraded",
  "paused",
  "stopping",
  "stopped",
  "error",
  "deleting",
  "unknown"
]);

const SIZE_UNITS = {
  b: 1, k: 1024, kb: 1024, kib: 1024, m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2,
  g: 1024 ** 3, gb: 1024 ** 3, gib: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4, tib: 1024 ** 4
};

/** "8GiB" / "512MiB" / "2G" -> bytes, or null when the text is not a supported size. */
export function parseSizeString(value) {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/iu.exec(String(value ?? ""));
  if (!match) return null;
  const unit = (match[2] || "b").toLowerCase();
  if (!Object.hasOwn(SIZE_UNITS, unit)) return null;
  const bytes = Math.round(Number(match[1]) * SIZE_UNITS[unit]);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

export function formatSizeBytes(bytes) {
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  if (bytes % gib === 0) return `${bytes / gib}GiB`;
  return `${Math.max(1, Math.round(bytes / mib))}MiB`;
}

/**
 * The requested size text is the user's intent: it wins over a default-filled byte count (a legacy record could carry
 * "512MiB" next to the 2GiB default). An unparsable size is rejected rather than silently replaced by a default.
 */
function normalizeSized(label, { deriveText }) {
  return value => {
    if (value === undefined || value === null || typeof value !== "object") return value;
    const next = { ...value };
    if (next.sizeString !== undefined) {
      const bytes = parseSizeString(next.sizeString);
      if (bytes === null) throw new Error(`Unsupported ${label} size "${String(next.sizeString).slice(0, 32)}": use a number with B, KiB, MiB, GiB or TiB`);
      next.sizeBytes = bytes;
    } else if (deriveText && Number.isInteger(next.sizeBytes) && next.sizeBytes > 0) {
      next.sizeString = formatSizeBytes(next.sizeBytes);
    }
    return next;
  };
}

const MemorySchema = z.object({
  sizeBytes: z.number().int().min(268435456).default(2147483648), // Default 2 GiB
  sizeString: z.string().default("2GiB")
});
const DiskSchema = z.object({
  sizeBytes: z.number().int().default(10737418240), // Default 10 GiB
  sizeString: z.string().optional(),               // only present when a root disk size was requested
  pool: z.string().default("default")
});

export const HardwareSpecsSchema = z.object({
  cpu: z.object({
    cores: z.number().int().min(1).default(2),
    allowOvercommit: z.boolean().default(true)
  }).default({ cores: 2, allowOvercommit: true }),
  memory: z.preprocess(normalizeSized("memory", { deriveText: true }), MemorySchema).default({ sizeBytes: 2147483648, sizeString: "2GiB" }),
  disk: z.preprocess(normalizeSized("disk", { deriveText: false }), DiskSchema).default({ sizeBytes: 10737418240, pool: "default" }),
  gpu: z.object({
    type: z.enum(["none", "virgl", "passthrough"]).default("virgl"),
    rendernode: z.string().optional()
  }).default({ type: "virgl" })
}).default({});

export const ComponentSourceSchema = z.object({
  type: z.enum(["oci", "incus-remote", "appmage-artifact", "local", "iso", "none"]).default("oci"),
  reference: z.string().optional().default(""), // e.g. "ubuntu/24.04", "docker.io/library/redis:alpine", "appmageos-dev"
  remote: z.string().default("images"),
  alias: z.string().optional(),
  fingerprint: z.string().optional(),
  vm: z.boolean().default(false),
  artifactUrl: z.string().optional(),
  sha256: z.string().optional(),
  isoPath: z.string().optional(),
  bootPriority: z.number().int().optional()
});

export const LifecyclePolicySchema = z.object({
  autoStart: z.boolean().default(false),
  // autoStart was set for this machine itself. Without it, `false` is only the default and the environment decides.
  autoStartChosen: z.boolean().optional(),
  bootPriority: z.number().int().default(1),
  bootDelaySeconds: z.number().int().nonnegative().default(0),
  restartPolicy: z.enum(["no", "always", "on-failure", "unless-stopped"]).default("on-failure"),
  maxRestartsOnCrash: z.number().int().min(0).max(20).default(3),
  shutdownTimeoutSeconds: z.number().int().min(5).max(300).default(30)
}).default({});

/** Whether, in which order and after which wait a machine starts when its owner logs in: its own setting, else its environment's. */
export function loginStart(comp, environment) {
  const own = comp?.lifecyclePolicy || {}, shared = environment?.policies?.lifecycle || {};
  return {
    start: Boolean(own.autoStart || (!own.autoStartChosen && shared.autoStart)),
    priority: own.bootPriority > 1 ? own.bootPriority : shared.bootPriority ?? own.bootPriority ?? 1,
    delaySeconds: own.bootDelaySeconds || shared.bootDelaySeconds || 0
  };
}

// Component intent (persisted metadata)
export const ComponentSchema = z.object({
  id: z.string().uuid(),
  environmentId: z.string().uuid(),
  workloadId: z.string().uuid(),
  name: z.string().min(1).max(64),
  runtimeType: MachineRuntimeType,
  box: z.object({
    // Durable mutation intent. Observed runtime health remains in MachinesStateStore.
    pending: z.object({ action: z.enum(["create", "configure", "delete", "packages"]), operationId: z.string().min(1).max(128) }).strict().optional(),
    network: z.boolean().optional(),
    display: z.boolean().optional(),
    folders: z.array(boxFolder.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(32).optional(),
    // "home": Android's standard folders are the home folders (Android Boxes from 0.3).
    androidFiles: z.literal("home").optional(),
    // The person asked to move what Android saved into the home; done at next start.
    androidMove: z.literal(true).optional(),
    // Wine and graphical Linux Boxes: sound defaults to on, the microphone to off.
    sound: z.boolean().optional(),
    microphone: z.boolean().optional(),
    camera: z.boolean().optional(),
    androidChange: z.object({
      id: z.string().max(255).regex(/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+$/),
      previous: z.number().int().positive().optional(),
      next: z.object({
        name: z.string().min(1).max(512), version: z.string().max(256),
        versionCode: z.number().int().positive(), repository: z.string().max(128),
        categories: z.array(z.string().max(128)).max(64), icon: z.string().max(4096).nullable(),
        installedAt: z.number().int().positive()
      }).strict().optional()
    }).strict().refine(change => Boolean(change.previous || change.next)).optional(),
    appChange: z.object({
      id: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,80}$/i),
      previous: z.string().uuid().optional(), next: z.string().uuid().optional()
    }).strict().refine(change => change.previous !== change.next).optional(),
    packageImage: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    packages: z.record(z.string(), z.object({
      version: z.string().min(1).max(192), repository: z.string().min(1).max(512),
      graphical: z.boolean().optional(),
      desktop: z.object({
        executable: z.string().regex(/^\/usr\/bin\/[A-Za-z0-9][\w.+-]{0,127}$/),
        nativeIds: z.array(z.string().regex(/^[A-Za-z0-9][\w.+-]{0,127}$/)).min(1).max(3)
      }).strict().optional(),
      commands: z.array(z.string().regex(/^\/usr\/bin\/[A-Za-z0-9._+-]+$/))
    }).strict()).optional(),
    profile: z.enum(["ubuntu", "arch", "android", "wine"]), variant: z.enum(["vanilla", "gapps"]).optional(), lifecycle: z.enum(["balanced", "always"]).optional(), project: z.object({ id: z.string().min(1).max(64), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional() }).strict().optional(),
  runtimeName: z.string().optional(), // Internal name in Incus or Podman
  source: ComponentSourceSchema,
  hardware: HardwareSpecsSchema,
  environmentVariables: z.record(z.string()).default({}),
  resourceIds: z.array(z.string()).default([]),
  dependencies: z.array(z.object({
    componentId: z.string(),
    type: z.enum(["after", "requires"]).default("after"),
    readinessCondition: z.enum(["started", "healthy"]).default("started")
  })).default([]),
  labels: z.record(z.string()).default({}),
  ports: z.array(z.object({
    host: z.number().int(),
    container: z.number().int(),
    protocol: z.string().default("tcp"),
    // Others on the network reach it too. Not in a blueprint: whoever makes the machine decides.
    openToNetwork: z.boolean().optional()
  })).default([]),
  mounts: z.array(z.object({
    host: z.string(),
    container: z.string(),
    readOnly: z.boolean().default(false)
  })).default([]),
  usbDevices: z.array(z.object({
    vendorId: z.string(),
    productId: z.string()
  })).default([]),
  sysexts: z.array(z.object({
    name: z.string(),
    path: z.string()
  })).default([]),
  ephemeral: z.boolean().default(false),
  // Somebody chose a throwaway VM: it is erased when it stops. `ephemeral` without this comes from an old default.
  throwaway: z.boolean().default(false),
  // Creating its instance failed and left nothing, so making it at the next start can't replace a disk that was lost.
  neverMade: z.boolean().default(false),
  closingPorts: z.boolean().default(false).describe("Set before the ports of a container are closed and taken back when that is done or was refused"),
  networkMode: z.enum(["bridge", "host"]).default("bridge"),
  // Strict: an unsupported choice such as `privileged` is rejected, never silently downgraded to the unprivileged default.
  security: z.object({
    secureboot: z.boolean().default(false),
    tpm: z.boolean().default(false),
    nesting: z.boolean().default(false)
  }).strict().default({}),
  devices: z.array(z.object({
    path: z.string(),
    containerPath: z.string().optional()
  })).default([]),
  lifecyclePolicy: LifecyclePolicySchema,
  command: z.union([z.string(), z.array(z.string())]).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

// Resource intent (persisted metadata)
export const ResourceSchema = z.object({
  id: z.string().uuid(),
  environmentId: z.string().uuid(),
  workloadId: z.string().uuid().optional(),
  componentId: z.string().uuid().optional(),
  name: z.string().min(1).max(64),
  type: ResourceType,
  ownership: ResourceOwnership,
  config: z.record(z.any()).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

// Workload intent (persisted metadata)
export const WorkloadSchema = z.object({
  id: z.string().uuid(),
  environmentId: z.string().uuid(),
  name: z.string().min(1).max(64),
  description: z.string().default(""),
  blueprintId: z.string().optional(),
  componentIds: z.array(z.string().uuid()).default([]),
  resourceIds: z.array(z.string().uuid()).default([]),
  lifecyclePolicy: z.object({
    autoStart: z.boolean().default(false),
    restartOnFailure: z.boolean().default(false)
  }).default({ autoStart: false, restartOnFailure: false }),
  labels: z.record(z.string()).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

// Environment intent (persisted metadata)
export const EnvironmentSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(64),
  description: z.string().default(""),
  scope: MachineScope.default("user"),
  isDefault: z.boolean().default(false),
  workloadIds: z.array(z.string().uuid()).default([]),
  ownedResourceIds: z.array(z.string().uuid()).default([]),
  policies: z.object({
    maxCpuCores: z.number().int().positive().optional(),
    maxMemoryBytes: z.number().int().positive().optional(),
    maxDiskBytes: z.number().int().positive().optional(),
    allowOvercommit: z.boolean().default(true),
    allowGpuPassthrough: z.boolean().default(true),
    // The most all machines of the environment may have together; 0 means "no limit". ComponentManager._assertWithinLimits
    // refuses a new machine or a change above it. `allowOvercommit` is only stored, and no surface offers it.
    quotas: z.object({
      maxCpuCores: z.number().int().min(0).optional(),
      maxMemoryBytes: z.number().min(0).optional(),
      maxDiskBytes: z.number().min(0).optional(),
      allowOvercommit: z.boolean().optional(),
      allowGpuPassthrough: z.boolean().optional()
    }).optional(),
    lifecycle: z.object({
      defaultAutoStart: z.boolean().default(false),
      autoStopOnHostShutdown: z.boolean().default(true),
      gracefulShutdownTimeoutSeconds: z.number().int().default(30),
      staggerDelaySeconds: z.number().int().default(2),
      // Used for machines without a setting of their own (loginStart). The three after bootDelaySeconds are only stored, and no
      // surface offers them.
      autoStart: z.boolean().optional(),
      bootPriority: z.number().int().min(0).optional(),
      bootDelaySeconds: z.number().int().min(0).optional(),
      restartPolicy: z.enum(["no", "always", "on-failure", "unless-stopped"]).optional(),
      maxRestartsOnCrash: z.number().int().min(0).max(20).optional(),
      shutdownTimeoutSeconds: z.number().int().min(5).max(300).optional()
    }).default({})
  }).default({}),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});

// Reusable Blueprint Schema
export const BlueprintSchema = z.object({
  $schema: z.string().default("https://specs.appmage.org/machines/v1/blueprint.schema.json"),
  id: z.string(),
  version: z.string().default("1.0.0"),
  metadata: z.object({
    name: z.string().min(1),
    description: z.string().default(""),
    author: z.string().default("AppMage User"),
    category: z.string().default("General"),
    icon: z.string().default("server")
  }),
  parameters: z.record(z.object({
    type: z.enum(["string", "number", "boolean"]).default("string"),
    description: z.string().default(""),
    defaultValue: z.any().optional(),
    required: z.boolean().default(false)
  })).default({}),
  components: z.array(z.object({
    name: z.string().min(1),
    runtimeType: MachineRuntimeType,
    source: ComponentSourceSchema,
    hardware: HardwareSpecsSchema.optional(),
    environmentVariables: z.record(z.string()).default({}),
    ports: z.array(z.object({
      hostPort: z.number().int().optional(),
      guestPort: z.number().int(),
      protocol: z.enum(["tcp", "udp"]).default("tcp")
    })).default([]),
    dependsOn: z.array(z.string()).default([])
  })),
  resources: z.array(z.object({
    name: z.string().min(1),
    type: ResourceType,
    config: z.record(z.any()).default({})
  })).default([])
});

// Canonical Event Envelope
export const MachinesEventSchema = z.object({
  sequence: z.number().int().nonnegative(),
  timestamp: z.string().datetime(),
  type: z.string(), // e.g. "component.state.changed", "workload.started"
  environmentId: z.string().optional(),
  workloadId: z.string().optional(),
  componentId: z.string().optional(),
  source: z.enum(["incus", "podman", "systemd", "machines", "operation"]),
  payload: z.record(z.any()).default({})
});
