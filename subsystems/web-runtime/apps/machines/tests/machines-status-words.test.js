// A machine that failed, was never made or can't be reached read "Stopped", an engine that is down looked like "no machines",
// and a download that failed vanished. docs/usage.md, "What the state of a machine means".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { machineProblem, machineStatus } from "../src/client/components/MachineStatus.js";
import { MachinesStatusStrip } from "../src/client/components/MachinesStatusStrip.js";
import { MachinesEnvironmentView } from "../src/client/components/views/MachinesEnvironmentView.js";
import { MachinesStateStore } from "../src/server/services/machines/state/MachinesStateStore.js";
import { formDom } from "./helpers/form-dom.js";

const t = (text, values) => Object.entries(values || {}).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
const vm = (live, extra = {}) => ({ id: "v", name: "db", workloadId: "w", environmentId: "e", runtimeType: "incus-vm", live, ...extra });
const allText = (el) => el.text + el.children.map(allText).join(" ");

describe("the state of a machine in words", () => {
  const before = { document: globalThis.document };
  let dom;
  beforeEach(() => { dom = formDom(); globalThis.document = dom.document; });
  afterEach(() => { Object.assign(globalThis, before); });

  test("only a stopped machine is called stopped", () => {
    const word = (live) => machineStatus(vm(live)).word;
    expect(word({ health: "stopped" })).toBe("Stopped");
    expect(word({ health: "error" })).toBe("Failed");
    expect(word({ health: "error", errorCode: "DISK_MISSING" })).toBe("Disk missing");
    expect(word({ health: "error", errorCode: "NEVER_MADE" })).toBe("Creation failed");
    expect(word({ health: "creating" })).toBe("Creating");
    expect(word({ health: "unknown", providerStatus: "unavailable" })).toBe("Unknown");
    expect(word(undefined)).toBe("Unknown");
    expect(machineStatus(vm({ health: "error" })).dot).toBe("failed");
  });

  test("a failure has a sentence, without the engine's own words", () => {
    expect(machineProblem(vm({ health: "running" }), t)).toBe("");
    expect(machineProblem(vm({ health: "stopped" }), t)).toBe("");
    for (const live of [{ health: "error", error: "RAW qemu exit 1" }, { health: "stopped", error: "RAW qemu exit 1" }]) {
      expect(machineProblem(vm(live), t)).toContain("didn't work");
      expect(machineProblem(vm(live), t)).not.toContain("RAW");
    }
    expect(machineProblem(vm({ health: "unknown", providerStatus: "unavailable" }), t)).toContain("doesn't answer");
  });

  test("a start that failed is still said when the engine answers \"stopped\", until the next try", () => {
    const store = new MachinesStateStore(null);
    store.setComponentIntent(vm());
    const live = () => store.getComponent("v").live;
    store.updateComponentLive("v", { health: "error", error: "no memory" });
    store.updateComponentLive("v", { health: "stopped", providerStatus: "Stopped" });
    expect(live().error).toBe("no memory");
    store.updateComponentLive("v", { health: "starting" });
    expect(live().error).toBeNull();
  });

  const draw = (components, errors = {}) => {
    const ran = [];
    const view = new MachinesEnvironmentView({ t, loadState: { errors }, resources: [], runCommand: (id) => ran.push(id) });
    view.mount(dom.container);
    view.setEnvironmentData({ id: "e", name: "Default" }, [{ id: "w", name: "one", environmentId: "e" }], components);
    return { text: allText(dom.container), ran, press: (selector) => dom.container.querySelector(selector).fire("click") };
  };

  test("the lists show the word, and an engine that is down is named with a way to try again", async () => {
    expect(draw([vm({ health: "error" })]).text).toMatch(/VM · Failed/u);
    dom.container.innerHTML = "";
    const down = draw([vm({ health: "unknown", providerStatus: "unavailable" })]);
    expect(down.text).toContain("Some machines can't be reached");
    await down.press(".action-reload");
    expect(down.ran).toEqual(["machines.refresh"]);
  });

  test("machines that could not be read are not shown as none", () => {
    const view = draw([], { components: "connection refused" });
    expect(view.text).toContain("could not be read");
    expect(view.text).not.toContain("No machines here yet");
    expect(view.text).not.toContain("connection refused");
    dom.container.innerHTML = "";
    expect(draw([]).text).toContain("No machines here yet");
  });

  test("a download can be cancelled, and one that failed stays until it is closed", async () => {
    const cancelled = [];
    const strip = new MachinesStatusStrip({ t, cancelOperation: async (id) => cancelled.push(id) });
    strip.mount(dom.container);
    const pull = { id: "p", type: "image.pull", metadata: { reference: "alpine:3.20" }, status: "running", progress: 10, message: "Connecting" };
    strip.setOperations([pull]);
    expect(allText(dom.container)).toContain("alpine:3.20");
    await dom.container.querySelector(".action-cancel").fire("click");
    expect(cancelled).toEqual(["p"]);
    const failed = { ...pull, status: "failed", error: "RAW 404", completedAt: new Date(Date.now() + 1000).toISOString() };
    const old = { ...failed, id: "old", completedAt: new Date(Date.now() - 60_000).toISOString() };
    strip.setOperations([old, failed]);
    expect(allText(dom.container)).toContain("could not be downloaded");
    expect(allText(dom.container)).not.toContain("RAW");
    await dom.container.querySelector(".action-close").fire("click");
    strip.setOperations([old, failed]);
    expect(allText(dom.container).trim()).toBe("");
  });
});
