// While one machine is being changed, only that machine refuses, and it says why. docs/usage.md, "While a machine is busy".
import { test, expect } from "bun:test";
import { machinesWindow } from "./helpers/machines-window.js";
import { refusalWords } from "../src/client/MachinesWords.js";

const machine = (id, workloadId = "w1") => ({ id, name: id, workloadId, environmentId: "env", runtimeType: "podman-container", live: { health: "running" } });
/** Two machines in one workload and one in another; Stop of "a" ends when `release` is called. */
const opened = async (handlers = {}) => {
  let release;
  const w = await machinesWindow({
    db: { workloads: [{ id: "w1", name: "one", environmentId: "env" }, { id: "w2", name: "two", environmentId: "env" }], components: [machine("a"), machine("b"), machine("c", "w2")] },
    handlers: {
      "MachinesComponentRpc.stop": async ({ id }, db) => { if (id === "a") await new Promise((done) => { release = done; }); db.components.find((item) => item.id === id).live.health = "stopped"; return true; },
      "MachinesComponentRpc.pause": () => true, "MachinesWorkloadRpc.stop": () => true, "MachinesComponentRpc.getLogs": () => ["a line"], ...handlers
    }
  });
  return { ...w, release: () => release() };
};
const sent = (w, method) => w.calls.filter(([name]) => name === method).length;

test("tabs, reading and other machines work while one machine stops", async () => {
  const w = await opened(), stopping = w.app.executeCommand("machines.component.stop", { id: "a" });
  await Bun.sleep(5);
  const { result: { tabId } } = await w.run("machines.tab.new");
  await w.app.executeCommand("machines.tab.select", { tabId: "tab-1" });
  expect([w.app.activeTabId, Boolean(tabId)]).toEqual(["tab-1", true]);
  await w.run("machines.component.logs.read", { id: "b" });
  await w.app.executeCommand("machines.component.stop", { id: "c" });
  expect(w.db.components.map((item) => item.live.health)).toEqual(["running", "running", "stopped"]);
  w.release();
  expect((await stopping).health).toBe("stopped");
});

test("the busy machine refuses at once, says why, and nothing is sent to the engine", async () => {
  const w = await opened(), stopping = w.app.executeCommand("machines.component.stop", { id: "a" });
  await Bun.sleep(5);
  for (const [id, input] of [["machines.component.stop", { id: "a" }], ["machines.component.pause", { id: "a" }], ["machines.workload.stop", { id: "w1" }], ["machines.component.delete", { id: "a", confirm: true }]]) {
    const refused = await w.app.executeCommand(id, input).then(() => null, (error) => error);
    expect([id, refused?.code]).toEqual([id, "COMPONENT_BUSY"]);
    expect(refusalWords(refused, (text) => text)).toContain("still being made or changed");
  }
  expect(["MachinesComponentRpc.stop", "MachinesComponentRpc.pause", "MachinesWorkloadRpc.stop", "MachinesComponentRpc.delete"].map((method) => sent(w, method))).toEqual([1, 0, 0, 0]);
  w.release();
  await stopping;
  await w.app.executeCommand("machines.component.stop", { id: "b" });
  await w.app.executeCommand("machines.component.pause", { id: "a" }).catch((error) => expect(error.code).not.toBe("COMPONENT_BUSY"));
  expect(sent(w, "MachinesComponentRpc.pause")).toBe(1);
});

test("a machine whose work failed is free again", async () => {
  const w = await opened({ "MachinesComponentRpc.stop": () => { throw new Error("no"); } });
  for (let i = 0; i < 2; i++) await expect(w.run("machines.component.stop", { id: "a" })).rejects.toThrow("no");
});

test("work that goes on in the service keeps its machines until it ends, those of a workload too", async () => {
  const operation = { id: "op", status: "running" };
  const w = await opened({ "MachinesWorkloadRpc.stop": (_params, db) => { db.operations = [operation]; return { stillRunning: true, operationId: "op", message: "Not finished yet" }; }, "MachinesOperationRpc.get": () => operation, "MachinesOperationRpc.inspect": () => operation });
  await w.run("machines.workload.stop", { id: "w1" });
  await expect(w.run("machines.component.stop", { id: "b" })).rejects.toMatchObject({ code: "COMPONENT_BUSY" });
  await w.run("machines.component.stop", { id: "c" });
  operation.status = "completed";
  await w.run("machines.component.stop", { id: "b" });
  expect(w.db.components[1].live.health).toBe("stopped");
});
