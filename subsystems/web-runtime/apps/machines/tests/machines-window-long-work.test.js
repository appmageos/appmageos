// Work that takes minutes: the window's commands, for a person and for the Assistant, end in time and say that it goes on.
// They used to run into their time limit of 30 seconds and say that a deletion failed that was still being done, and offered
// Cancel for work that can't be cancelled.
import { test, expect } from "bun:test";
import { machinesWindow } from "./helpers/machines-window.js";
import { MachinesStatusStrip } from "../src/client/components/MachinesStatusStrip.js";
import { MACHINES_WORDS } from "../src/client/MachinesWords.js";
import en from "../../system-ui-server/src/client/i18n/en.json";
import { formDom } from "./helpers/form-dom.js";

const vm = { id: "c1", name: "big", environmentId: "env", workloadId: "w1", runtimeType: "incus-vm", live: { health: "running" }, hardware: {} };
const db = () => ({ workloads: [{ id: "w1", name: "one", environmentId: "env" }], components: [structuredClone(vm)], blueprints: [{ id: "bp", metadata: { name: "b" }, components: [] }],
  images: [{ id: "img", name: "alpine", type: "container", isCached: true, status: "cached" }], environments: [{ id: "env", name: "Default", isDefault: true }, { id: "env2", name: "Lab" }] });

/** A service whose work outlasts the caller: it answers in time only when it was told how long the caller waits. */
const slow = (type) => (params, store) => {
  if (!(params.answerWithinMs > 0 && params.answerWithinMs <= 15_000)) throw Object.assign(new Error("Command deadline exceeded; effects may already exist"), { code: "COMMAND_TIMEOUT" });
  store.operations.push({ id: "op1", type, status: "running", progress: 0, metadata: { cancellable: false } });
  return { stillRunning: true, operationId: "op1", message: "Not finished yet" };
};
const LONG = [
  ["machines.component.start", { id: "c1" }, "MachinesComponentRpc.start"], ["machines.component.stop", { id: "c1" }, "MachinesComponentRpc.stop"], ["machines.component.restart", { id: "c1" }, "MachinesComponentRpc.restart"],
  ["machines.component.delete", { id: "c1", confirm: true }, "MachinesComponentRpc.delete"], ["machines.component.hardware.update", { id: "c1", diskGb: 80 }, "MachinesComponentRpc.updateHardware"],
  ["machines.component.iso.insert", { id: "c1", path: "/home/me/a.iso" }, "MachinesComponentRpc.insertIso"], ["machines.component.folder.add", { id: "c1", path: "/home/me/a", guestPath: "/mnt/a" }, "MachinesComponentRpc.shareFolder"],
  ["machines.component.usb.connect", { id: "c1", usb: "1050:0407" }, "MachinesComponentRpc.connectUsb"], ["machines.component.device.detach", { id: "c1", device: "usb_0" }, "MachinesComponentRpc.removeDevice"],
  ["machines.workload.start", { id: "w1" }, "MachinesWorkloadRpc.start"], ["machines.workload.stop", { id: "w1" }, "MachinesWorkloadRpc.stop"], ["machines.workload.delete", { id: "w1", confirm: true }, "MachinesWorkloadRpc.delete"],
  ["machines.environment.delete", { id: "env2", confirm: true }, "MachinesEnvironmentRpc.delete"], ["machines.blueprint.deploy", { blueprintId: "bp", environmentId: "env" }, "MachinesBlueprintRpc.apply"],
  ["machines.storage.grow", { sizeGb: 40 }, "MachinesResourceRpc.growStorage"], ["machines.image.delete", { type: "container", id: "img", confirm: true }, "MachinesImageRpc.delete"]
];
const plan = { "MachinesEnvironmentRpc.planDelete": () => ({ workloadsCount: 0, componentsCount: 0, resourcesCount: 0 }) };

for (const [id, input, method] of LONG) test(`${id} ends in time and names the work that goes on`, async () => {
  const w = await machinesWindow({ db: db(), handlers: { ...plan, [method]: slow("x") } });
  const { result, verification } = await w.run(id, input);
  expect(result).toMatchObject({ stillRunning: true, operationId: "op1", message: "Not finished yet" });
  expect(verification.passed).toBe(true);
  clearTimeout(w.app._reloadTimer);
});

test("work that failed right after it went on is reported with its reason, not as going on", async () => {
  const w = await machinesWindow({ db: db(), handlers: { "MachinesComponentRpc.stop": (params, store) => { const answer = slow("component.stop")(params, store); Object.assign(store.operations[0], { status: "failed", error: "no room", errorCode: "NO_SPACE" }); return answer; } } });
  await expect(w.run("machines.component.stop", { id: "c1" })).rejects.toMatchObject({ code: "NO_SPACE", message: "no room" });
});

test("a start that failed is followed by a fresh look at the machine, and so is the end of work in the background", async () => {
  const w = await machinesWindow({ db: db(), handlers: { "MachinesComponentRpc.start": (_params, store) => { store.components[0].live = { health: "error" }; throw new Error("engine said no"); } } });
  await expect(w.run("machines.component.start", { id: "c1" })).rejects.toThrow("engine said no");
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(w.app.components[0].live.health).toBe("error");
  w.db.components = [];
  w.app.handleMachinesEvent({ type: "operation.completed", payload: { operation: { id: "op1", type: "component.delete", status: "completed" } } });
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(w.app.components).toEqual([]);
});

test("a throwaway VM that is still being deleted is not taken for gone, so its workload isn't stopped yet", async () => {
  const data = db(); data.components[0].throwaway = true;
  const w = await machinesWindow({ db: data, handlers: { "MachinesComponentRpc.delete": slow("component.delete"), "MachinesWorkloadRpc.stop": () => true } });
  expect(await w.app.stopWorkload("w1")).toBe(false);
  expect(w.calls.some(([method]) => method === "MachinesWorkloadRpc.stop")).toBe(false);
  expect(w.alerts).toEqual([]);
});

test("the Assistant reads which work can be cancelled and why some failed", async () => {
  const w = await machinesWindow({ db: { operations: [{ id: "a", type: "image.pull", status: "running", metadata: {} }, { id: "b", type: "component.stop", status: "running", metadata: { cancellable: false } }, { id: "c", type: "component.stop", status: "failed", error: "busy" }] } });
  const { rows } = w.read("machines.inventory", { kind: "operations" });
  expect(rows.map(row => [row.cancellable, row.error])).toEqual([[true, undefined], [false, undefined], [false, "busy"]]);
});

test("the strip names the work, offers Cancel only where that is possible, and says when an end is not known", () => {
  const { container } = formDom();
  const t = (text, values = {}) => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
  const strip = new MachinesStatusStrip({ t });
  strip.container = container;
  const shown = () => container.querySelector(".machines-status-msg").text.trim();
  strip.setOperations([{ id: "1", type: "component.delete", status: "running", progress: 0, metadata: { cancellable: false } }]);
  expect(shown()).toBe("Deleting a machine");
  expect(container.querySelector(".action-cancel")).toBeNull();
  strip.setOperations([{ id: "2", type: "image.pull", status: "running", progress: 40, metadata: { reference: "alpine" } }]);
  expect(shown()).toBe("Downloading the image alpine (40%)");
  expect(container.querySelector(".action-cancel")).not.toBeNull();
  const completedAt = new Date(Date.now() + 1000).toISOString();
  strip.setOperations([{ id: "3", type: "component.stop", status: "unknown", completedAt }]);
  expect(shown()).toBe("Stopping a machine: it isn't known how this ended. Look at it before you try again.");
  strip.setOperations([{ id: "4", type: "component.delete", status: "failed", completedAt, error: "Error: EBUSY lvremove am-c1" }]);
  expect(shown()).toBe("Deleting a machine: This didn't work. Try again.");
});

test("every sentence about background work and refusals is in the dictionaries", () => {
  expect(MACHINES_WORDS.filter(text => !en[text])).toEqual([]);
});
