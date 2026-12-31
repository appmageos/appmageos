// Blueprints. Three "built-in" ones were offered that existed only in the window: deploying them always failed, and the
// Assistant didn't see them. One made in the window took each machine's name for its image, so it could never be deployed
// either; one that asks for values could be deployed from nowhere; and nothing in the window saved a workload as one.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import MachinesService from "../src/server/services/MachinesService.js";
import { NO_ENGINE } from "./helpers/no-engine.js";
import { formDom } from "./helpers/form-dom.js";
import { machinesWindow } from "./helpers/machines-window.js";
import { MachinesBlueprintsView } from "../src/client/components/views/MachinesBlueprintsView.js";
import { MachinesCreateBlueprintDialog } from "../src/client/components/dialogs/MachinesCreateBlueprintDialog.js";
import { MachinesBlueprintDeployDialog } from "../src/client/components/dialogs/MachinesBlueprintDeployDialog.js";

const own = { id: "bp-mine", metadata: { name: "Shop", description: "web and data" }, components: [{ name: "db", runtimeType: "podman-container", source: { type: "oci", reference: "docker.io/library/postgres:16" } }],
  parameters: { password: { type: "string", required: true, description: "for the database" }, size: { type: "number", defaultValue: 2 } } };

describe("in the window", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom, commands;
  beforeEach(() => { dom = formDom(); commands = []; globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });
  const say = (text, values = {}) => Object.entries(values || {}).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
  const open = (Dialog, options = {}) => {
    const app = { refusal: error => error.message, createBlueprint: async blueprint => { commands.push(blueprint); }, deployBlueprint: async (...given) => { commands.push(given); } };
    const dialog = new Dialog({ app, appClient: {}, container: dom.container, environments: [{ id: "env", name: "Default" }], ...options });
    Object.defineProperty(dialog, "t", { configurable: true, value: say });
    dialog.render();
    return dialog;
  };
  const one = selector => dom.container.querySelector(selector), all = selector => dom.container.querySelectorAll(selector);

  test("only blueprints that exist are shown, each can be deleted, and an empty list says how to get one", () => {
    const view = new MachinesBlueprintsView({ t: say });
    view.container = dom.container;
    view.setBlueprints([]);
    expect(all(".action-deploy")).toHaveLength(0);
    expect(dom.container.textContent).toContain("No blueprints yet.");
    view.setBlueprints([own]);
    expect([all(".action-deploy").length, all(".action-del-bp").length]).toEqual([1, 1]);
  });

  test("a new blueprint keeps the image of each machine, and one without is not saved", async () => {
    open(MachinesCreateBlueprintDialog);
    one("#bp-name").value = "Shop";
    await one(".action-submit").fire("click");
    expect(one(".machines-dialog-said").textContent).toBe("Each machine needs a name and the image it is made from.");
    one(".item-name").value = "web";
    await one(".action-submit").fire("click");
    expect(commands).toEqual([]);
    expect(dom.document.activeElement).toBe(one(".item-image"));
    one(".item-image").value = "docker.io/library/nginx";
    await one(".action-add-stack-comp").fire("click");
    const [name, kind, image] = [".item-name", ".item-type", ".item-image"].map(selector => all(selector)[1]);
    Object.assign(name, { value: "vm" }); kind.value = "incus-vm"; image.value = "ubuntu/24.04";
    await one(".action-submit").fire("click");
    expect(commands[0].components).toEqual([{ name: "web", runtimeType: "podman-container", source: { type: "oci", reference: "docker.io/library/nginx" } },
      { name: "vm", runtimeType: "incus-vm", source: { type: "incus-remote", reference: "images:ubuntu/24.04" } }]);
  });

  test("a blueprint that needs a value asks for it, also when it was given on the other tab", async () => {
    open(MachinesBlueprintDeployDialog, { blueprint: own });
    await one(".action-submit").fire("click");
    expect([commands.length, one(".machines-dialog-said").textContent]).toEqual([0, "Enter a value for password."]);
    one("#bp-param-0").value = "secret";
    await one(".bp-tab-inspect").fire("click");
    await one(".action-submit").fire("click");
    expect(commands[0]).toEqual(["bp-mine", "env", [{ name: "password", value: "secret" }, { name: "size", value: "2" }]]);
  });
});

describe("the commands", () => {
  test("the Assistant sees what a blueprint makes and asks for, and gives the values in their own types", async () => {
    const applied = [];
    const w = await machinesWindow({ db: { blueprints: [own] }, handlers: { "MachinesBlueprintRpc.apply": (params, store) => { applied.push(params); const made = { id: "w9", environmentId: "env", name: "Shop", blueprintId: "bp-mine" }; store.workloads.push(made); return made; } } });
    const [row] = w.read("machines.inventory", { kind: "blueprints" }).rows;
    expect(row.machines).toEqual([{ name: "db", runtimeType: "podman-container", image: "docker.io/library/postgres:16" }]);
    expect(row.parameters.map(item => [item.name, item.required])).toEqual([["password", true], ["size", false]]);
    const input = { blueprintId: "bp-mine", environmentId: "env" };
    await expect(w.run("machines.blueprint.deploy", input)).rejects.toMatchObject({ code: "INVALID_COMMAND_INPUT", message: expect.stringContaining("password") });
    expect(applied).toEqual([]);
    await w.run("machines.blueprint.deploy", { ...input, parameters: [{ name: "password", value: "secret" }, { name: "size", value: "4" }] });
    expect(applied[0].parameters).toEqual({ password: "secret", size: 4 });
  });

  test("what the Assistant saves with variables, ports and order is what the service makes from it", async () => {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), "machines-bp-"));
    const service = new MachinesService({ getService: async () => null }, { availability: NO_ENGINE, baseDir, processUid: 1000 });
    await service.start();
    try {
      const w = await machinesWindow({ handlers: { "MachinesBlueprintRpc.save": async ({ blueprint }, store) => { const saved = await service.blueprintManager.saveBlueprint(blueprint, "user", 1000); store.blueprints.push(saved); return saved; } } });
      const component = { name: "db", runtimeType: "podman-container", source: { type: "oci", reference: "postgres" }, environment: [{ name: "POSTGRES_PASSWORD", value: "x" }], ports: [{ host: 5433, container: 5432 }] };
      const blueprint = { id: "bp-shop", metadata: { name: "Shop" }, components: [component, { name: "web", runtimeType: "podman-container", source: { type: "oci", reference: "nginx" }, dependsOn: ["db"] }] };
      await expect(w.run("machines.blueprint.create", { blueprint: { ...blueprint, components: [{ ...component, source: { type: "oci", reference: " " } }] } })).rejects.toMatchObject({ code: "INVALID_COMMAND_INPUT" });
      await w.run("machines.blueprint.create", { blueprint });
      const [db] = await service.blueprintManager.machinesOf("bp-shop", {}, "user", 1000);
      expect(db).toMatchObject({ environmentVariables: { POSTGRES_PASSWORD: "x" }, ports: [{ host: 5433, container: 5432, protocol: "tcp" }] });
    } finally { await service.stop(); await rm(baseDir, { recursive: true, force: true }); }
  });
});
