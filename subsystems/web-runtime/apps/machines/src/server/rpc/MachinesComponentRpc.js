import { BaseRpc, rpcMethod, z } from "@appmage/app-sdk/server";
import { answerWithinMs, machineId, MachineScope, boxFolders } from "../services/machines/types/MachinesTypes.js";

const boxTarget = z.object({ name: machineId }).strict();
const Sized = z.object({ sizeBytes: z.number().int().positive().optional(), sizeString: z.string().min(1).max(32).optional() }).strict();
/** A VM's hardware: the stored form, or the short names a person (and the app command) uses. */
export const HardwareInput = z.object({
  cpuCores: z.number().int().positive().max(512).optional(),
  memoryMb: z.number().int().positive().optional(),
  memoryGb: z.number().positive().optional(),
  diskGb: z.number().int().positive().max(65536).optional(),
  cpu: z.object({ cores: z.number().int().positive().max(512).optional() }).passthrough().optional(),
  memory: Sized.optional(),
  disk: Sized.optional(),
  gpu: z.record(z.any()).optional(),
}).strict().refine((h) => Object.keys(h).length > 0, "Give cpuCores, memoryMb, memoryGb or diskGb (or cpu/memory/disk/gpu)");

/** The stored form of a hardware input: { cpu: {cores}, memory: {sizeBytes, sizeString}, ... }. */
export function storedHardware({ cpuCores, memoryMb, memoryGb, diskGb, ...rest }) {
  const out = { ...rest };
  if (cpuCores !== undefined) out.cpu = { ...(out.cpu || {}), cores: cpuCores };
  const mb = memoryMb ?? (memoryGb !== undefined ? Math.round(memoryGb * 1024) : undefined);
  if (mb !== undefined) out.memory = { sizeBytes: mb * 1024 * 1024, sizeString: `${mb}MiB` };
  if (diskGb !== undefined) out.disk = { sizeBytes: diskGb * 1024 ** 3, sizeString: `${diskGb}GiB` };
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
    return await s.listCatalog(params);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "List components in a workload", schema: z.object({ workloadId: machineId.optional(), scope: MachineScope.optional() }).optional() })
  async list(params = {}) {
    const s = await this.service();
    const components = await s.componentManager.listComponents(params.workloadId, params.scope || "user", this.context?.uid);
    return components.map(c => c.box ? { ...c, boxIcon: s.boxManager.icon(c) } : c);
  }

  @rpcMethod({ risk: "read", permission: "system-only", description: "Get component by ID. withOwnData adds how many volumes of its own an app container has and the bytes in them (null if the engine can't say)", schema: z.object({ id: machineId, scope: MachineScope.optional(), withOwnData: z.boolean().optional() }) })
  async get(params) {
    const s = await this.service();
    const found = await s.componentManager.getComponent(params.id, params.scope || "user", this.context?.uid);
    return params.withOwnData ? await s.componentManager.withOwnData(found) : found;
  }

  @rpcMethod({ destinations: { source: "fetch", hardware: "none" }, paths: { "source.isoPath": "read", "source.hostPath": "read-tree", "mounts[].host": "write-tree", "mounts[].container": "none" }, permission: "system-only",
    description: "Create a new component. startWhenReady starts it as soon as it is made; otherwise it stays stopped.",
    schema: z.object({
      environmentId: machineId,
      workloadId: machineId,
      name: z.string().min(1),
      runtimeType: z.enum(["podman-container", "incus-container", "incus-vm"]),
      source: z.record(z.any()),
      hardware: z.record(z.any()).optional(),
      mounts: z.array(z.object({ host: z.string(), container: z.string(), readOnly: z.boolean().optional().describe("Default true: programs in the machine can read the folder. false: they may also change it") })).optional(),
      startWhenReady: z.boolean().optional(),
      scope: MachineScope.optional(), answerWithinMs
    }).passthrough()
  })
  async create(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.create", description: `making ${params.name}` }, () => s.componentManager.createComponent(params, params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ permission: "system-only", description: "Start a component. DISK_MISSING: the engine has no such machine any more; nothing was started or made in its place, and reset makes a new, empty one.", schema: z.object({ id: machineId, scope: MachineScope.optional(), answerWithinMs }) })
  async start(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.start", description: "starting the machine" }, () => s.componentManager.startComponent(params.id, params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ permission: "system-only", description: "Stop a component", schema: z.object({ id: machineId, force: z.boolean().optional(), scope: MachineScope.optional(), answerWithinMs }) })
  async stop(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.stop", description: "stopping the machine" }, () => s.componentManager.stopComponent(params.id, Boolean(params.force), params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ permission: "system-only", description: "Restart a component", schema: z.object({ id: machineId, scope: MachineScope.optional(), answerWithinMs }) })
  async restart(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.restart", description: "restarting the machine" }, () => s.componentManager.restartComponent(params.id, params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ permission: "system-only", risk: "local-write", check: "MachinesComponentRpc.list", description: "Keep the ports of a container to this computer, when live.openPorts lists some that the network can reach. An app container is stopped and made again with everything in it, also its volumes, and runs again if it ran; a system container goes on running. If that fails it is as it was before.", schema: z.object({ id: machineId, scope: MachineScope.optional(), answerWithinMs }) })
  async closePorts(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.closePorts", description: "keeping the machine's ports to this computer" }, () => s.componentManager.closePorts(params.id, params.scope || "user", this.context?.uid));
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

  @rpcMethod({ permission: "system-only", description: "Make a component again from its image and start it. Everything in the old one is deleted, also its snapshots and, of an app container, the data it kept in its own volumes (a database); shared folders are not touched. The old one is kept until the new one exists. background:true answers at once; the component's health is 'creating' until it runs, or its error says why it was not reset.", schema: z.object({ id: machineId, scope: MachineScope.optional(), background: z.boolean().optional() }) })
  async reset(params) {
    const s = await this.service();
    return await s.componentManager.resetComponent(params.id, params.scope || "user", this.context?.uid, { background: params.background === true });
  }

  @rpcMethod({ permission: "system-only", check: "MachinesComponentRpc.list", description: "Delete a component", schema: z.object({ id: machineId, scope: MachineScope.optional(), answerWithinMs }) })
  async delete(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.delete", description: "deleting the machine" }, () => s.componentManager.deleteComponent(params.id, params.scope || "user", this.context?.uid));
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

  @rpcMethod({ risk: "read", permission: "system-only", intents: ["what is connected to the VM", "which folders does the virtual machine see", "how big is the VM's disk"],
    description: "What is put into a VM or system container: installer discs (iso), shared folders and USB devices, each with its device name, and its disk's size (disk.atNextStart: a new size counts from the next start). `can` names the kinds it can take.",
    schema: z.object({ id: machineId, scope: MachineScope.optional() }) })
  async listDevices(params) {
    return (await this.service()).componentManager.devices.list(params.id, params.scope || "user", this.context?.uid);
  }

  @rpcMethod({ risk: "local-write", permission: "system-only", paths: { path: "read" }, check: "MachinesComponentRpc.listDevices", intents: ["put an ISO into the virtual machine", "insert the installer disc into the VM"],
    description: "Put an installer disc (a file ending in .iso) into a VM's drive, in place of the one in it. startFrom: the VM starts from the disc at its next start, not from its disk.",
    schema: z.object({ id: machineId, path: z.string().min(1).max(4096), startFrom: z.boolean().optional(), scope: MachineScope.optional(), answerWithinMs }).strict() })
  async insertIso(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.insert-iso", description: "inserting the installer disc" }, () => s.componentManager.devices.insertIso(params.id, params, params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ risk: "outward", permission: "system-only", paths: { path: "write-tree", guestPath: "none" }, check: "MachinesComponentRpc.listDevices", intents: ["share a folder with the virtual machine"],
    description: "Share one of the person's folders with a VM, at guestPath inside it. Programs in the VM can read it and, if it has a network, send it on. readOnly is true unless readOnly:false lets them also change everything in the folder.",
    schema: z.object({ id: machineId, path: z.string().min(1).max(4096), guestPath: z.string().min(2).max(1024), readOnly: z.boolean().optional(), scope: MachineScope.optional(), answerWithinMs }).strict() })
  async shareFolder(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.share-folder", description: "sharing the folder" }, () => s.componentManager.devices.shareFolder(params.id, params, params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ risk: "outward", permission: "system-only", check: "MachinesComponentRpc.listDevices", intents: ["connect a USB device to the virtual machine", "connect the USB stick to the VM", "let the virtual machine use my USB stick"],
    description: "Connect a USB device of this computer to a VM or system container, by its vendor:product id from SystemRpc.getHardwareInventory (usb). While it is connected there, this computer can't use it. USB_IN_USE: this computer has files of that disk open or runs from it; eject it first.",
    schema: z.object({ id: machineId, usb: z.string().regex(/^[0-9a-f]{4}:[0-9a-f]{4}$/iu), scope: MachineScope.optional(), answerWithinMs }).strict() })
  async connectUsb(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.connect-usb", description: "connecting the USB device" }, () => s.componentManager.devices.connectUsb(params.id, params, params.scope || "user", this.context?.uid));
  }

  @rpcMethod({ risk: "local-write", permission: "system-only", check: "MachinesComponentRpc.listDevices", intents: ["eject the ISO from the virtual machine", "stop sharing a folder with the VM"],
    description: "Eject an installer disc, stop sharing a folder or give a USB device back: `device` is its name from listDevices. The file, folder or device itself is not touched.",
    schema: z.object({ id: machineId, device: z.string().min(1).max(64), scope: MachineScope.optional(), answerWithinMs }).strict() })
  async removeDevice(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.remove-device", description: "removing the device" }, () => s.componentManager.devices.remove(params.id, params, params.scope || "user", this.context?.uid));
  }

  // A typed hardware input. It used to take any object, so {memoryMb: 2048} was
  // accepted, stored and never applied. The app command's short names (cpuCores, memoryMb,
  // memoryGb) are taken here too and turned into the stored form.
  @rpcMethod({ destinations: { "hardware.gpu": "none" }, permission: "system-only",
    intents: ["give the VM more memory", "set the VM CPU cores", "resize the virtual machine", "enlarge the VM's disk", "the virtual machine needs a larger disk"],
    check: "MachinesComponentRpc.get",
    description: "Update a VM or container's hardware: id, hardware {cpuCores?, memoryMb? | memoryGb?, diskGb?} (a disk can only grow; diskAtNextStart in the answer: the new size counts from the next start) (or the stored form {cpu: {cores}, memory: {sizeBytes, sizeString}, disk, gpu}).",
    schema: z.object({
      id: machineId,
      hardware: HardwareInput,
      scope: MachineScope.optional(), answerWithinMs
    })
  })
  async updateHardware(params) {
    const s = await this.service();
    return await s.operationManager.answerWithin(params.answerWithinMs, { type: "component.hardware", description: "changing the machine's hardware" }, () => s.componentManager.updateComponentHardware(params.id, storedHardware(params.hardware), params.scope || "user", this.context?.uid));
  }
}
