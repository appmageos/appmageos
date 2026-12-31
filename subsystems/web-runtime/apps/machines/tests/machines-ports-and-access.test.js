// A forwarded port answered on every address of the computer, so the whole network reached it although nobody had chosen that. A
// VM was offered a port the engine refuses for VMs. A port given as UDP became TCP in a system container.
import { test, expect, describe } from "bun:test";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";
import { IncusProvider } from "../../system-ui-server/src/server/services/machines/providers/IncusProvider.js";
import { ComponentManager } from "../src/server/services/machines/managers/ComponentManager.js";
import { BlueprintManager } from "../src/server/services/machines/managers/BlueprintManager.js";
import { ComponentSchema } from "../src/server/services/machines/types/MachinesTypes.js";
import { OPENS } from "../../system-ui-server/src/server/ai/permissions/MachineAccess.js";
import { refusalWords } from "../src/client/MachinesWords.js";

const ports = [{ host: 8080, container: 80 }, { host: 5353, container: 53, protocol: "udp" }, { host: 9000, container: 90, openToNetwork: true }];

describe("a forwarded port is for this computer only, unless opening it was chosen", () => {
  test("app container", async () => {
    let sent;
    const provider = new PodmanProvider();
    provider._request = async (method, _path, body) => { if (method === "POST") sent ??= body; return { Id: "x" }; };
    await provider.createInstance({ name: "a", source: { reference: "alpine" }, ports });
    expect(sent.portmappings).toEqual([{ host_ip: "127.0.0.1", host_port: 8080, container_port: 80, protocol: "tcp" }, { host_ip: "127.0.0.1", host_port: 5353, container_port: 53, protocol: "udp" },
      { host_ip: "0.0.0.0", host_port: 9000, container_port: 90, protocol: "tcp" }]);
  });

  test("system container", async () => {
    let sent;
    const provider = new IncusProvider();
    provider._request = async (method, path, body) => { if (method === "POST" && path.startsWith("/1.0/instances")) sent ??= body; return {}; };
    await provider.createInstance({ name: "a", runtimeType: "incus-container", source: { type: "none" }, ports }).catch(() => {});
    const proxies = Object.values(sent.devices).filter(device => device.type === "proxy").map(({ listen, connect }) => [listen, connect]);
    expect(proxies).toEqual([["tcp:127.0.0.1:8080", "tcp:127.0.0.1:80"], ["udp:127.0.0.1:5353", "udp:127.0.0.1:53"], ["tcp:0.0.0.0:9000", "tcp:127.0.0.1:90"]]);
  });
});

test("what a kind of machine can't have is refused with a sentence, before anything is made or kept", async () => {
  const kept = [];
  const store = { saveComponent: async item => { kept.push(item); return item; }, saveBlueprint: async item => { kept.push(item); return item; } };
  const machines = new ComponentManager({ metadataStore: store, stateStore: {} }), blueprints = new BlueprintManager({ metadataStore: store });
  const none = { environmentId: "e", workloadId: "w", name: "m", source: { type: "none" } };
  const cases = [
    [{ runtimeType: "incus-vm", ports: [ports[0]] }, "VM_NO_PORTS"], [{ runtimeType: "incus-vm", networkMode: "host" }, "APP_CONTAINER_ONLY"],
    [{ runtimeType: "incus-container", devices: [{ path: "/dev/ttyUSB0" }] }, "APP_CONTAINER_ONLY"], [{ runtimeType: "podman-container", usbDevices: [{ vendorId: "1050", productId: "0407" }] }, "USB_NOT_IN_APP_CONTAINER"]
  ];
  for (const [more, code] of cases) {
    const error = await machines.createComponent({ ...none, ...more }, "user", 1000).catch(caught => caught);
    expect(error.code).toBe(code);
    expect(refusalWords(error, text => text)).toBe(error.message);
  }
  const blueprint = component => ({ id: "b", metadata: { name: "b" }, components: [{ name: "m", runtimeType: "podman-container", source: { type: "oci", reference: "alpine" }, ...component }] });
  await expect(blueprints.saveBlueprint(blueprint({ runtimeType: "incus-vm", ports: [{ guestPort: 80 }] }))).rejects.toMatchObject({ code: "VM_NO_PORTS" });
  for (const open of [{ mounts: [{ host: "/a", container: "/b" }] }, { usbDevices: [{ vendorId: "1", productId: "2" }] }, { devices: [{ path: "/dev/ttyUSB0" }] }, { networkMode: "host" }, { ports: [{ guestPort: 80, openToNetwork: true }] }]) {
    await expect(blueprints.saveBlueprint(blueprint(open))).rejects.toMatchObject({ code: "BLUEPRINT_NO_ACCESS" });
  }
  expect(kept).toEqual([]);
  await blueprints.saveBlueprint(blueprint({ ports: [{ guestPort: 80 }] }));
  expect(kept).toHaveLength(1);
});

// A new field of a machine is either asked about or named here, with a look at what it gives the programs inside.
const GIVES_NOTHING = ["id", "environmentId", "workloadId", "name", "runtimeType", "runtimeName", "box", "source", "hardware", "environmentVariables", "resourceIds", "dependencies", "labels", "lifecyclePolicy", "command", "createdAt", "updatedAt",
  "ephemeral", "throwaway", "neverMade", "closingPorts" /* only what its page says */, "sysexts" /* no engine reads it */, "security" /* strict: secure boot, TPM, containers inside an unprivileged one */, "ports" /* this computer only, see openToNetwork */,
  "ports.host", "ports.container", "ports.protocol", "security.secureboot", "security.tpm", "security.nesting"];
test("every field of a machine is asked about or known to give nothing", () => {
  const fields = (schema) => { let inner = schema; while (!inner.shape && (inner._def.innerType || inner._def.type?._def || inner.element)) inner = inner._def.innerType || inner.element || inner._def.type; return inner.shape || {}; };
  const top = fields(ComponentSchema);
  const names = [...Object.keys(top), ...["ports", "security"].flatMap(name => { const inner = Object.keys(fields(top[name])); expect(inner.length).toBeGreaterThan(2); return inner.map(field => `${name}.${field}`); })];
  expect(names.filter(name => !Object.hasOwn(OPENS, name.split(".").at(-1)) && !GIVES_NOTHING.includes(name))).toEqual([]);
});
