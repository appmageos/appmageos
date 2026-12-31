// The shared tab commands of the app shell, on Photos' own tabs, and what the review in qualification.json promises.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { JOBS } from "../../../../../scripts/test/photos-live-contract.mjs";
import { photosApp, pictureFile, plain } from "./helpers/photos-screen.js";

test("app.tab.new opens an empty tab and app.tab.select shows the other one again", async () => {
  const file = "/home/u/Pictures/a.png", screen = await photosApp({ files: { [file]: pictureFile(4, 4, plain(255, 0, 0, 255)) }, open: file }), { app } = screen;
  try {
    const controller = Object.create(UiController.prototype);
    controller.commands = new Map(); controller.controls = new Map(); controller.register = () => {};
    app.uiController = controller; app._agentTabCommandCleanups ||= [];
    app.installAgentTabCommands();
    const tabs = () => app.applicationContract.read("photos.tabs").value, run = async (id, value) => { const command = controller.commands.get(id), result = await command.run(value); return command.verify(value, result); };
    app._addTabCallback ||= () => app.newUntitledTab();
    Object.defineProperty(app, "tabs", { configurable: true, get: () => app.documentTabs });
    const first = tabs().activeTabId;
    assert.equal((await run("app.tab.new")).passed, true);
    assert.deepEqual([tabs().tabs.length, tabs().tabs[1].filePath, tabs().activeTabId !== first], [2, null, true]);
    assert.equal((await run("app.tab.select", first)).passed, true);
    await app.editorReady;
    assert.deepEqual([tabs().activeTabId, app.source.width], [first, 4]);
    await assert.rejects(async () => run("app.tab.select", "gone"), { code: "TAB_NOT_FOUND" });
  } finally { screen.close(); }
});

test("every job has a host check and a live check, and the live script knows it", async () => {
  const plan = JSON.parse(await readFile(new URL("./qualification.json", import.meta.url), "utf8")), script = await readFile(new URL("../../../../../scripts/test/photos-live-contract.mjs", import.meta.url), "utf8");
  const jobs = plan.operationInventory.jobs.map((job) => job.id).sort(), of = (kind) => [...new Set(plan.qualification.checks.filter((check) => check.kind === kind).flatMap((check) => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  const shared = plan.qualification.checks.find((check) => check.id === "shared-tabs").jobs;   // the same live script for every app with tabs
  assert.deepEqual(plan.operationInventory.jobs.filter((job) => !shared.includes(job.id)).map((job) => [job.id, job.execution.reference]).sort(), Object.entries(JOBS).sort());
  for (const [job, command] of Object.entries(JOBS)) assert.ok(script.includes(`("${command}"`), `${job}: the live script never runs ${command}`);
});
