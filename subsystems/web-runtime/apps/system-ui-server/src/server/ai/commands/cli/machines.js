// `machines`: local compute (environments, workloads, containers and VMs, blueprints, images, background
// operations), one definition for os-cfg and the Assistant's `os` tool (CliGroup.js). Each command is one
// call on a Machines*Rpc class (src/server/rpc/Machines*Rpc.js).
// No resource scope: an environment, workload or component gets its id from the service when created,
// and ResourceScopes keys a grant on an id the first call already names.
import { defineCliGroup, defined, num, asksAgain } from "./CliGroup.js";

const networkOption = { flag: "--network <mode>", description: "Network for all Linux or Wine Box apps (on or off). Defaults to on. Package downloads are separate." };
const foldersOption = { flag: "--folders <list>", description: "Replace folder access for every app. Use home-relative paths with :ro or :rw, separated by commas (Documents:rw,Work:ro), or none." };
function parseFolders(value) {
  if (value === undefined) return undefined;
  if (value === "none") return [];
  return value.split(",").map(item => {
    const match = /^([^:]+):(ro|rw)$/.exec(item);
    if (!match) throw new Error("Use Folder:ro or Folder:rw");
    return { id: match[1], mode: match[2] };
  });
}
const scope = { flag: "--scope <scope>", description: "user or device", default: "user" };
const force = { flag: "-f, --force", description: "Force immediate stop" };
const id = (what) => ({ args: ["id"], argDescriptions: { id: `The ${what} id` } });
const scoped = (a, extra = {}) => ({ ...extra, scope: a.scope || "user" });

const env = "MachinesEnvironmentRpc";
const workload = "MachinesWorkloadRpc";
const component = "MachinesComponentRpc";
const blueprint = "MachinesBlueprintRpc";
const image = "MachinesImageRpc";
const operation = "MachinesOperationRpc";
const network = "MachinesNetworkRpc";
const list = (v) => (v ? String(v).split(",").map((s) => s.trim()).filter(Boolean) : undefined);

/** A component's image source: an Incus alias from the "images" remote, else an OCI reference. */
function sourceOf(runtimeType, ref, sourceType) {
  const incus = String(runtimeType).startsWith("incus");
  const type = sourceType || (incus ? "local" : "oci");
  return incus ? { type, alias: ref, reference: ref, remote: "images", vm: runtimeType === "incus-vm" } : { type, reference: ref };
}

function hardwareOf(a) {
  const hardware = {};
  if (a.memory) hardware.memory = { sizeString: a.memory };
  if (a.cores) hardware.cpu = { cores: num(a.cores) };
  if (a.disk) hardware.disk = { sizeString: a.disk };
  if (a.gpu) hardware.gpu = { type: a.gpu };
  return Object.keys(hardware).length ? hardware : undefined;
}

export const MACHINES_CLI = defineCliGroup({
  namespace: "machines",
  rpcClass: env,
  description: "Manage local compute environments, workloads, containers, and virtual machines",
  docs: "agent.machines",
  reference: "summary",
  subgroups: {
    box: "Private application Boxes",
    environment: { description: "Manage compute environments", aliases: ["env"] },
    workload: { description: "Manage composed workloads", aliases: ["wl"] },
    component: { description: "Manage compute components", aliases: ["comp"] },
    blueprint: { description: "Manage workload blueprints", aliases: ["bp"] },
    image: "Manage VM and container images",
    operation: { description: "Inspect asynchronous background tasks", aliases: ["op"] },
    network: { description: "Isolated-egress networks for untrusted guests", aliases: ["net"] },
  },
  samples: { distro: "ubuntu", id: "env-1", name: "dev", environmentId: "env-1", workloadId: "wl-1", runtimeType: "podman-container", image: "docker.io/library/alpine:latest",
    blueprintId: "bp-1", network: "appmage-trial", type: "oci", reference: "docker.io/library/alpine:latest", category: "oci" },
  commands: {
    "box list": { description: "List private application Boxes and their default status", intents: ["list my application boxes", "show my boxes and their access settings"], risk: "read", rpcClass: component, rpc: "listBoxes", options: [{ flag: "--details", description: "Include installed apps and assigned access" }], params: a => a?.details ? { details: true } : {} },
    "box recoveries": { description: "List scanned Box homes for recovery into a fresh Box", risk: "read", rpcClass: component, rpc: "listBoxRecoveries", params: () => ({}) },
    "box create": { allowance: asksAgain("sets up software that runs, with access the person chooses"), description: "Create a Box. Default Linux and Wine Boxes share standard folders read/write.", risk: "local-write", args: ["distro"], argDescriptions: { distro: "ubuntu, arch, android or wine" },
      options: [foldersOption, networkOption, { flag: "--restore <key>", description: "Use the exact scanned home key from box recoveries with its matching distro and no project" }, { flag: "--variant <variant>", description: "Android image for this device (vanilla or gapps)" }, { flag: "--name <name>", description: "Unique Box name" }, { flag: "--project <id>", description: "Grant every app in this named Box read access to one managed project" }, { flag: "--workload <id>", description: "Owning workload ID" }],
      rpcClass: component, rpc: "createBox", params: a => defined({ profile: a.distro, network: a.network, folders: parseFolders(a.folders), restore: a.restore, variant: a.variant, name: a.name, project: a.project, workloadId: a.workload }) },
    "box configure": { allowance: asksAgain("sets up software that runs, with access the person chooses"), examples: [{ args: { name: "dev", display: "off" } }], description: "Change Box access, sound, microphone, camera, Android idle or a Windows app’s version", risk: "local-write", args: ["name"],
      argDescriptions: { name: "Box name or ID" },
      options: [foldersOption, networkOption,
        { flag: "--installation <id>", description: "Wine installation ID from Box details. Supply with --windows-version." },
        { flag: "--windows-version <version>", description: "Set win7, win10 or win11 for this installation. Close the app first." },
        { flag: "--lifecycle <policy>", description: "Android idle policy (balanced or always)" },
        { flag: "--display <mode>", description: "Wayland access for every app in a stopped Linux Box (on or off)" },
        { flag: "--project <project>", description: "Grant every app read-only access to this managed project" },
        { flag: "--clear-project", description: "Revoke the current project grant" },
        { flag: "--sound <mode>", description: "Sound for an Android, Wine or graphical Linux Box (on or off); applies at once" },
        { flag: "--microphone <mode>", description: "Microphone for an Android, Wine or graphical Linux Box (on or off; off by default)" },
        { flag: "--camera <mode>", description: "Camera for an Android, Wine or graphical Linux Box (on or off; off by default; Android applies it at its next start)" }],
      rpcClass: component, rpc: "configureBox", params: a => {
        if (Boolean(a.installation) !== Boolean(a.windowsVersion)) throw new Error("Choose an installation and a Windows version");
        if ([a.installation, a.folders, a.network, a.lifecycle, a.display, a.sound, a.microphone, a.camera, a.project, a.clearProject].filter(Boolean).length !== 1) throw new Error("Choose one Box setting");
        return { name: a.name, ...(a.installation ? { installationId: a.installation, windowsVersion: a.windowsVersion } : a.network ? { network: a.network } : a.folders ? { folders: parseFolders(a.folders) } : a.display ? { display: a.display } : a.lifecycle ? { lifecycle: a.lifecycle } : a.sound ? { sound: a.sound } : a.microphone ? { microphone: a.microphone } : a.camera ? { camera: a.camera } : { project: a.clearProject ? null : a.project }) };
      } },
    "box desktop": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Open or focus a supported Box desktop", risk: "local-write", args: ["name"], argDescriptions: { name: "Box name or ID with desktop support" }, rpcClass: component, rpc: "openBoxDesktop", params: a => ({ name: a.name }) },
    "box start": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Start a stopped Box", risk: "local-write", args: ["name"], argDescriptions: { name: "Box name or ID" }, rpcClass: component, rpc: "startBox", params: a => ({ name: a.name }) },
    "box stop": { description: "Stop a Box and running processes", risk: "destructive", args: ["name"], argDescriptions: { name: "Box name or ID" }, rpcClass: component, rpc: "stopBox", params: a => ({ name: a.name }) },
    "box enter": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Open Terminal in a Box", risk: "local-write", args: ["name"], argDescriptions: { name: "Box name or ID" }, rpcClass: component, rpc: "enterBox", params: a => ({ name: a.name }) },
    "box delete": { description: "Permanently delete a Box and its private files", risk: "destructive", args: ["name"], argDescriptions: { name: "Box name or ID" }, rpcClass: component, rpc: "deleteBox", params: a => ({ name: a.name }) },

    "environment list": { description: "Compute environments", risk: "read", options: [scope], rpc: "list", params: (a) => scoped(a) },
    "environment create": { allowance: asksAgain("sets up software that runs, with access the person chooses"),
      description: "Create a compute environment", risk: "local-write", args: ["name"],
      options: [{ flag: "-d, --description <desc>", description: "Environment description", default: "" }, scope],
      rpc: "create", params: (a) => scoped(a, { name: a.name, description: a.description ?? "" }),
    },
    "environment inspect": { description: "One environment", risk: "read", ...id("environment"), options: [scope], rpc: "get", params: (a) => scoped(a, { id: a.id }) },
    "environment delete": { description: "Delete an environment and what runs in it", risk: "destructive", ...id("environment"), options: [scope], rpc: "delete", params: (a) => scoped(a, { id: a.id }) },

    "workload list": { description: "Workloads (all, or one environment's)", risk: "read", rpcClass: workload, args: ["[environmentId]"], options: [scope],
      rpc: "list", params: (a) => scoped(a, defined({ environmentId: a.environmentId })) },
    "workload create": { allowance: asksAgain("sets up software that runs, with access the person chooses"),
      description: "Create a workload in an environment", risk: "local-write", rpcClass: workload, args: ["environmentId", "name"],
      options: [{ flag: "-d, --description <desc>", description: "Workload description", default: "" }, scope],
      rpc: "create", params: (a) => scoped(a, { environmentId: a.environmentId, name: a.name, description: a.description ?? "" }),
    },
    "workload start": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Start a workload", risk: "local-write", rpcClass: workload, ...id("workload"), options: [scope], rpc: "start", params: (a) => scoped(a, { id: a.id }) },
    "workload stop": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Stop a workload", risk: "local-write", rpcClass: workload, ...id("workload"), options: [force, scope],
      rpc: "stop", params: (a) => scoped(a, { id: a.id, force: Boolean(a.force) }) },
    "workload restart": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Restart a workload", risk: "local-write", rpcClass: workload, ...id("workload"), options: [scope], rpc: "restart", params: (a) => scoped(a, { id: a.id }) },
    "workload delete": { description: "Delete a workload and its components", risk: "destructive", rpcClass: workload, ...id("workload"), options: [scope], rpc: "delete", params: (a) => scoped(a, { id: a.id }) },
    "workload export": { allowance: asksAgain("writes a whole machine out as a large file"),
      description: "Save a workload as a blueprint", risk: "local-write", rpcClass: workload, ...id("workload"),
      options: [{ flag: "-n, --name <blueprintName>", description: "Blueprint name" }, scope],
      rpc: "saveAsBlueprint", params: (a) => scoped(a, defined({ id: a.id, blueprintName: a.name })),
    },

    "component list": { description: "Components (all, or one workload's)", risk: "read", rpcClass: component, args: ["[workloadId]"], options: [scope],
      rpc: "list", params: (a) => scoped(a, defined({ workloadId: a.workloadId })) },
    "component create": { allowance: asksAgain("sets up software that runs, with access the person chooses"),
      description: "Create a container or VM (podman-container, incus-container, incus-vm) in a workload", risk: "local-write", rpcClass: component,
      args: ["environmentId", "workloadId", "name", "runtimeType", "image"],
      options: [scope, { flag: "--ephemeral", description: "Throwaway VM or system container: it and its disk are deleted when it stops or this computer restarts" },
        { flag: "--source-type <type>", description: "Source type: oci | local | incus-remote | iso | none", default: "" },
        { flag: "--runtime-name <name>", description: "Explicit engine instance name (Incus/Podman)" }, { flag: "--memory <size>", description: "Memory size string, e.g. 4GiB" },
        { flag: "--cores <n>", description: "vCPU cores" }, { flag: "--disk <size>", description: "Disk size string, e.g. 20GiB" },
        { flag: "--gpu <type>", description: "GPU type: virgl | none" }, { flag: "--owner <user>", description: "Owner username" }],
      rpc: "create",
      params: (a) => scoped(a, defined({ environmentId: a.environmentId, workloadId: a.workloadId, name: a.name, runtimeType: a.runtimeType,
        source: sourceOf(a.runtimeType, a.image, a.sourceType), runtimeName: a.runtimeName || undefined, hardware: hardwareOf(a),
        ephemeral: a.ephemeral ? true : undefined, ownerUser: a.owner || undefined })),
    },
    "component start": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Start a container or VM", risk: "local-write", rpcClass: component, ...id("component"), options: [scope], rpc: "start", params: (a) => scoped(a, { id: a.id }) },
    "component stop": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Stop a container or VM; its disk is kept (a throwaway one is refused: delete it instead)", risk: "local-write", rpcClass: component, ...id("component"), options: [force, scope],
      rpc: "stop", params: (a) => scoped(a, { id: a.id, force: Boolean(a.force) }) },
    "component restart": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Restart a container or VM", risk: "local-write", rpcClass: component, ...id("component"), options: [scope], rpc: "restart", params: (a) => scoped(a, { id: a.id }) },
    "component delete": { description: "Delete a container or VM", risk: "destructive", rpcClass: component, ...id("component"), options: [scope], rpc: "delete", params: (a) => scoped(a, { id: a.id }) },

    "blueprint list": { description: "Saved workload blueprints", risk: "read", rpcClass: blueprint, options: [scope], rpc: "list", params: (a) => scoped(a) },
    "blueprint apply": { allowance: asksAgain("sets up software that runs, with access the person chooses"), description: "Create a blueprint's workload in an environment", risk: "local-write", rpcClass: blueprint, args: ["blueprintId", "environmentId"], options: [scope],
      rpc: "apply", params: (a) => scoped(a, { blueprintId: a.blueprintId, environmentId: a.environmentId }) },
    "blueprint delete": { description: "Delete a blueprint", risk: "destructive", rpcClass: blueprint, ...id("blueprint"), options: [scope], rpc: "delete", params: (a) => scoped(a, { id: a.id }) },

    "image list": { description: "Local VM and container images (all, or one category)", risk: "read", rpcClass: image, args: ["[category]"],
      rpc: "list", params: (a) => defined({ category: a.category }) },
    "image pull": { allowance: asksAgain("downloads a system image from the internet"), description: "Download an image (type: oci, incus-container, incus-vm)", risk: "local-write", rpcClass: image, args: ["type", "reference"],
      rpc: "pull", params: (a) => ({ type: a.type, reference: a.reference }) },
    "image delete": { description: "Delete a local image", risk: "destructive", rpcClass: image, args: ["type", "id"], rpc: "delete", params: (a) => ({ type: a.type, id: a.id }) },

    "operation list": { description: "Background operations (pulls, creates) and their state", risk: "read", rpcClass: operation, rpc: "list", params: () => ({}) },
    "operation inspect": { description: "One background operation", risk: "read", rpcClass: operation, ...id("operation"), rpc: "get", params: (a) => ({ id: a.id }) },
    "network isolate": {
      description: "Create or reconcile a network whose guests reach only the internet (administrator)",
      risk: "privileged", rpcClass: network, args: ["network"], argDescriptions: { network: "Incus bridge name (created if missing)" },
      options: [{ flag: "--site <cidrs>", description: "This site's public addresses, comma-separated, or 'none' if it has none", default: "" },
        { flag: "--acl <name>", description: "ACL name", default: "" },
        { flag: "--deny <cidrs>", description: "Extra ranges to drop, comma-separated", default: "" },
        { flag: "--turn-ports <ports>", description: "STUN/TURN ports, comma-separated (default 3478,5349)", default: "" },
        { flag: "--dns <ips>", description: "Public DNS resolvers for guests, comma-separated", default: "" }],
      rpc: "isolate", params: (a) => defined({ network: a.network, acl: a.acl || undefined,
        site: a.site === "none" ? { notApplicable: true } : (a.site ? { publicAddresses: list(a.site) } : undefined),
        extraDeny: list(a.deny), turnPorts: list(a.turnPorts), dnsUpstreams: list(a.dns) }),
    },
    "network status": { description: "Whether a network isolates its guests, and why not", risk: "read", rpcClass: network, args: ["network"],
      argDescriptions: { network: "Incus bridge name" }, rpc: "status", params: (a) => ({ network: a.network }) },
    "operation cancel": { allowance: asksAgain("starts or stops a machine or the software in it"), description: "Cancel a background operation", risk: "local-write", rpcClass: operation, ...id("operation"), rpc: "cancel", params: (a) => ({ id: a.id }) },
  },
});
