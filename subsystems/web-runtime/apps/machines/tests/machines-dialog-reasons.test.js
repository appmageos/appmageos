// A dialog that can't do its work says why, in a sentence, keeps what was entered and can be tried again. The button used to
// turn into "Failed", "Create Failed" or an engine's own words, and an empty name did nothing at all.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { formDom } from "./helpers/form-dom.js";
import { constructMachines } from "./helpers/construct-machines.js";
import { MachinesCreateVmDialog } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { MachinesCreateContainerDialog } from "../src/client/components/dialogs/MachinesCreateContainerDialog.js";
import { MachinesCreateSystemContainerDialog } from "../src/client/components/dialogs/MachinesCreateSystemContainerDialog.js";
import { MachinesCreateEnvironmentDialog } from "../src/client/components/dialogs/MachinesCreateEnvironmentDialog.js";
import { MachinesCreateWorkloadDialog } from "../src/client/components/dialogs/MachinesCreateWorkloadDialog.js";
import { MachinesEnvironmentPolicyDialog } from "../src/client/components/dialogs/MachinesEnvironmentPolicyDialog.js";
import { MachinesBlueprintDeployDialog } from "../src/client/components/dialogs/MachinesBlueprintDeployDialog.js";
import { MachinesPullImageDialog } from "../src/client/components/dialogs/MachinesPullImageDialog.js";
import { MachinesTerminalView } from "../src/client/components/console/MachinesTerminalView.js";

const environments = [{ id: "e1", name: "Default", policies: {} }];
const DIALOGS = [
  ["virtual machine", MachinesCreateVmDialog, ".action-submit", "#vm-name"], ["container", MachinesCreateContainerDialog, ".action-submit", "#cnt-name"],
  ["system container", MachinesCreateSystemContainerDialog, ".action-submit-sys", null], ["environment", MachinesCreateEnvironmentDialog, ".action-submit", "#env-name"],
  ["workload", MachinesCreateWorkloadDialog, ".action-submit", "#workload-name"], ["policies", MachinesEnvironmentPolicyDialog, ".action-save-policies", null],
  ["blueprint deployment", MachinesBlueprintDeployDialog, ".action-submit", null], ["image", MachinesPullImageDialog, ".action-submit-pull", null]
];

describe("dialogs say why", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom, fail, asked;
  beforeEach(() => { dom = formDom(); asked = 0; globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });

  const open = (Dialog) => {
    const app = constructMachines();
    Object.defineProperty(app, "t", { configurable: true, value: text => text });
    app.executeCommand = async () => { asked += 1; if (fail) throw fail; };
    app.appClient = { callRpc: async () => [], tx: { t: text => text } };
    const dialog = new Dialog({ app, appClient: app.appClient, container: dom.container, environments, environment: environments[0], workloads: [], blueprint: { id: "bp", name: "b", components: [] } });
    Object.defineProperty(dialog, "t", { configurable: true, value: text => text });
    dialog.render();
    return dom.container;
  };
  const said = () => dom.container.querySelector(".machines-dialog-said")?.textContent ?? null;

  for (const [name, Dialog, button, field] of DIALOGS) test(`${name}: the reason, and never an engine's own words`, async () => {
    const root = open(Dialog);
    if (field) root.querySelector(field).value = "mine";
    fail = Object.assign(new Error("There is no space left for this. Make the storage for virtual machines larger under Images, or delete something you don't need."), { code: "NO_SPACE" });
    await root.querySelector(button).fire("click");
    expect(asked).toBe(1);
    expect(said()).toBe(fail.message);
    expect(root.querySelector(button).disabled).toBe(false);
    if (field) expect(root.querySelector(field).value).toBe("mine");
    fail = new Error("Podman POST /v4.0.0/libpod error 500: boom");
    await root.querySelector(button).fire("click");
    expect(said()).toBe("This didn't work. Try again.");
    expect(root.querySelectorAll(".machines-dialog-said")).toHaveLength(1);
  });

  for (const [name, Dialog, button, field] of DIALOGS.filter(row => row[3])) test(`${name}: an empty name is asked for`, async () => {
    const root = open(Dialog);
    root.querySelector(field).value = "";
    await root.querySelector(button).fire("click");
    expect([asked, said()]).toEqual([0, "Enter a name."]);
    expect(dom.document.activeElement).toBe(root.querySelector(field));
  });

  test("a terminal whose machine could not be started doesn't pretend that it runs", async () => {
    const component = { id: "c1", name: "web", runtimeName: "am-c1-web", runtimeType: "podman-container", live: { health: "stopped" } };
    const host = { t: text => text, components: [component], appClient: {}, startComponent: async () => { asked += 1; return false; } };
    const view = new MachinesTerminalView(host);
    view.container = dom.container;
    view.component = component;
    view.render();
    await dom.container.querySelector(".action-start-and-connect").fire("click");
    expect(asked).toBe(1);
    expect(component.live.health).toBe("stopped");
    expect(dom.container.querySelector(".action-start-and-connect")).not.toBeNull();
  });
});
