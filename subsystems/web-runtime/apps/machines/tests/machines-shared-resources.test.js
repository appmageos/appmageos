// Shared volumes, folders and networks were only written down: no engine made one and no machine got one, while the window
// and the Assistant both said it was created. Nothing offers them any more; entries that exist can be seen and deleted.
import { test, expect } from "bun:test";
import { machinesWindow } from "./helpers/machines-window.js";
import MachinesResourceRpc from "../src/server/rpc/MachinesResourceRpc.js";

test("nothing offers to make a shared resource; one that exists is listed and can be deleted", async () => {
  const w = await machinesWindow({ db: { resources: [{ id: "r1", name: "photos", type: "mount", environmentId: "env" }] },
    handlers: { "MachinesResourceRpc.delete": ({ id }, store) => { store.resources = store.resources.filter(item => item.id !== id); return true; } } });
  await expect(w.run("machines.resource.create", { environmentId: "env", name: "x", type: "volume" })).rejects.toThrow();
  expect(w.calls.some(([method]) => method === "MachinesResourceRpc.create")).toBe(false);
  expect(typeof w.app.showCreateResourceDialog).toBe("undefined");
  expect(typeof MachinesResourceRpc.prototype.create).toBe("undefined");
  expect(w.read("machines.inventory", { kind: "resources" }).rows.map(row => row.name)).toEqual(["photos"]);
  await w.run("machines.resource.delete", { id: "r1", confirm: true });
  expect(w.read("machines.inventory", { kind: "resources" }).total).toBe(0);
});
