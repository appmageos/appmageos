// The create dialogs draw themselves again on every tab, filter, preset and size click, and when the catalogue arrives. What a
// person entered stays through that. It used to be emptied: the name changed, the ISO, folder and USB vanished, and a chosen
// disk setting went back to the default without a word.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { MachinesCreateVmDialog } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { MachinesCreateContainerDialog } from "../src/client/components/dialogs/MachinesCreateContainerDialog.js";
import { MachinesCreateSystemContainerDialog } from "../src/client/components/dialogs/MachinesCreateSystemContainerDialog.js";
import { MachinesPullImageDialog } from "../src/client/components/dialogs/MachinesPullImageDialog.js";
import { formDom } from "./helpers/form-dom.js";

const environments = [{ id: "e1", name: "Default" }, { id: "e2", name: "Lab" }];
const workloads = [{ id: "w1", name: "one", environmentId: "e1" }, { id: "w2", name: "two", environmentId: "e1" }, { id: "w3", name: "three", environmentId: "e2" }];
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe("create dialogs keep what was entered", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let created, asked, dom;

  const open = (Dialog, { catalog, yes = true } = {}) => {
    asked = [];
    created = [];
    const appClient = { callRpc: async () => { await catalog?.wait; return catalog?.items || []; } };
    const dialog = new Dialog({ appClient, container: dom.container, environments, workloads, app: { appClient, confirmDestructive: async (text) => { asked.push(text); return yes; }, createComponent: async (spec) => { created.push(spec); } } });
    Object.defineProperty(dialog, "t", { configurable: true, value: (text) => text });
    dialog.render();
    const one = (selector) => dom.container.querySelector(selector);
    return {
      one,
      click: (selector) => one(selector).fire("click"),
      type: (id, value) => { one(`#${id}`).value = value; return one(`#${id}`).fire("change"); },
      tick: (selector, on = true) => { one(selector).checked = on; return one(selector).fire("change"); }
    };
  };

  beforeEach(() => { dom = formDom(); globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });

  test("VM: by default it keeps its disk", async () => {
    const ui = open(MachinesCreateVmDialog);
    await ui.click(".action-submit");
    expect(created[0].ephemeral).toBe(false);
  });

  test("VM: the size, memory and cores the chosen system comes with are shown as chosen", async () => {
    const ui = open(MachinesCreateVmDialog);
    const chosen = () => dom.container.querySelectorAll(".pill-btn").filter(pill => pill.getAttribute("aria-pressed") === "true").map(pill => pill.text.trim());
    expect(chosen()).toEqual(["{count} cores", "4 GB", "25 GB"]);
    expect(dom.container.querySelectorAll(".disk-pill").map(pill => pill.dataset.disk)).toEqual(["10GiB", "20GiB", "25GiB", "40GiB", "80GiB"]);
    await dom.container.querySelectorAll(".os-catalog-card").find(card => card.dataset.id === "alpine").fire("click");
    expect(chosen()).toEqual(["1 core", "512 MB", "5 GB"]);
    await ui.click(".action-submit");
    expect(created[0].hardware).toMatchObject({ cpu: { cores: 1 }, memory: { sizeString: "512MiB" }, disk: { sizeString: "5GiB" } });
  });

  test("VM: everything entered survives tabs, filters and size clicks, and is what gets created", async () => {
    const ui = open(MachinesCreateVmDialog);
    ui.type("vm-name", "tax-2026");
    ui.type("vm-workload", "w2");
    ui.tick("input[value='iso']");
    ui.type("vm-iso-path", "/home/me/win.iso");
    await ui.click("[data-tab='overlays']");
    ui.tick("input[value='throwaway']");
    ui.type("vm-mount-host", "/home/me/Projects");
    ui.type("vm-mount-guest", "/workspace");
    expect(ui.one("#vm-mount-read-only").checked).toBe(true);   // changing the folder is a choice
    ui.tick("#vm-mount-read-only", false);
    await ui.click("[data-tab='peripherals']");
    ui.type("vm-usb", "046d:c52b");
    ui.tick("#vm-nesting");
    await ui.click("[data-tab='compute']");
    ui.tick("#vm-3d", false);
    await ui.click("[data-cpus='8']");
    await ui.click("[data-ram='8GiB']");
    await ui.click("[data-disk='40GiB']");
    await ui.click("[data-filter='console']");
    await ui.click("[data-tab='general']");
    await ui.click(".action-submit");
    expect(created[0]).toMatchObject({
      name: "tax-2026", workloadId: "w2", ephemeral: true, source: { type: "iso", isoPath: "/home/me/win.iso" },
      hardware: { cpu: { cores: 8 }, memory: { sizeString: "8GiB" }, disk: { sizeString: "40GiB" }, gpu: { type: "none" } }, security: { nesting: true },
      mounts: [{ host: "/home/me/Projects", container: "/workspace", readOnly: false }], usbDevices: [{ vendorId: "046d", productId: "c52b" }]
    });
  });

  test("VM: another system brings its own hardware, keeps a typed name and replaces only a suggested one", async () => {
    const ui = open(MachinesCreateVmDialog);
    const suggested = ui.one("#vm-name").value;
    await ui.click("[data-tab='compute']");
    expect(ui.one("#vm-name").value).toBe(suggested);
    await ui.click(".os-catalog-card[data-id='ubuntu']");
    expect(ui.one("#vm-name").value).toStartWith("ubuntu-vm-");
    ui.type("vm-name", "mine");
    await ui.click(".os-catalog-card[data-id='fedora']");
    expect(ui.one("#vm-name").value).toBe("mine");
  });

  test("VM: the catalogue arriving while somebody types changes neither the text nor the cursor", async () => {
    let arrive;
    const item = { id: "ubuntu", variantKey: "virtual-machine", name: "Ubuntu", profile: "gui", source: { type: "incus-remote", alias: "ubuntu/24.04" } };
    const ui = open(MachinesCreateVmDialog, { catalog: { wait: new Promise(resolve => { arrive = resolve; }), items: [item] } });
    ui.type("vm-name", "half-typ");
    ui.one("#vm-name").focus();
    arrive(); await settle(); await settle();
    expect(ui.one("#vm-name").value).toBe("half-typ");
    expect(dom.document.activeElement).toBe(ui.one("#vm-name"));
  });

  test("app container: added ports and folders, variables and the command survive tabs and presets", async () => {
    const ui = open(MachinesCreateContainerDialog);
    ui.type("cnt-name", "shop");
    await ui.click("[data-tab='ports']");
    await ui.click(".action-add-port");
    const [first, row] = dom.container.querySelectorAll(".port-row");
    first.querySelector(".port-host").value = "8080"; first.querySelector(".port-container").value = "80";
    row.querySelector(".port-host").value = "8443"; row.querySelector(".port-container").value = "443";
    await ui.click("[data-tab='mounts']");
    await ui.click(".action-add-mount");
    ui.one(".mount-host").value = "/home/me/site"; ui.one(".mount-container").value = "/srv";
    await ui.click(".action-add-mount");
    const folder = dom.container.querySelectorAll(".mount-row")[1];
    folder.querySelector(".mount-host").value = "/home/me/data"; folder.querySelector(".mount-container").value = "/data"; folder.querySelector(".mount-ro").checked = false;
    await ui.click("[data-tab='env']");
    ui.type("cnt-envvars", "A=1\nB=2");
    ui.type("cnt-cmd", "npm start");
    ui.type("cnt-netmode", "host");
    await ui.click("[data-tab='basic']");
    await ui.click("[data-tag='docker.io/library/redis:7-alpine']");
    await ui.click(".action-submit");
    expect(created[0]).toMatchObject({
      name: "shop", source: { reference: "docker.io/library/redis:7-alpine" }, command: "npm start", networkMode: "host", environmentVariables: { A: "1", B: "2" },
      ports: [{ host: 8080, container: 80 }, { host: 8443, container: 443 }], mounts: [{ host: "/home/me/site", container: "/srv", readOnly: true }, { host: "/home/me/data", container: "/data", readOnly: false }]
    });
  });

  test("app container: what opens this computer is asked about first, and without a yes nothing is made", async () => {
    const open_ = { device: ui => ui.type("cnt-device", "/dev/ttyUSB0"), network: ui => ui.type("cnt-netmode", "host"),
      port: ui => { ui.one(".port-host").value = "8080"; ui.one(".port-container").value = "80"; ui.one(".port-open").checked = true; } };
    const words = { device: "/dev/ttyUSB0|{path}", network: "own network", port: "Others on your network" };
    for (const [what, choose] of Object.entries(open_)) for (const yes of [false, undefined, true]) {
      dom = formDom(); globalThis.document = dom.document;
      const ui = open(MachinesCreateContainerDialog, { yes: yes === undefined ? null : yes });
      ui.type("cnt-name", "x");
      choose(ui);
      await ui.click(".action-submit");
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatch(new RegExp(words[what].replace(/[{}]/gu, "\\$&"), "u"));
      expect(created).toHaveLength(yes === true ? 1 : 0);
    }
    expect(created[0].ports).toEqual([{ host: 8080, container: 80, protocol: "tcp", openToNetwork: true }]);
    dom = formDom(); globalThis.document = dom.document;
    const closed = open(MachinesCreateContainerDialog);
    closed.type("cnt-name", "x");
    closed.one(".port-host").value = "8080"; closed.one(".port-container").value = "80";
    await closed.click(".action-submit");
    expect(asked).toEqual([]);
    expect(created[0].ports).toEqual([{ host: 8080, container: 80, protocol: "tcp" }]);
  });

  test("system container: name, workload and sizes survive tabs; another environment offers its own workloads", async () => {
    const ui = open(MachinesCreateSystemContainerDialog);
    ui.type("sys-container-name", "build-box");
    ui.type("sys-workload-select", "w2");
    await ui.click("[data-tab='hardware']");
    ui.type("sys-cpus", "8");
    await ui.click("[data-tab='features']");
    ui.tick("#sys-nesting");
    await ui.click("[data-tab='distribution']");
    expect(ui.one("#sys-workload-select").value).toBe("w2");
    await ui.type("sys-env-select", "e2");
    expect(ui.one("#sys-workload-select").value).toBe("w3");
    await ui.click(".action-submit-sys");
    expect(created[0]).toMatchObject({ name: "build-box", environmentId: "e2", workloadId: "w3", hardware: { cpu: { cores: 8 } }, security: { nesting: true } });
  });

  test("the image dialog brings a hidden tab's text back", async () => {
    const ui = open(MachinesPullImageDialog);
    await ui.click("[data-mode='custom']");
    ui.type("custom-image-ref", "quay.io/me/app:1");
    await ui.click("[data-mode='registry']");
    await ui.click("[data-mode='custom']");
    expect(ui.one("#custom-image-ref").value).toBe("quay.io/me/app:1");
  });
});
