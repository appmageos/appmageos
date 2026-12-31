// Boxes in Machines, as a person makes and uses one: made from the launchpad, listed, changed, started, stopped and deleted;
// the same through the app's commands; and what makes no sense is refused. The Box is this run's own; its private files go with it.
// The first run fetches the Ubuntu picture. Run: just test-app-script <instance> <uid> machines/tests/live/box.live.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Machines", name: "Machines" });
const mark = `amlive-${randomUUID().slice(0, 6)}`;
const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more }), rest = (ms) => ({ action: "sleep", ms });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 30_000 });
const boxes = () => app.assistant("machines.box.inventory");
const box = async (name) => (await boxes()).find((one) => one.id === name || one.name === name);
const becomes = (name, status) => app.until(async () => { const now = await box(name); return now?.status === status && !now.pending && now; }, `The Box is not ${status}`, 600_000);
const gone = (name) => app.until(async () => !(await box(name)), "The Box is still there", 120_000);
const HEAD = ".machines-box-header", BOX = ".machines-boxes";
const press = (words) => app.person([wait(`${HEAD} button`), click(`${HEAD} button`, words)]);
const list = async (kind) => (await app.assistant("app.state.read", { id: "machines.inventory", input: { kind, limit: 100 } }).then((now) => now.value ?? now)).rows;
const newBox = async () => {
  if (!(await app.person([{ action: "count", selector: ".action-new-main" }]))[0]) await app.person([click(".oas-add-tab-button"), rest(1500)]);
  await app.person([click(".action-new-main"), rest(400), click(".action-menu-box"), wait(FORM)]);
};
const FORM = ".machines-box-create", NAMED = `${FORM} [name="boxName"]`, SUBMIT = `${FORM} .action-submit`;
/** To the Box's own page, the way a person goes: the environment, the workload that holds the Boxes, the Box. */
const show = async (one) => {
  if ((await app.person([{ action: "eval", code: `return document.querySelector("${HEAD} strong")?.textContent ?? "";` }]))[0] === one.name) return;
  const work = (await list("workloads")).find((item) => item.id === one.workloadId); assert.ok(work, "The workload of the Box is not listed");
  if (!(await app.person([{ action: "eval", code: 'return Boolean([...document.querySelectorAll(".machines-scope-btn")].find((e) => e.getClientRects().length));' }]))[0]) await app.person([click(".oas-add-tab-button"), rest(1500)]);
  await app.person([click(".machines-scope-btn"), rest(400), click(`.machines-scope-menu-item[data-type="environment"][data-id="${work.environmentId}"]`), rest(900), click(".machines-col-workloads .machines-col-item span", work.name), rest(700), click(".machines-col-components .machines-col-item span", one.name), wait(HEAD)]);
};
/** The details are drawn once; after a task they are opened again. */
const again = async (one) => { await app.person([{ action: "key", selector: "body", key: "F5" }, rest(1200)]); await show(one); };
app.whileOpen(async () => { for (const one of await boxes()) if (String(one.name).startsWith("amlive-")) { await app.assistant("machines.box.close", { name: one.id, confirm: true }).catch(() => {}); await app.assistant("machines.box.close", { name: one.id, remove: true, confirm: true }); await gone(one.id); } });

const NAME = `${mark}-a`, OTHER = `${mark}-b`;
const ready = (name) => app.until(async () => { const now = await box(name); return ["running", "stopped", "paused"].includes(now?.status) && !now.pending && now; }, "The Box was not made", 900_000);
const lives = async () => {
  await show(mine); await press("Start"); await becomes(mine.id, "running");
  await again(mine); await press("Stop"); await becomes(mine.id, "stopped"); await again(mine);
};
const changed = async () => {
  await show(mine); const was = mine.access.network ? "on" : "off", other = was === "on" ? "off" : "on";
  const choose = async (value) => { await app.person([{ action: "eval", code: `const e = [...document.querySelectorAll("${BOX} label.machines-box-field")].find((x) => x.querySelector("select") && x.textContent.trim().startsWith("Network")); e.querySelector("select").dataset.live = "network"; return true;` }, { action: "select", selector: '[data-live="network"]', value }]).catch((error) => { if (!/null is not an object|did not take/u.test(error.message)) throw error; /* the page draws the choice anew at once */ }); await app.until(async () => { const now = await box(mine.id); return now.access.network === (value === "on") && !now.pending; }, `The network is not ${value}`, 60_000); await again(mine); };
  await choose(other); await choose(was);
};
let mine, had = null;
try {
  await app.test("Make a Box", { job: ["create-box", "list-boxes", "list-box-recoveries"], way: "person" }, async () => {
    await app.openFromLauncher(); had = (await boxes()).map((one) => one.id).sort();
    await newBox(); await app.person([click(`${FORM} [name="recover"]`), rest(2000), { action: "type", selector: NAMED, value: NAME }, click(SUBMIT), wait(FORM, "absent")]);
    await app.until(() => box(NAME), "The Box is not in the list", 60_000); mine = await ready(NAME);
    await show(mine);
  });
  if (!mine) app.stopped = "No Box was made";
  await app.test("Start and stop it", { job: "open-box", way: "person" }, lives);
  await app.test("Its network off and on", { job: "configure-box", way: "person" }, changed);
  await app.test("The Assistant makes one, reads it, changes it, starts and stops it", { job: ["create-box", "list-boxes", "list-box-recoveries", "configure-box", "open-box"], way: "assistant" }, async () => {
    await app.assistant("machines.box.create", { profile: "ubuntu", name: OTHER, folders: [] }); await app.until(() => box(OTHER), "The Box is not in the list", 60_000); const one = await ready(OTHER);
    assert.ok(Array.isArray(await app.assistant("machines.box.recoveries")));
    if (one.status !== "stopped") { await app.assistant("machines.box.close", { name: one.id, confirm: true }); await becomes(one.id, "stopped"); }
    await app.assistant("machines.box.configure", { name: one.id, network: "off" }); await app.until(async () => { const now = await box(one.id); return !now.access.network && !now.pending; }, "The network is still on", 60_000);
    await app.assistant("machines.box.open", { name: one.id }); await becomes(one.id, "running");
    await app.assistant("machines.box.close", { name: one.id, confirm: true }); await becomes(one.id, "stopped");
  });
  await app.test("What isn't there or makes no sense is refused, and the Boxes stay", { job: ["create-box", "configure-box", "open-box", "close-box", "list-boxes", "list-box-recoveries"], way: "failure" }, async () => {
    const seen = async () => (await boxes()).map((one) => `${one.id} ${one.status}`).sort(), now = await seen(), none = "amlive-none";
    await newBox(); await app.person([{ action: "type", selector: NAMED, value: "Not A Name" }, click(SUBMIT), rest(1200), wait(FORM), click(`${FORM} [data-action="close"]`), wait(FORM, "absent")]);
    for (const [command, input] of [["create", { profile: "none" }], ["open", { name: none }], ["configure", { name: none, network: "off" }], ["configure", { name: mine.id, network: "off", display: "on" }], ["close", { name: mine.id, confirm: false }], ["close", { name: none, confirm: true }], ["inventory", { more: 1 }], ["recoveries", { more: 1 }]])
      await assert.rejects(app.assistant(`machines.box.${command}`, input).then(async ({ taskId } = {}) => { // taken as a task: then the task says that it failed
        if (!taskId) return;
        const task = await app.until(async () => (await app.rpc("TaskRunnerRpc.listTasks")).find((one) => one.id === taskId && ["completed", "failed", "cancelled"].includes(one.status)), "The task does not end", 30_000);
        if (task.status === "failed") throw new Error("refused by its task");
      }), `${command} took ${JSON.stringify(input)}`);
    assert.deepEqual(await seen(), now);
  });
  await app.test("Closed and opened again, the Box is there and starts and stops", { job: ["create-box", "list-boxes", "list-box-recoveries", "open-box", "configure-box"], way: "reopen" }, async () => {
    await app.close(); await app.openFromLauncher(); assert.ok(await box(NAME)); assert.ok(Array.isArray(await app.assistant("machines.box.recoveries"))); await lives(); await changed();
  });
  await app.test("Delete it: No keeps it, Yes deletes it", { job: "close-box", way: "person" }, async () => {
    await show(mine); await press("Delete"); await app.overlay([click('.oud-actions [data-action="cancel"]')]); await app.person([rest(1500)]); assert.ok(await box(mine.id), "it was deleted after No");
    await press("Delete"); await app.overlay([click('.oud-actions [data-action="confirm"]')]); await gone(mine.id);
  });
  await app.test("The Assistant deletes the other one", { job: "close-box", way: "assistant" }, async () => { const one = await box(OTHER); await app.assistant("machines.box.close", { name: one.id, remove: true, confirm: true }); await gone(one.id); });
  await app.test("Closed and opened again, they stay deleted, and the others are there", { job: "close-box", way: "reopen" }, async () => { await app.close(); await app.openFromLauncher(); assert.deepEqual((await boxes()).map((one) => one.id).sort(), had); });
} finally { await app.finish(); }
