// The window of a VM had no way to insert or eject a disc, share a folder or connect a USB device after the VM was made.
// docs/usage.md, "Discs, folders and USB devices" and "Hardware and allocations".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { readFile } from "node:fs/promises";
import { MachinesMetricsView, changedHardware } from "../src/client/components/console/MachinesMetricsView.js";
import { formDom } from "./helpers/form-dom.js";

const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
const GIB = 1024 ** 3;
const VM = { id: "c1", name: "vm", runtimeType: "incus-vm", live: { health: "running" }, hardware: { cpu: { cores: 2 }, memory: { sizeBytes: 4 * GIB }, disk: { sizeBytes: 20 * GIB } } };

describe("discs, folders and USB devices of an open machine", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom, view, commands, inside, answer, picked;
  const one = selector => dom.container.querySelector(selector);
  const click = async selector => { await one(selector).fire("click"); await settle(); };
  const text = () => dom.container.all().map(el => el.text).join(" ");

  const open = async (component = VM, can = ["iso", "folder", "usb"]) => {
    const host = {
      t: words => words, components: [component], environments: [],
      rpc: async (method) => {
        if (method === "MachinesComponentRpc.listDevices") return { can, devices: structuredClone(inside) };
        if (method === "SystemRpc.getHardwareInventory") return { usb: [{ description: "Bus 001 Device 002: ID 046d:c52b Unifying <b>Receiver</b>" }, { description: "Bus 001 Device 001: ID 1d6b:0002 Linux root hub" }] };
        return null;
      },
      showFileSelectorDialog: async () => picked,
      executeCommand: async (id, input) => { commands.push([id, input]); return answer(id, input); },
      updateComponentHardware: async (id, input) => answer("hardware", input)
    };
    view = new MachinesMetricsView(host, { showCapabilityBar: false });
    view.component = component;
    view.mount(dom.container);
    await settle();
  };

  beforeEach(() => {
    dom = formDom();
    globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} };
    commands = []; inside = []; answer = () => ({}); picked = null;
  });
  afterEach(() => { view?.destroy(); Object.assign(globalThis, before); });

  test("a disc is inserted, started from and ejected", async () => {
    await open();
    expect(text()).toContain("Nothing is connected.");
    picked = "/home/me/win.iso";
    answer = () => { inside = [{ device: "install_media", kind: "iso", path: picked, startsFrom: false }]; };
    await click(".action-insert-disc");
    expect(commands).toEqual([["machines.component.iso.insert", { id: "c1", path: picked }]]);
    expect(text()).toContain("/home/me/win.iso");
    one(".action-start-from").checked = true;
    await one(".action-start-from").fire("change"); await settle();
    expect(commands[1]).toEqual(["machines.component.iso.insert", { id: "c1", path: picked, startFrom: true }]);
    answer = () => { inside = []; };
    await click(".action-remove-device");
    expect(commands[2]).toEqual(["machines.component.device.detach", { id: "c1", device: "install_media" }]);
    expect(text()).toContain("Nothing is connected.");
  });

  test("closing the file chooser changes nothing", async () => {
    await open();
    await click(".action-insert-disc"); await click(".action-choose-folder");
    expect(commands).toEqual([]);
    expect(one("#machine-folder-place")).toBe(null);
  });

  test("a folder that is being set up survives news about the machine and a refusal, which is said", async () => {
    await open();
    picked = "/home/me/My Work";
    await click(".action-choose-folder");
    expect(one("#machine-folder-place").value).toBe("/mnt/My-Work");
    one("#machine-folder-place").value = "/srv/work";
    expect(one("#machine-folder-read-only").checked).toBe(true);
    one("#machine-folder-read-only").checked = false;
    inside = [{ device: "usb_0", kind: "usb", usb: "1050:0407" }];
    view.setComponent({ ...VM, live: { health: "running", ipv4: "10.0.0.2" } }); await settle();
    expect(one("#machine-folder-place").value).toBe("/srv/work");
    answer = () => { throw Object.assign(new Error("Only a folder of your own that you may change can be shared."), { code: "FOLDER_NOT_YOURS" }); };
    await click(".action-share");
    expect(commands[0]).toEqual(["machines.component.folder.add", { id: "c1", path: picked, guestPath: "/srv/work", readOnly: false }]);
    expect(one("[role='alert']").text).toBe("Only a folder of your own that you may change can be shared.");
    expect(one("#machine-folder-place").value).toBe("/srv/work");
  });

  test("the engine's own words are never shown", async () => {
    await open();
    answer = () => { throw new Error("Incus PATCH /1.0/instances/x error: boom"); };
    await click(".action-choose-usb");
    expect(dom.container.querySelectorAll(".usb-pill").map(pill => pill.dataset.usb)).toEqual(["046d:c52b"]);
    expect(dom.container.all().some(el => el.tag === "b")).toBe(false);
    await click(".usb-pill");
    expect(commands[0]).toEqual(["machines.component.usb.connect", { id: "c1", usb: "046d:c52b" }]);
    expect(one("[role='alert']").text).toBe("This could not be changed. Try again.");
  });

  test("a system container offers USB only, an app container nothing", async () => {
    await open({ ...VM, runtimeType: "incus-container" }, ["usb"]);
    expect([one(".action-insert-disc"), one(".action-choose-folder")]).toEqual([null, null]);
    expect(one(".action-choose-usb")).not.toBe(null);
    view.destroy();
    await open({ ...VM, runtimeType: "podman-container" }, []);
    expect(one(".machines-devices").hidden).toBe(true);
    expect(one("#comp-hw-disk")).toBe(null);
  });

  test("the disk's size is sent when it is changed, and why it was refused or when it counts is said", async () => {
    expect(changedHardware({ cpuCores: 2, memoryMb: 4096, diskGb: 20 }, "2", "4096", "40")).toEqual({ diskGb: 40 });
    await open();
    expect(one("#comp-hw-disk").value).toBe("20");
    one("#comp-hw-disk").value = "10";
    answer = () => { throw Object.assign(new Error("A disk can only be made larger. Making it smaller would lose what is in it."), { code: "DISK_SMALLER" }); };
    await click(".action-save-hw");
    expect(one(".machine-hw-said").textContent).toBe("A disk can only be made larger. Making it smaller would lose what is in it.");
    one("#comp-hw-disk").value = "40";
    answer = () => ({ applied: true, diskAtNextStart: true });
    await click(".action-save-hw");
    expect(one(".machine-hw-said").textContent).toBe("The disk gets its new size when the machine starts the next time.");
  });

  test("every refusal a person can read has its words in the five languages", async () => {
    const read = file => readFile(new URL(file, import.meta.url), "utf8");
    const source = await read("../src/server/services/machines/managers/ComponentDevices.js");
    const texts = [...source.matchAll(/refusal\("[A-Z_]+", "([^"]+)"\)|_own\(\w+, "([^"]+)"\)/gu)].map(match => match[1] || match[2]);
    expect(texts.length).toBeGreaterThan(14);
    for (const language of ["en", "es", "ar", "ta", "hi"]) {
      const words = JSON.parse(await read(`../../system-ui-server/src/client/i18n/${language}.json`));
      expect(texts.filter(text => !words[text])).toEqual([]);
    }
  });
});
