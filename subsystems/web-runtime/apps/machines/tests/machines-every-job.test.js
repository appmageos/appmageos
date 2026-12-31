// Every job of the coverage plan has a check here and one on a running system, and the live script knows it. Besides: the jobs
// no other test ran by their command: making, opening and closing a Box, closing a tab, connecting a display again.
import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { machinesWindow } from "./helpers/machines-window.js";

test("a Box is made, opened and closed through its owner, and a deletion needs a yes", async () => {
  const asked = [];
  const answer = method => params => { asked.push([method, params]); return { taskId: "t1" }; };
  const w = await machinesWindow({ handlers: Object.fromEntries(["createBox", "startBox", "openBoxDesktop", "enterBox", "stopBox", "deleteBox"].map(name => [`MachinesComponentRpc.${name}`, answer(name)])) });
  expect((await w.run("machines.box.create", { profile: "ubuntu", name: "work", network: "off" })).result).toEqual({ taskId: "t1" });
  for (const target of ["start", "desktop", "terminal"]) await w.run("machines.box.open", { name: "work", target });
  await w.run("machines.box.close", { name: "work", confirm: true });
  await expect(w.run("machines.box.close", { name: "work", remove: true, confirm: false })).rejects.toMatchObject({ code: "CONTROL_NOT_ACTIONABLE" });
  await w.run("machines.box.close", { name: "work", remove: true, confirm: true });
  expect(asked).toEqual([["createBox", { profile: "ubuntu", name: "work", network: "off" }], ["startBox", { name: "work" }], ["openBoxDesktop", { name: "work" }], ["enterBox", { name: "work" }], ["stopBox", { name: "work" }], ["deleteBox", { name: "work" }]]);
  await expect(w.run("machines.box.create", { profile: "windows-xp" })).rejects.toMatchObject({ code: "INVALID_COMMAND_INPUT" });
});

test("a tab closes, the last one stays", async () => {
  const w = await machinesWindow();
  const { result } = await w.run("machines.tab.new");
  expect(w.read("machines.state").tabs).toHaveLength(2);
  await w.run("machines.tab.close", { tabId: result.tabId });
  const [last] = w.read("machines.state").tabs;
  expect(last.id).toBe("tab-1");
  await expect(w.run("machines.tab.close", { tabId: last.id })).rejects.toMatchObject({ code: "CONTROL_NOT_ACTIONABLE" });
});

test("the commands every app with tabs has open and choose a tab in Machines too", async () => {
  const { app, read } = await machinesWindow(), commands = new Map();
  app.config.tabsEnabled = true;
  Object.defineProperty(app, "tabs", { configurable: true, get: () => app._tabs });
  app._agentTabCommandCleanups = [];
  app.renderTabs = () => {};
  app.uiController = { register() {}, registerCommand(item) { commands.set(item.id, item); return () => {}; } };
  app._addTabCallback = () => app.runCommand("machines.tab.new");
  app.installAgentTabCommands();
  const create = commands.get("app.tab.new"), select = commands.get("app.tab.select");
  expect(create.verify({}, await create.run({})).passed).toBe(true);
  expect(read("machines.state").tabs).toHaveLength(2);
  expect(read("machines.state").activeTab.id).not.toBe("tab-1");
  expect(select.verify("tab-1", select.run("tab-1")).passed).toBe(true);
  expect(read("machines.state").activeTab.id).toBe("tab-1");
  expect(() => select.run("gone")).toThrow(expect.objectContaining({ code: "TAB_NOT_FOUND" }));
});

test("a display connects again only where it is open, and the viewer has to confirm it", async () => {
  let active = true, connected = 0;
  const w = await machinesWindow({ db: { components: [{ id: "vm", name: "vm", environmentId: "env", runtimeType: "incus-vm", live: { health: "running" } }] },
    handlers: { "MachinesConsoleRpc.getViewerStatus": () => ({ connected: active, displayActive: active }) } });
  await expect(w.run("machines.console.reconnect", { id: "vm" })).rejects.toThrow(/display/u);
  w.app.currentViewInstance = { component: { id: "vm" }, nativeSession: { sessionId: "native-vm" }, async connect() { connected += 1; } };
  expect((await w.run("machines.console.reconnect", { id: "vm" })).verification.passed).toBe(true);
  expect(connected).toBe(1);
  active = false;
  await expect(w.run("machines.console.reconnect", { id: "vm" })).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
}, 20_000);

test("every job has a host check and a live check, and the live script knows it", async () => {
  const { JOBS } = await import("../../../../../scripts/test/machines-live-contract.mjs");
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8"));
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort();
  const of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  expect(of("host")).toEqual(jobs);
  expect(of("live")).toEqual(jobs);
  const check = id => plan.qualification.checks.find(item => item.id === id);
  expect([...JOBS].sort()).toEqual([...check("installed").jobs].sort());
  const everyday = await readFile(new URL("./live/everyday.live.mjs", import.meta.url), "utf8");
  expect(check("everyday").jobs.filter(id => !everyday.includes(`"${id}"`))).toEqual([]);
});
