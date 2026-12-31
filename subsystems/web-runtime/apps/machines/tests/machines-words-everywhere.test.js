// What a person reads when work on a Box or a deletion is about to happen or failed. Before: the notification of a failed Box
// showed Podman's command line or a count of bytes; deleting a workload didn't say that its machines go too; refusing to
// delete an environment ended as "This didn't work"; types and places stood in English in every language.
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { BOX_FAILED, BOX_REFUSALS, boxRefusal } from "../src/server/services/machines/boxes/BoxRefusals.js";
import { BoxManager } from "../src/server/services/machines/boxes/BoxManager.js";
import { refusalWords } from "../src/client/MachinesWords.js";
import { deleteWorkloadQuestion, formatRuntimeType } from "../src/client/components/views/MachinesEnvironmentView.js";
import { machinesWindow } from "./helpers/machines-window.js";

const t = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_all, name) => String(values[name]));

test("a failed Box gives one sentence, never a program's words or bytes", async () => {
  expect(boxRefusal(Object.assign(new Error("Close other apps. memory needs 268435456 bytes, 100 available."), { code: "BOX_RAM_BUSY" }))).toBe("There isn't enough free memory for this Box now. Close other apps, then try again.");
  expect(boxRefusal(Object.assign(new Error("Command failed: /usr/bin/podman start abc"), { code: 125, stderr: "Error: crun" }))).toBe(BOX_FAILED);
  expect(boxRefusal(Object.assign(new Error("connect ENOENT"), { code: "ENOENT", syscall: "connect" }))).toBe(BOX_FAILED);
  expect(boxRefusal(new Error("Stop this Box before changing access"))).toBe("Stop this Box before changing access");

  const updates = [], logged = [];
  const runner = { createTask: () => ({ id: "1", status: "running" }), updateTask: (_task, values) => updates.push(values), broadcastTasks() {}, reportRuntimeTransfer() {} };
  const manager = Object.assign(Object.create(BoxManager.prototype), { machines: { taskRunner: runner, log: { warn: (...args) => logged.push(args), error() {} } }, admissions: new Map(),
    action: async () => { throw Object.assign(new Error("Command failed: /usr/bin/podman start abc"), { code: 125, stderr: "Error" }); } });
  await manager.queue("start", { name: "ubuntu" });
  for (let i = 0; i < 20 && !updates.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(updates[0]).toMatchObject({ status: "failed", error: BOX_FAILED, message: BOX_FAILED });
  expect(logged[0][1].error).toContain("podman");
});

test("deleting a workload says what goes with it", () => {
  const machines = [{ workloadId: "w" }, { workloadId: "w" }, { workloadId: "other" }];
  expect(deleteWorkloadQuestion({ t }, { id: "w", name: "Shop" }, machines)).toContain("Its machines (2) are stopped and deleted");
  expect(deleteWorkloadQuestion({ t }, { id: "empty", name: "Shop" }, machines)).toContain("no machines");
});

test("the question before a deletion says that data in own volumes goes too, and how much", async () => {
  const w = await machinesWindow({});
  const answers = { db: { volumes: 1, bytes: 3 * 1024 ** 3 }, web: { volumes: 0, bytes: 0 }, odd: { volumes: null, bytes: null } };
  const asked = [];
  w.app.t = t;
  w.app.rpc = async (_method, params) => { asked.push(params); return { ownData: answers[params.id] }; };
  const comp = (id, more) => ({ id, runtimeType: "podman-container", ...more });
  expect(await w.app.ownDataWords([comp("db"), comp("web")])).toMatch(/3(\.0+)? ?Gi?B of data, which is deleted too/u);
  expect(await w.app.ownDataWords([comp("web")])).toBe("");
  expect(await w.app.ownDataWords([comp("odd")])).toContain("Data in its own volumes");
  expect(await w.app.ownDataWords([comp("odd")], { onlyAmount: true })).toBe("");
  expect(await w.app.ownDataWords([comp("vm", { runtimeType: "incus-vm" }), comp("box", { box: {} })])).toBe("");
  expect(asked.every((params) => params.withOwnData === true)).toBe(true);
  expect(refusalWords({ code: "DATA_LEFT", message: "x" }, t)).toContain("could not be deleted");
});

test("why an environment stays is said", async () => {
  const w = await machinesWindow({ db: { environments: [{ id: "env", name: "Default", isDefault: true }] } });
  const refused = await w.run("machines.environment.delete", { id: "env", confirm: true }).then(() => null, error => error);
  expect(refusalWords(refused, t)).toBe("The Default environment can't be deleted.");
  expect(refusalWords({ code: "ENVIRONMENT_NOT_EMPTY", message: "1 workload(s)" }, t)).toContain("still has workloads");
});

test("every sentence and type is in the five dictionaries", async () => {
  const types = ["incus-vm", "incus-container", "podman"].flatMap(type => [formatRuntimeType(type), formatRuntimeType(type, true)]);
  for (const language of ["en", "es", "ar", "ta", "hi"]) {
    const words = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${language}.json`, import.meta.url), "utf8"));
    expect([...BOX_REFUSALS, ...types, "Launchpad"].filter(text => !Object.hasOwn(words, text))).toEqual([]);
  }
});
