// Programs in a machine can read, send on and change what it is given. So sharing a folder with one and connecting a USB device
// are asked about on every route, in every profile and mode (ai/permissions/MachineAccess.js). The Developer profile did both
// without a question, and a machine or blueprint made with folders was the same grant under another name.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";

const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, {}, { info() {}, warn() {}, error() {}, debug() {}, event() {} });
loop.toolRegistry.discovery.contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set(), userText: "" };
const target = { appId: "org.appmage.Machines" };
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const rpc = (method, params) => [["os_rpc_call", { method, params }], ["run_shell_command", { command: `os-cfg rpc call ${method} ${quote(JSON.stringify(params))}` }]];
const app = (id, value) => [["os_semantic_ui", { kind: "command", id, target, value }], ["os_rpc_call", { method: "UiControllerRpc.executeSemantic", params: { target, operation: { kind: "command", id, value } } }]];
const shell = (command) => [["run_shell_command", { command }]];

const made = { environmentId: "e", workloadId: "w", name: "vm", runtimeType: "incus-vm", source: { type: "none" } };
const mounts = [{ host: "/home/u/Work", container: "/mnt/work", readOnly: true }], usbDevices = [{ vendorId: "1050", productId: "0407" }];
const opened = [{ devices: [{ path: "/dev/ttyUSB0" }] }, { networkMode: "host" }, { ports: [{ host: 8080, container: 80, openToNetwork: true }] }];
const ASKS = {
  "sharing a folder": [...rpc("MachinesComponentRpc.shareFolder", { id: "c", path: "/home/u/Work", guestPath: "/mnt/work" }), ...app("machines.component.folder.add", { id: "c", path: "/home/u/Work", guestPath: "/mnt/work" }),
    ...shell("os-cfg machines component share-folder c /home/u/Work /mnt/work")],
  "sharing it for reading only": rpc("MachinesComponentRpc.shareFolder", { id: "c", path: "/home/u/Work", guestPath: "/mnt/work", readOnly: true }),
  "connecting a USB device": [...rpc("MachinesComponentRpc.connectUsb", { id: "c", usb: "1050:0407" }), ...app("machines.component.usb.connect", { id: "c", usb: "1050:0407" }), ...shell("os-cfg machines component connect-usb c 1050:0407")],
  "a new machine with a folder or a device": [{ mounts }, { usbDevices }].flatMap((more) => [...rpc("MachinesComponentRpc.create", { ...made, ...more }), ...app("machines.component.create", { ...made, ...more })]),
  "a new container with a device file, this computer's network or a port for the whole network": opened.flatMap((more) => [...rpc("MachinesComponentRpc.create", { ...made, runtimeType: "podman-container", ...more }), ...app("machines.component.create", { ...made, runtimeType: "podman-container", ...more })]),
  "a blueprint of one": rpc("MachinesBlueprintRpc.save", { blueprint: { id: "b", metadata: { name: "b" }, components: [{ ...made, mounts }] } }),
  "a blueprint of an open one": opened.flatMap((more) => [...rpc("MachinesBlueprintRpc.save", { blueprint: { id: "b", metadata: { name: "b" }, components: [{ ...made, ...more }] } }), ...app("machines.blueprint.create", { blueprint: { name: "b", components: [{ ...made, ...more }] } })])
};
const risk = async ([tool, args]) => (await loop._operationRisk(tool, args, scope))?.risk;
const decide = async ([tool, args], profile, mode) => {
  loop.policyByThread.set("t", { mode, profile });
  return loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope)).decision;
};

test("a machine gets a folder or a USB device only after a question, on every route", async () => {
  for (const [what, calls] of Object.entries(ASKS)) for (const call of calls) {
    const say = `${what}: ${JSON.stringify(call).slice(0, 200)}`;
    assert.equal(await risk(call), "outward", say);
    for (const profile of BUILT_IN_PROFILES) for (const mode of ["assisted", "auto", "locked"]) assert.notEqual(await decide(call, profile, mode), "allow", `${profile.id}, ${mode}, ${say}`);
  }
});

test("a machine without them is made as before", async () => {
  for (const call of [...rpc("MachinesComponentRpc.create", { ...made, mounts: [], usbDevices: [], devices: [], networkMode: "bridge", ports: [{ host: 8080, container: 80, protocol: "tcp", openToNetwork: false }] }), ...app("machines.component.create", made)]) assert.equal(await risk(call), "local-write", JSON.stringify(call));
});
