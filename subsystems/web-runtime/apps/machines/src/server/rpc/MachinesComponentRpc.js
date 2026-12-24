import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { machineId, MachineScope, boxFolders } from "../services/machines/types/MachinesTypes.js";

const boxTarget = z.object({ name: machineId }).strict();
const Sized = z.object({ sizeBytes: z.number().int().positive().optional(), sizeString: z.string().min(1).max(32).optional() }).strict();
/** A VM's hardware: the stored form, or the short names a person (and the app command) uses. */
export const HardwareInput = z.object({
  cpuCores: z.number().int().positive().max(512).optional(),
  memoryMb: z.number().int().positive().optional(),
  memoryGb: z.number().positive().optional(),
  cpu: z.object({ cores: z.number().int().positive().max(512).optional() }).passthrough().optional(),
  memory: Sized.optional(),
  disk: Sized.optional(),
  gpu: z.record(z.any()).optional(),
}).strict().refine((h) => Object.keys(h).length > 0, "Give cpuCores, memoryMb or memoryGb (or cpu/memory/disk/gpu)");

/** The stored form of a hardware input: { cpu: {cores}, memory: {sizeBytes, sizeString}, ... }. */
export function storedHardware({ cpuCores, memoryMb, memoryGb, ...rest }) {
  const out = { ...rest };
  if (cpuCores !== undefined) out.cpu = { ...(out.cpu || {}), cores: cpuCores };
  const mb = memoryMb ?? (memoryGb !== undefined ? Math.round(memoryGb * 1024) : undefined);
  if (mb !== undefined) out.memory = { sizeBytes: mb * 1024 * 1024, sizeString: `${mb}MiB` };
  return out;
}

export default class MachinesComponentRpc extends BaseRpc {
  constructor(req, appServer) {
    super(req, appServer);
    this.appId = "org.appmage.Machines";
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List all private application Boxes without waking guests. An empty list means none exist. Set details for installed apps and assigned access. Only isDefault marks a default Box.", schema: z.object({ details: z.boolean().optional() }).strict().optional() })
  async listBoxes(params) { return (await this.service()).boxManager.list(params); }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List the current user's scanned Box homes available for a fresh Box. Use the exact key and matching profile.", schema: z.object({}).strict().optional() })
  async listBoxRecoveries() { return (await this.service()).boxManager.recovery.list(); }

  @rpcMethod({ permission: "system-only", check: "TaskRunnerRpc.listTasks", description: "Create a Box in a Machines workload. Network defaults to on for Linux and Wine. Default Linux and Wine Boxes share standard folders read/write. Pass folders as an empty list for private storage.", schema: z.object({
    folders: boxFolders, network: z.enum(["on", "off"]).optional(), profile: z.enum(["ubuntu", "arch", "android", "wine"]), restore: z.string().regex(/^[a-f0-9-]{36}\/[a-f0-9-]{36}$/).optional(), variant: z.enum(["vanilla", "gapps"]).optional(), project: z.string().min(1).max(64).optional(), name: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/).optional(), workloadId: z.string().uuid().optional()
  }).strict() })
  async createBox(params) { return (await this.service()).boxManager.queue("create", params); }

  @rpcMethod({ permission: "system-only", risk: "local-write", description: "Open or focus a Box desktop. Only available when listBoxes reports desktop true.", check: "TaskRunnerRpc.listTasks", schema: boxTarget })
  async openBoxDesktop(params) { return (await this.service()).boxManager.queue("desktop", params); }

  @rpcMethod({ permission: "system-only", description: "Start a stopped Box", check: "TaskRunnerRpc.listTasks", schema: boxTarget })
  async startBox(params) { return (await this.service()).boxManager.queue("start", params); }

  @rpcMethod({ permission: "system-only", risk: "destructive", description: "Stop a Box and its running processes", check: "TaskRunnerRpc.listTasks", schema: boxTarget })
  async stopBox(params) { return (await this.service()).boxManager.queue("stop", params); }

  @rpcMethod({ permission: "system-only", risk: "local-write", description: "Open a terminal in a Box, starting it if needed", check: "TaskRunnerRpc.listTasks", schema: boxTarget })
  async enterBox(params) { return (await this.service()).boxManager.queue("enter", params); }

  @rpcMethod({ permission: "system-only", risk: "destructive", description: "Delete a Box and its private files permanently", check: "TaskRunnerRpc.listTasks", schema: boxTarget })
  async deleteBox(params) { return (await this.service()).boxManager.queue("delete", params); }

  @rpcMethod({ permission: "system-only", description: "Set the Windows version for a Wine installation ID, Android idle suspension, move an older Android Box's saved files into the home folders at its next start (androidFiles: home), turn sound, the microphone or the camera on or off for a Wine or graphical Linux Box (applies at once), or change Linux or Wine networking, shared folders, Linux display access or read-only project access on a stopped Box. A null project revokes access.", check: "TaskRunnerRpc.listTasks",
    schema: z.object({ name: machineId, installationId: z.string().uuid().optional(), windowsVersion: z.enum(["win7", "win10", "win11"]).optional(), folders: boxFolders, network: z.enum(["on", "off"]).optional(), display: z.enum(["on", "off"]).optional(), lifecycle: z.enum(["balanced", "always"]).optional(), androidFiles: z.literal("home").optional(), sound: z.enum(["on", "off"]).optional(), microphone: z.enum(["on", "off"]).optional(), camera: z.enum(["on", "off"]).optional(), project: z.string().min(1).max(64).nullable().optional() }).strict() })
  async configureBox(params) { return (await this.service()).boxManager.queue("configure", params); }

  async service() {
    return await this.appServer.getService("MachinesService");
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get OS component catalog presets",
    schema: z.object({
      runtimeType: z.string().optional(),
      profile: z.string().optional(),
      category: z.string().optional()
    }).optional()
  })
  async getCatalog(params = {}) {
    const s = await this.service();
    return s.componentCatalog.list(params);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List components in a workload", schema: z.object({ workloadId: machineId.optional(), scope: MachineScope.optional() }).optional() })
  async list(params = {}) {
    const s = await this.service();
    const components = await s.componentManager.listComponents(params.workloadId, params.scope || "user", this.context?.uid);
    return components.map(c => c.box ? { ...c, boxIcon: s.boxManager.icon(c) } : c);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get component by ID", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async get(params) {
    const s = await this.service();
    return await s.componentManager.getComponent(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ destinations: { source: "fetch", hardware: "none" }, paths: { "source.isoPath": "read", "source.hostPath": "read-tree" }, permission: "system-only",
    description: "Create a new component",
    schema: z.object({
      environmentId: machineId,
      workloadId: machineId,
      name: z.string().min(1),
      runtimeType: z.enum(["podman-container", "incus-container", "incus-vm"]),
      source: z.record(z.any()),
      hardware: z.record(z.any()).optional(),
      scope: MachineScope.optional()
    }).passthrough()
  })
  async create(params) {
    const s = await this.service();
    return await s.componentManager.createComponent(params, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Start a component", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async start(params) {
    const s = await this.service();
    return await s.componentManager.startComponent(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Stop a component", schema: z.object({ id: machineId, force: z.boolean().optional(), scope: MachineScope.optional() }) })
  async stop(params) {
    const s = await this.service();
    return await s.componentManager.stopComponent(params.id, Boolean(params.force), params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Restart a component", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async restart(params) {
    const s = await this.service();
    return await s.componentManager.restartComponent(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Pause a component (cgroup freeze)", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async pause(params) {
    const s = await this.service();
    return await s.componentManager.pauseComponent(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", description: "Unpause a component (cgroup unfreeze)", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async unpause(params) {
    const s = await this.service();
    return await s.componentManager.unpauseComponent(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", description: "Reset a component to clean pristine base", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async reset(params) {
    const s = await this.service();
    return await s.componentManager.resetComponent(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", check: "MachinesComponentRpc.list", description: "Delete a component", schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async delete(params) {
    const s = await this.service();
    return await s.componentManager.deleteComponent(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ permission: "system-only", risk: "outward", runsCode: true,
    description: "Execute a command inside a running component",
    schema: z.object({
      id: machineId,
      command: z.union([z.string(), z.array(z.string())]),
      scope: MachineScope.optional()
    })
  })
  async exec(params) {
    const s = await this.service();
    return await s.componentManager.execComponent(params.id, params.command, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get logs from a component",
    schema: z.object({
      id: machineId,
      tail: z.number().optional(),
      scope: MachineScope.optional()
    })
  })
  async getLogs(params) {
    const s = await this.service();
    return await s.componentManager.getComponentLogs(params.id, params.tail || 100, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ destinations: { lifecyclePolicy: "none" }, permission: "system-only",
    description: "Update component lifecycle policy (autoStart, restartPolicy, shutdownTimeoutSeconds)",
    schema: z.object({
      id: machineId,
      lifecyclePolicy: z.record(z.any()),
      scope: MachineScope.optional()
    })
  })
  async updateLifecycle(params) {
    const s = await this.service();
    return await s.componentManager.updateComponentLifecycle(params.id, params.lifecyclePolicy, params.scope || "user", this.context?.uid);
  }

  // A typed hardware input. It used to take any object, so {memoryMb: 2048} was
  // accepted, stored and never applied. The app command's short names (cpuCores, memoryMb,
  // memoryGb) are taken here too and turned into the stored form.
  @rpcMethod({ destinations: { "hardware.gpu": "none" }, permission: "system-only",
    intents: ["give the VM more memory", "set the VM CPU cores", "resize the virtual machine"],
    check: "MachinesComponentRpc.get",
    description: "Update a VM or container's hardware: id, hardware {cpuCores?, memoryMb? | memoryGb?} (or the stored form {cpu: {cores}, memory: {sizeBytes, sizeString}, disk, gpu}).",
    schema: z.object({
      id: machineId,
      hardware: HardwareInput,
      scope: MachineScope.optional()
    })
  })
  async updateHardware(params) {
    const s = await this.service();
    return await s.componentManager.updateComponentHardware(params.id, storedHardware(params.hardware), params.scope || "user", this.context?.uid);
  }
}
