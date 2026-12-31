// A command answers before its caller stops listening. "os-cfg machines component create" reported a failure after 15 seconds
// while the container was still being made and was there a minute later; asking again would have made a second one.
import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import MachinesService from "../src/server/services/MachinesService.js";
import MachinesComponentRpc from "../src/server/rpc/MachinesComponentRpc.js";
import MachinesOperationRpc from "../src/server/rpc/MachinesOperationRpc.js";
import MachinesEnvironmentRpc from "../src/server/rpc/MachinesEnvironmentRpc.js";
import MachinesWorkloadRpc from "../src/server/rpc/MachinesWorkloadRpc.js";
import { MACHINES_CLI } from "../../system-ui-server/src/server/ai/commands/cli/machines.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

/** Machines whose engine makes a machine only when the test says so. */
async function slowEngine(run) {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "machines-long-"));
  let service;
  const server = { getService: async (name) => (name === "MachinesService" ? service : null) };
  service = new MachinesService(server, { availability: NO_ENGINE, baseDir, processUid: 1000 });
  await service.start();
  const made = [];
  let finish;
  const settled = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  settled.catch(() => {});
  service.componentManager._getProvider = () => ({ createInstance: async (spec) => { made.push(spec); await settled; }, listInstances: async () => [], getInstance: async () => { throw Object.assign(new Error("not found"), { notFound: true, statusCode: 404 }); } });
  const rpc = (Class) => new Class({ context: { uid: 1000 } }, server);
  try {
    const environment = await rpc(MachinesEnvironmentRpc).create({ name: "E" });
    const workload = await rpc(MachinesWorkloadRpc).create({ environmentId: environment.id, name: "W" });
    const params = MACHINES_CLI.commands["component create"].params({ environmentId: environment.id, workloadId: workload.id, name: "web", runtimeType: "podman-container", image: "docker.io/library/alpine:latest" });
    return await run({ service, made, finish, params, components: rpc(MachinesComponentRpc), operations: rpc(MachinesOperationRpc) });
  } finally {
    finish.resolve();
    await service.stop();
    await rm(baseDir, { recursive: true, force: true });
  }
}
const within = (ms, promise) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms, "no answer"))]);
const until = async (check) => { for (let i = 0; i < 200; i += 1) { const value = await check(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 10)); } throw new Error("never happened"); };

test("os-cfg and the Assistant hear within their time that a machine is still being made, and later how it ended", () => slowEngine(async ({ made, finish, params, components, operations }) => {
  const answer = await within(3000, components.create({ ...params, answerWithinMs: 150 }));
  expect(answer).toMatchObject({ stillRunning: true });
  expect(answer.message).toContain("don't start it again");
  expect(answer.message).toContain(`machines operation inspect ${answer.operationId}`);
  expect((await operations.get({ id: answer.operationId })).status).toBe("running");
  // Asked again all the same: no second machine.
  await expect(components.create({ ...params, answerWithinMs: 150 })).rejects.toMatchObject({ code: "ALREADY_CREATING" });
  // It can't be stopped halfway, so nobody is told that it was.
  await expect(operations.cancel({ id: answer.operationId })).rejects.toMatchObject({ code: "NOT_CANCELLABLE" });
  finish.resolve();
  const ended = await until(async () => { const one = await operations.get({ id: answer.operationId }); return one.status !== "running" && one; });
  expect(ended).toMatchObject({ status: "completed", result: { name: "web" } });
  expect(made).toHaveLength(1);
}));

test("a creation that fails later says so where the answer pointed, and can then be tried again", () => slowEngine(async ({ service, finish, params, components, operations }) => {
  const answer = await within(3000, components.create({ ...params, answerWithinMs: 150 }));
  finish.reject(new Error("no space left"));
  const ended = await until(async () => { const one = await operations.get({ id: answer.operationId }); return one.status !== "running" && one; });
  expect(ended).toMatchObject({ status: "failed", error: "no space left" });
  service.componentManager._getProvider = () => ({ createInstance: async () => {} });
  expect(await components.create(params)).toMatchObject({ name: "web" });
}));

test("a creation the engine has not finished when our wait ends is not called done, and keeps its name", () => slowEngine(async ({ service, made, finish, params, components, operations }) => {
  const answer = await within(3000, components.create({ ...params, answerWithinMs: 150 }));
  finish.reject(Object.assign(new Error("the daemon may still be completing it"), { code: "OPERATION_PENDING" }));
  const ended = await until(async () => { const one = await operations.get({ id: answer.operationId }); return one.status !== "running" && one; });
  expect(ended.status).toBe("unknown");
  expect(ended.message).toContain("don't start it again");
  const retry = await components.create(params).catch((error) => error);
  expect(retry).toMatchObject({ code: "ALREADY_CREATING" });
  expect(made).toHaveLength(1);
  // Deleting the unfinished one frees the name.
  const id = made[0].id;
  expect(retry.message).toContain(id);
  await components.delete({ id });
  service.componentManager._getProvider = () => ({ createInstance: async () => {} });
  expect(await components.create(params)).toMatchObject({ name: "web" });
}));

test("an operation nobody knows any more is answered with a sentence", () => slowEngine(async ({ operations }) => {
  expect(await operations.get({ id: crypto.randomUUID() })).toMatchObject({ status: "unknown", message: expect.stringContaining("Look at the machine itself") });
}));

test("work that ends in time gives its own result or error, and no operation", () => slowEngine(async ({ service, finish, params, components }) => {
  finish.resolve();
  expect(await components.create(params)).toMatchObject({ name: "web" });
  expect(service.operationManager.listOperations()).toEqual([]);
  await expect(components.start({ id: "missing", answerWithinMs: 5000 })).rejects.toThrow("not found");
}));

// Those that need no time of their own, each with its reason. A new command gets one or the other.
const AT_ONCE = {
  "box create": "a task", "box configure": "a task", "box desktop": "a task", "box start": "a task", "box stop": "a task", "box enter": "a task", "box delete": "a task",
  "environment create": "a record", "workload create": "a record", "workload export": "a record: names and settings, no disk", "blueprint delete": "a record", "operation cancel": "a signal",
  "component reset": "runs in the background", "image pull": "answers with its operation",
};
test("every command that changes something answers before os-cfg stops listening", () => {
  const { commands, samples } = MACHINES_CLI;
  const changing = Object.entries(commands).filter(([, spec]) => spec.risk !== "read");
  expect(changing.length).toBeGreaterThan(25);
  const silent = changing.filter(([name, spec]) => !AT_ONCE[name] && !(spec.timeoutMs > 200_000)
    && !(spec.params({ ...samples, name: "n", gib: "40", usb: "1050:0407", device: "d", path: "/a.iso", guestPath: "/mnt/a", cores: "2" }).answerWithinMs <= 12_000)).map(([name]) => name);
  expect(silent).toEqual([]);
  expect(Object.keys(AT_ONCE).filter((name) => !commands[name])).toEqual([]);
});
