// Machines, what everyday.live.mjs leaves out and a computer without /dev/kvm can do: going about, tabs, workloads, rename,
// limits, restart, pause and resume, make again, hardware, the terminal, blueprints by hand. One small container; only what
// has this run's name is touched, and one image of about 2 MB is loaded if it isn't there. The display, the discs and the
// USB devices of virtual machines, Boxes, and the size of the storage are not in here.
// Run: just test-apps-live --instance <n> --app org.appmage.Machines
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Machines", name: "Machines" });
const mark = `amlive-${randomUUID().slice(0, 6)}`, IMAGE = "docker.io/library/busybox:1.36.1";
const { home } = await app.rpc("FileManagerRpc.getUserDirectories"), gid = String((await stat(home)).gid);
const podman = async (...args) => (await exec("setpriv", ["--reuid", app.uid, "--regid", gid, "--init-groups", "env", "-i", "PATH=/usr/bin", `HOME=${home}`, `XDG_RUNTIME_DIR=/run/user/${app.uid}`, "podman", ...args], { cwd: "/", timeout: 60_000 })).stdout.trim();
const container = async (id) => JSON.parse(await podman("ps", "--all", "--filter", `label=io.appmage.component=${id}`, "--format", "json") || "[]")[0] || null;
const inContainer = async (id, word) => (await container(id))?.State === word;

const read = async (id, input) => { const now = await app.assistant("app.state.read", input ? { id, input } : { id }); return now.value ?? now; };
const state = async () => { const now = await read("machines.state"); return { ...now, scope: now.activeTab?.scope, activeTabId: now.activeTab?.id }; };
const list = async (kind) => (await read("machines.inventory", { kind, limit: 100 })).rows;
const named = async (kind, name) => (await list(kind)).find((item) => (item.name || item.title) === name);
const is = (test, what) => app.until(async () => { const now = await state(); return (await test(now)) && now; }, what, 40_000);
const comes = (kind, name) => app.until(() => named(kind, name), `${name} doesn't come`, 90_000);
const goes = (kind, name) => app.until(async () => !(await named(kind, name)), `${name} is still there`, 60_000);
const health = (id, word) => app.until(async () => (await list("components")).some((item) => item.id === id && item.health === word), `The machine is not ${word}`, 60_000);

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more }), wait = (selector, how = "visible") => ({ action: "wait", selector, state: how, timeout: 30_000 });
const type = (selector, value) => ({ action: "type", selector, value }), pause = (ms) => ({ action: "sleep", ms });
const DIALOG = ".machines-modal", SUBMIT = `${DIALOG} .action-submit`, DETAILS = ".machines-col-details", TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
// The window may come back with a machine's terminal in front, which has no such button: then a new tab.
const scope = async (which) => app.person([...((await app.person([{ action: "eval", code: 'return Boolean([...document.querySelectorAll(".machines-scope-btn")].find((e) => e.getClientRects().length));' }]))[0] ? [] : [click(".oas-add-tab-button"), pause(1500)]), click(".machines-scope-btn"), pause(400), click(`.machines-scope-menu-item[data-type=${which}`), pause(700)]);
const answer = (which) => app.overlay([click(`.oud-actions [data-action="${which}"]`)]);
const seen = async (part) => app.until(async () => (await app.person([{ action: "eval", code: "return document.body.innerText;" }]))[0].includes(part), `${part} is not shown`);
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
let env, first, machine, tabsBefore = [];
const show = async () => {
  await scope(`"environment"][data-id="${env.id}"]`);
  await app.person([click(".machines-col-workloads .machines-col-item span", `${mark} stack`), pause(600), click(".machines-col-components .machines-col-item span", `${mark} box`), wait(`${DETAILS} .action-comp-more`)]);
};
const more = (entry) => app.person([click(`${DETAILS} .action-comp-more`), click(`${DETAILS} .${entry}`)]);
app.whileOpen(async () => {
  if (!app.target) return;
  for (const tab of (await state()).tabs.filter(({ id }) => !tabsBefore.includes(id))) await app.assistant("machines.tab.close", { tabId: tab.id }).catch(() => {});
  for (const [kind, one] of [["components", "component"], ["blueprints", "blueprint"], ["workloads", "workload"], ["environments", "environment"]])
    for (const item of await list(kind)) if ((item.name || item.title || "").startsWith("amlive-")) await app.assistant(`machines.${one}.delete`, { id: item.id, confirm: true }).catch((error) => app.log?.(error.message));
});

// ── What is done twice: at first, and after closing and opening again ──
const lookRound = async () => {
  for (const [entry, word] of [['"blueprints"]', "blueprints"], ['"images"]', "images"], ['"launchpad"]', "launchpad"]]) { await scope(entry); await is((now) => (now.scope?.type ?? now.scope) === word, `${word} are not shown`); }
  await app.person([{ action: "key", selector: "body", key: "F5" }, pause(800)]);
  await scope(`"environment"][data-id="${env.id}"]`);
  await is((now) => now.scope?.id === env.id, "The environment is not shown");
};
const tabs = async () => {
  const was = (await state()).activeTabId;
  await app.person([click(".oas-add-tab-button")]);
  const id = (await is((now) => now.activeTabId !== was, "No tab came")).activeTabId;
  await app.person([{ action: "doubleclick", selector: `${TAB(id)} .oas-tab-title` }]);
  await app.overlay([type(".oud-input", `${mark} tab`), click('.oud-actions [data-action="confirm"]')]);
  await is((now) => JSON.stringify(now.tabs).includes(`${mark} tab`), "The tab has its old name");
  await app.person([click(TAB(was), null, { at: [30, 12] })]);
  await is((now) => now.activeTabId === was, "The first tab is not in front");
  await app.person([click(TAB(id), null, { at: [30, 12] })]);
  await is((now) => now.activeTabId === id, "The second tab is not in front");
  await app.person([click(`.oas-tab-row[data-tab-id=${JSON.stringify(id)}] .oas-tab-close`)]);
  await is((now) => !now.tabs.some((tab) => tab.id === id), "The tab is still there");
};
const upAndDown = async () => {
  await show();
  const since = (await container(machine.id)).StartedAt;
  await more("action-restart");
  await app.until(async () => { const now = await container(machine.id); return now?.State === "running" && now.StartedAt !== since; }, "It did not start again", 60_000);
  await health(machine.id, "running"); await show();
  await more("action-pause");
  await app.until(() => inContainer(machine.id, "paused"), "It is not paused", 30_000);
  await app.person([click(`${DETAILS} .action-unpause`)]);
  await app.until(() => inContainer(machine.id, "running"), "It does not run on", 30_000);
  await health(machine.id, "running");
};
const allAtOnce = async () => {
  await scope(`"environment"][data-id="${env.id}"]`);
  await app.person([click(".machines-col-workloads .machines-col-item span", `${mark} stack`), click(".action-bulk-stop")]);
  await app.until(async () => !(await inContainer(machine.id, "running")), "It still runs", 60_000); await health(machine.id, "stopped");
  // Stopping is a task of its own; until it is done the app says "still being made or changed".
  await app.person([pause(8000), click(".action-bulk-start")]);
  await app.until(() => inContainer(machine.id, "running"), "It does not run", 60_000); await health(machine.id, "running");
};
const anew = async () => {
  await podman("exec", (await container(machine.id)).Id, "touch", "/left-over");
  await show(); await more("action-reset-clean"); await answer("cancel");
  assert.ok(await inContainer(machine.id, "running"), "it was made again although the answer was no");
  await more("action-reset-clean"); await answer("confirm");
  await app.until(async () => { const now = await container(machine.id); return now?.State === "running" && !(await podman("exec", now.Id, "ls", "/")).includes("left-over"); }, "It is not a clean one", 90_000);
  await health(machine.id, "running");
};
const inside = async (word) => {
  await show();
  const was = (await state()).activeTabId;
  await app.person([click(`${DETAILS} .action-launch-terminal`), wait(".xterm-screen"), pause(2500), click(".xterm-screen")]);
  await app.hands.do([{ text: `echo ${word} > /tmp/word` }, { key: "Enter" }, { wait: 1 }]); app.used.real += 1;
  await app.until(async () => (await podman("exec", (await container(machine.id)).Id, "cat", "/tmp/word").catch(() => "")) === word, "What was typed did not run in it");
  await app.person([click(TAB(was), null, { at: [30, 12] })]);
};
const plan = async (name) => {
  await scope('"blueprints"]');
  await app.person([click(".action-new-bp"), type("#bp-name", name), click(".action-add-stack-comp", null, { optional: true }), type("#bp-components-list > :last-child .item-name", "one"), { action: "select", selector: "#bp-components-list > :last-child .item-type", value: "podman-container" }, type("#bp-components-list > :last-child .item-image", IMAGE)]);
  for (let left = (await app.person([{ action: "count", selector: "#bp-components-list > *" }]))[0]; left > 1; left -= 1) await app.person([click("#bp-components-list > :first-child .action-remove-item")]);
  await app.person([click(SUBMIT), wait(DIALOG, "absent")]);
  await comes("blueprints", name);
  await app.person([click(".action-del-bp", null, { inside: ".machines-card, .machines-blueprint-card", text: name })]);
  await answer("confirm"); await goes("blueprints", name);
};

/** A download large enough to be stopped on the way; nothing of it stays. */
const stopped = async () => {
  const { operationId } = await app.assistant("machines.image.pull", { type: "container", reference: "docker.io/library/gcc:14" });
  const status = async () => (await list("operations")).find((item) => item.id === operationId)?.status;
  await app.person([wait(".action-cancel"), click(".action-cancel")]);
  await app.until(async () => !["queued", "running"].includes(await status()), "It goes on", 30_000);
  assert.equal(await status(), "cancelled");
  assert.ok(!(await list("images")).some((item) => JSON.stringify(item).includes("library/gcc")), "The image is here");
};
try {
  await app.openFromLauncher(); tabsBefore = (await state()).tabs.map(({ id }) => id);
  await is((now) => now.ready !== false, "Machines is not ready");
  env = await app.assistant("machines.environment.create", { name: `${mark} work` });

  await app.test("Blueprints, images, launchpad, an environment; look again", { job: ["select-scope", "refresh", "read-machines-state", "list-environments", "list-images", "list-blueprints", "list-operations", "list-resources"], way: "person" }, lookRound);
  await app.test("A tab: new, named, to and fro, closed", { job: ["open-tab", "select-tab", "close-tab", "rename-tab", "open-tab-as-in-every-app", "select-tab-as-in-every-app"], way: "person" }, tabs);
  await app.test("What an environment may take", { job: "update-environment-policies", way: "person" }, async () => {
    await scope(`"environment"][data-id="${env.id}"]`);
    await app.person([click(".action-env-policies-top"), wait("#pol-boot-delay"), type("#pol-boot-delay", "7"), click(".action-save-policies"), wait(DIALOG, "absent")]);
    await app.until(async () => JSON.stringify((await list("environments")).find((item) => item.id === env.id)).includes(":7"), "It was not kept");
  });
  await app.test("An empty workload, opened, and one deleted", { job: ["create-workload", "open-workload", "delete-workload", "list-workloads"], way: "person" }, async () => {
    await scope(`"environment"][data-id="${env.id}"]`);
    for (const name of [`${mark} stack`, `${mark} other`]) {
      await app.person([click(".action-new-workload"), type("#workload-name", name), click(SUBMIT), wait(DIALOG, "absent")]);
      await comes("workloads", name);
    }
    first = await named("workloads", `${mark} stack`);
    await app.person([click(".machines-col-workloads .machines-col-item span", `${mark} other`), click(".action-del-wl")]); await answer("cancel");
    assert.ok(await named("workloads", `${mark} other`), "it went although the answer was no");
    await app.person([click(".action-del-wl")]); await answer("confirm");
    await goes("workloads", `${mark} other`);
    assert.ok(await named("workloads", `${mark} stack`), "only the one went");
  });

  await app.assistant("machines.component.create", { name: `${mark} box`, environmentId: env.id, workloadId: first?.id, runtimeType: "podman-container", source: { type: "oci", reference: IMAGE }, command: "tail -n 1 -f /etc/passwd", start: true });
  machine = await comes("components", `${mark} box`);
  await app.until(() => inContainer(machine.id, "running"), "The machine does not run", 180_000); await health(machine.id, "running");

  await app.test("Open a machine and read what it uses", { job: ["open-component-view", "list-components", "read-component-metrics"], way: "person" }, async () => {
    await show();
    await app.person([wait(`${DETAILS} .metric-mem-val`)]);
    await app.until(async () => /\d/u.test((await app.person([{ action: "text", selector: `${DETAILS} .metric-mem-val` }]))[0]), "No memory is shown", 20_000);
  });
  await app.test("Start again, freeze, go on", { job: ["restart-component", "pause-component", "unpause-component"], way: "person" }, upAndDown);
  await app.test("Stop and start all of a workload", { job: ["stop-workload", "start-workload"], way: "person" }, allAtOnce);
  await app.test("Less processor and memory", { job: "update-component-hardware", way: "person" }, async () => {
    await show();
    await app.person([type("#comp-hw-cpu", "1"), type("#comp-hw-mem", "512"), click(".action-save-hw"), pause(1500)]);
    await app.until(async () => Number(await podman("inspect", (await container(machine.id)).Id, "--format", "{{.HostConfig.Memory}}")) === 512 * 1024 * 1024, "Podman gives it another amount of memory", 60_000);
    await health(machine.id, "running");
  });
  await app.test("Type in its terminal", { job: "send-terminal-input", way: "person" }, () => inside("lake"));
  await app.test("Make it again: no, then yes", { job: "reset-component", way: "person" }, anew);
  await app.test("A blueprint by hand, and away with it", { job: ["create-blueprint", "delete-blueprint"], way: "person" }, () => plan(`${mark} plan`));
  await app.test("A download is stopped", { job: "cancel-operation", way: "person" }, stopped);
  await app.test("How large the storage is", { job: "read-storage", way: "person" }, async () => { await scope('"images"]'); await seen("GB"); });

  app.notRun("A new tab refused", { job: "open-tab-as-in-every-app", way: "failure" }, "The command takes nothing, so there is nothing it could refuse");
  await app.test("What isn't there or isn't possible is refused, and nothing changes", { job: ["list-resources", "list-blueprints", "list-operations", "open-tab", "select-tab-as-in-every-app", "connect-usb", "read-storage", "read-machines-state", "list-environments", "list-workloads", "list-components", "list-images", "select-scope", "select-tab", "close-tab", "rename-tab", "open-workload", "open-component-view", "refresh", "update-environment-policies", "create-workload", "start-workload", "stop-workload", "delete-workload", "restart-component", "pause-component", "unpause-component", "reset-component", "update-component-hardware", "read-component-metrics", "send-terminal-input", "create-blueprint", "delete-blueprint", "delete-resource", "grow-storage", "cancel-operation"], way: "failure" }, async () => {
    const all = async () => JSON.stringify([await list("environments"), (await list("workloads")).map((item) => item.id), (await list("components")).map((item) => item.id), (await list("blueprints")).map((item) => item.id), (await container(machine.id)).Id]), before = await all(), none = "none";
    await assert.rejects(app.assistant("app.state.read", { id: "machines.inventory", input: { kind: "secrets" } })); await assert.rejects(app.assistant("app.state.read", { id: "machines.state", input: { more: 1 } }));
    for (const kind of ["resources", "blueprints", "operations"]) await assert.rejects(app.assistant("app.state.read", { id: "machines.inventory", input: { kind, limit: -1 } }), kind);
    for (const [command, input] of [["app.tab.select", none], ["machines.tab.new", { more: 1 }], ["machines.storage.read", { more: 1 }], ["machines.component.usb.connect", { id: none, deviceId: "ffff:ffff" }]]) await refused(command, input);
    for (const [command, input] of [["scope.select", { type: "environment", id: none }], ["tab.select", { tabId: none }], ["tab.close", { tabId: none }], ["tab.rename", { tabId: none, title: "x" }], ["workload.open", { id: none }], ["component.open", { id: none }], ["refresh", { more: 1 }], ["environment.policies.update", { id: none, policies: {} }],
      ["workload.create", { environmentId: none, name: "x" }], ["workload.start", { id: none }], ["workload.stop", { id: none }], ["workload.delete", { id: first.id }], ["component.restart", { id: none }], ["component.pause", { id: none }], ["component.unpause", { id: none }], ["component.reset", { id: machine.id }], ["component.hardware.update", { id: none, cpuCores: 1 }], ["component.metrics.read", { id: none }],
      ["terminal.input.send", { id: none, text: "x", confirm: true }], ["blueprint.create", { blueprint: {} }], ["blueprint.delete", { id: none, confirm: true }], ["resource.delete", { id: none, confirm: true }], ["storage.grow", { sizeGb: 0 }], ["operation.cancel", { id: none }]]) await refused(`machines.${command}`, input);
    assert.equal(await all(), before);
  });

  await app.test("Closed and opened again, everything is there and works", { job: ["select-scope", "refresh", "read-machines-state", "list-environments", "list-workloads", "list-components", "list-images", "list-blueprints", "list-operations", "list-resources", "open-tab", "select-tab", "close-tab", "rename-tab", "open-tab-as-in-every-app", "select-tab-as-in-every-app", "update-environment-policies", "create-workload", "open-workload", "delete-workload", "open-component-view", "read-component-metrics", "restart-component", "pause-component", "unpause-component", "stop-workload", "start-workload", "update-component-hardware", "send-terminal-input", "reset-component", "create-blueprint", "delete-blueprint", "read-storage"], way: "reopen" }, async () => {
    await app.close(); await app.openFromLauncher();
    assert.ok(JSON.stringify(await named("environments", `${mark} work`)).includes(":7"), "the limits are gone");
    assert.equal(Number(await podman("inspect", (await container(machine.id)).Id, "--format", "{{.HostConfig.Memory}}")), 512 * 1024 * 1024);
    await lookRound(); await tabs(); await upAndDown(); await allAtOnce(); await inside("river"); await anew(); await plan(`${mark} second plan`);
    await scope(`"environment"][data-id="${env.id}"]`);
    await app.person([click(".action-new-workload"), type("#workload-name", `${mark} late`), click(SUBMIT), wait(DIALOG, "absent")]); await comes("workloads", `${mark} late`);
    await app.person([click(".machines-col-workloads .machines-col-item span", `${mark} late`), click(".action-del-wl")]); await answer("confirm"); await goes("workloads", `${mark} late`);
    await scope('"images"]'); await seen("GB");
  });
  await app.test("Closed and opened again: a download is stopped", { job: "cancel-operation", way: "reopen" }, stopped);
} finally { await app.finish(); }
