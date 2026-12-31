// A dialog is held for the keyboard and survives a click beside it, and what the app itself says goes through the translation.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { MachinesCreateVmDialog } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { MachinesCreateContainerDialog } from "../src/client/components/dialogs/MachinesCreateContainerDialog.js";
import { MachinesCreateSystemContainerDialog } from "../src/client/components/dialogs/MachinesCreateSystemContainerDialog.js";
import { MachinesPullImageDialog } from "../src/client/components/dialogs/MachinesPullImageDialog.js";
import { MachinesHeader } from "../src/client/components/MachinesHeader.js";
import { MachinesLaunchpadView } from "../src/client/components/views/MachinesLaunchpadView.js";
import { constructMachines } from "./helpers/construct-machines.js";
import { formDom } from "./helpers/form-dom.js";

describe("Machines dialogs", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom, keys;
  beforeEach(() => {
    dom = formDom(); keys = new Set();
    Object.assign(dom.document, { querySelector: () => null, addEventListener: (type, run) => type === "keydown" && keys.add(run), removeEventListener: (_type, run) => keys.delete(run) });
    globalThis.document = dom.document;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
  });
  afterEach(() => { Object.assign(globalThis, before); });
  const press = (key) => { for (const run of [...keys]) run({ key, target: dom.document.activeElement, preventDefault() {}, stopPropagation() {} }); };

  test("a click beside a dialog keeps it, Escape closes it", async () => {
    const machines = constructMachines();
    Object.assign(machines, { container: dom.container, t: (text) => text });
    machines.openOverlay(class { constructor({ container }) { this.container = container; } render() { this.container.innerHTML = `<input id="name" /><button>Create</button>`; } });
    const host = dom.container.children[0];
    await host.fire("click");
    expect(dom.container.children).toEqual([host]);
    expect(host.getAttribute("role")).toBe("dialog");
    press("Escape");
    expect(dom.container.children).toEqual([]);
    expect(keys.size).toBe(0);
  });

  test("a Box is offered in the header's New menu and on the Launchpad", async () => {
    const host = { t: (text) => text }, opened = [];
    new MachinesHeader(host, { onNewBox: () => opened.push("new") }).mount(dom.container);
    await dom.container.querySelector(".action-menu-box").fire("click");
    new MachinesLaunchpadView(host, { onOpenBoxes: () => opened.push("boxes"), onOpenScope: (scope) => opened.push(scope.type) }).mount(dom.container);
    for (const card of dom.container.querySelectorAll(".machines-launch-card")) await card.fire("click");
    expect(opened).toEqual(["new", "boxes", "blueprints", "images"]);
  });

  for (const [Dialog, words] of [
    [MachinesCreateVmDialog, ["1. OS & Catalog", "4. USB & Security", "Shared Base", "ISO Boot", "Custom Installer ISO Media", "8 cores"]],
    [MachinesCreateContainerDialog, ["Add Port", "Add Mount"]],
    [MachinesCreateSystemContainerDialog, ["Distribution", "Rootfs Disk", "Stable upstream package baseline"]],
    [MachinesPullImageDialog, ["Official Presets", "Custom URI / Registry", "Relational ACID database engine (~90MB)"]]
  ]) test(`${Dialog.name} says its own words in the person's language`, () => {
    const appClient = { callRpc: async () => [] };
    const dialog = new Dialog({ appClient, container: dom.container, environments: [{ id: "e", name: "Default" }], workloads: [], app: { appClient } });
    Object.defineProperty(dialog, "t", { configurable: true, value: (text, values = {}) => `«${text.replace(/\{(\w+)\}/g, (_all, name) => values[name])}»` });
    dialog.render();
    const shown = dom.container.all().map(el => el.text).join("\n");
    for (const word of words) expect(shown).toContain(`«${word}»`);
  });
});
