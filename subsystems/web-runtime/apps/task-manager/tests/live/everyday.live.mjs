// Resources, every job as a person does it: the views, the tables, the details, and ending what may be ended. Only
// things that this run made are ended: a process and a service of its own that sleep, a startup entry that starts
// nothing, and a Calculator window. The person's own programs, services and startup entries are never touched.
// Run: just test-apps-live --instance <n> --app org.appmage.TaskManager
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chown, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.TaskManager", name: "Resources" });
const word = `tmlive${Date.now().toString(36)}`;
const read = async (id, input = {}) => { const now = await app.assistant("app.state.read", { id, input }); return now.value ?? now; };
const state = () => read("task-manager.state");
const list = async (kind, query = word) => (await read("task-manager.list", { kind, query, limit: 100 })).rows;
const view = (name) => ({ action: "click", selector: `.tm-nav-btn[data-tab="${name}"]` });
const isView = (name) => app.until(async () => (await state()).view === name, `${name} is not shown`, 8000);
const SEARCH = 'input[type="search"], .oas-tb-search input';
const search = (value) => ({ action: "type", selector: SEARCH, value });
const row = (kind, text = word) => ({ selector: `tr[data-kind="${kind}"]`, words: { inside: `tr[data-kind="${kind}"]`, text } });
const inRow = (kind, inside) => ({ selector: `tr[data-kind="${kind}"] ${inside}`, words: { inside: `tr[data-kind="${kind}"]`, text: word } });
const page = async (code) => (await app.person([{ action: "eval", code }]))[0];
const shownRows = (name) => page(`return [...document.querySelectorAll('.tm-page[data-page="${name}"] tbody tr')].filter((e) => e.getClientRects().length).map((e) => e.innerText.replace(/\\s+/g, " "));`);
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
const confirm = () => app.overlay([{ action: "click", selector: '.oud-actions [data-action="confirm"]' }]);
const cancel = () => app.overlay([{ action: "click", selector: '.oud-actions [data-action="cancel"]' }]);

const user = (...args) => exec("systemctl", ["--user", `--machine=${app.uid}@`, ...args]).then((all) => all.stdout.trim(), (error) => String(error.stdout || "").trim());
const home = (await exec("getent", ["passwd", app.uid])).stdout.split(":")[5];
const service = `${word}.service`, unit = `/run/user/${app.uid}/systemd/user/${service}`;
const entry = path.join(home, ".config/autostart", `${word}.desktop`);
const active = async () => (await user("is-active", service)) === "active";
const there = (file) => access(file).then(() => true, () => false);
const own = async (file, text) => { await writeFile(file, text); await chown(file, Number(app.uid), (await stat(home)).gid); };
/** A process of the person's own that only sleeps, with a name nothing else has. */
const program = `/run/user/${app.uid}/${word}`;
let made = 0;
const sleeper = async () => {
  const name = `${word}p${made += 1}`;
  await exec("systemd-run", ["--user", `--machine=${app.uid}@`, "--quiet", "--collect", `--unit=${name}`, program, "86400"]);
  app.cleanup(() => user("stop", `${name}.service`));
  return app.until(async () => (await list("processes")).find((item) => item.pid > 1), "The process of this run is not in the table", 20_000);
};
const alive = (pid) => there(`/proc/${pid}`);
const calculators = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId === "org.appmage.Calculator");

try {
  await exec("cp", ["/usr/bin/sleep", program]);
  await chown(program, Number(app.uid), (await stat(home)).gid);
  app.cleanup(() => rm(program, { force: true }));
  await mkdir(path.dirname(unit), { recursive: true });
  await own(unit, `[Unit]\nDescription=${word} sleeps\n[Service]\nExecStart=${program} 86400\n`);
  // Something wants it, as with a service that is switched on: a stopped one nothing wants is forgotten by systemd and leaves the list.
  const wanted = path.join(path.dirname(unit), "default.target.wants", service);
  await mkdir(path.dirname(wanted), { recursive: true });
  await symlink(unit, wanted);
  await user("daemon-reload");
  await user("start", service);
  app.cleanup(async () => { await user("stop", service); for (const file of [wanted, unit]) await rm(file, { force: true }); await user("daemon-reload"); });
  const folderWasThere = await there(path.dirname(entry));
  const startup = async () => { await mkdir(path.dirname(entry), { recursive: true }); if (!folderWasThere) await chown(path.dirname(entry), Number(app.uid), (await stat(home)).gid); await own(entry, `[Desktop Entry]\nType=Application\nName=${word}\nExec=/usr/bin/true\n`); };
  await startup();
  app.cleanup(() => rm(entry, { force: true }));

  await app.test("Go through the six views", { job: "open-view", way: "person" }, async () => {
    await app.openFromLauncher();
    for (const name of ["performance", "applications", "processes", "services", "startup", "overview"]) { await app.person([view(name)]); await isView(name); }
    await app.person([{ action: "click", selector: ".tm-see-apps" }]);
    await isView("applications");
  });
  await app.test("Read the figures of Overview and Performance", { job: ["read-state", "read-performance"], way: "person" }, async () => {
    await app.person([view("overview")]);
    await app.until(async () => /\d+(?:[.,]\d+)?\s*%/u.test(await page(`return document.querySelector('[data-card="cpu"] .tm-card-value').textContent;`)), "The processor has no figure");
    await app.person([view("performance")]);
    const figures = await app.until(() => page(`const all = Object.fromEntries([...document.querySelectorAll("[data-performance]")].map((e) => [e.dataset.performance, e.querySelector(".tm-perf-value").textContent])); return /\\d/.test(all.memory) && /\\d/.test(all.disk) && all;`), "Performance shows no figures");
    const read = await app.assistant("app.state.read", { id: "task-manager.performance" }).then((now) => now.value ?? now);
    assert.ok(read.memory.totalBytes > 5e8 && figures.cpu.includes("%"), JSON.stringify(figures));
  });
  await app.test("Find a process and sort the table", { job: ["filter-tables", "sort-tables", "read-tables"], way: "person" }, async () => {
    await sleeper();
    await app.person([view("processes"), search(word)]);
    await app.until(async () => { const rows = await shownRows("processes"); return rows.length && rows.every((text) => text.includes(word)); }, "The search does not show the process alone");
    await app.person([{ action: "clear", selector: SEARCH }, { action: "click", selector: 'table[data-table="processes"] th[data-sort="pid"]' }]);
    await app.until(async () => (await state()).sort.processes.key === "pid", "The table is not sorted by number");
    const pids = await page(`return [...document.querySelectorAll('.tm-page[data-page="processes"] td.pid')].map((e) => Number(e.textContent));`);
    const down = (await state()).sort.processes.direction === "desc";
    assert.deepEqual(pids, [...pids].sort((a, b) => (down ? b - a : a - b)));
  });
  await app.test("Open the details of a process and close them", { job: ["inspect-item", "close-inspector"], way: "person" }, async () => {
    await app.person([search(word), { action: "click", ...row("processes") }]);
    await app.until(async () => (await state()).selected?.kind === "processes", "No details");
    assert.match(await page(`return document.querySelector(".tm-inspector h2").textContent;`), new RegExp(word.slice(0, 15), "u"));
    await app.person([{ action: "click", selector: ".tm-inspector-close" }]);
    await app.until(async () => (await state()).selected === null, "The details stay open");
  });
  const showsItsProcesses = async () => {
    const found = await app.until(async () => (await state()).processApplicationId, "The processes of the program are not shown");
    await isView("processes");
    const rows = await app.until(async () => { const all = await shownRows("processes"); return all.length && all; }, "It has no processes");
    assert.ok(rows.every((text) => text.includes(word)), `Other processes are shown too: ${rows}`);
    return found;
  };
  await app.test("Show the processes of one program", { job: "show-application-processes", way: "person" }, async () => {
    await app.person([view("applications"), search(word), { action: "click", ...row("applications") }, { action: "click", selector: '.tm-inspector [data-action="show-processes"]' }]);
    await showsItsProcesses();
  });
  await app.test("The Assistant shows the processes of one program", { job: "show-application-processes", way: "assistant" }, async () => {
    const [found] = await list("applications");
    await app.assistant("task-manager.view.open", { view: "applications" });
    await app.assistant("task-manager.application.processes.show", { applicationId: found.id });
    assert.equal(await showsItsProcesses(), found.id);
  });
  await app.test("Stop a process, first saying no", { job: "stop-process", way: "person" }, async () => {
    const { pid } = await app.until(async () => (await list("processes")).find((item) => !item.name.includes("service") && item.pid > 1), "No process");
    await app.person([search(String(pid)), { action: "click", ...row("processes") }, { action: "click", selector: '.tm-inspector [data-action="force"]' }]);
    await cancel();
    await app.person([{ action: "sleep", ms: 1500 }]);
    assert.ok(await alive(pid), "It ended although the answer was no");
    await app.person([{ action: "click", selector: '.tm-inspector [data-action="force"]' }]);
    await confirm();
    await app.until(async () => !(await alive(pid)), "The process still runs");
  });
  await app.test("Read the table again with the health status", { job: "refresh-data", way: "person" }, async () => {
    await app.person([view("services"), { action: "sleep", ms: 1500 }]);
    const { readAt } = (await state()).queries.services;
    await app.person([{ action: "click", selector: '[data-command="task-manager.refresh"]' }]);
    await app.until(async () => (await state()).queries.services.readAt > readAt, "Services was not read again");
  });
  await app.test("Restart, stop and start a service", { job: "control-service", way: "person" }, async () => {
    if (!(await active())) await user("start", service);
    await app.person([search(word), { action: "click", selector: '[data-command="task-manager.refresh"]' }, { action: "click", ...inRow("services", '[data-service-action="stop"]') }]);
    await confirm();
    await app.until(async () => !(await active()), "The service still runs");
    await app.person([{ action: "click", ...inRow("services", '[data-service-action="start"]') }]);
    await app.until(active, "The service does not run");
    const before = await user("show", "-P", "MainPID", service);
    await app.person([{ action: "click", ...inRow("services", '[data-service-action="restart"]') }]);
    await confirm();
    await app.until(async () => (await active()) && (await user("show", "-P", "MainPID", service)) !== before, "The service was not restarted");
  });
  await app.test("Take an application out of startup, first saying no", { job: "remove-startup-application", way: "person" }, async () => {
    await app.person([view("startup"), { action: "click", ...inRow("startup", "[data-remove-startup]") }]);
    await cancel();
    await app.person([{ action: "sleep", ms: 800 }]);
    assert.ok(await there(entry), "It was taken out although the answer was no");
    await app.person([{ action: "click", ...inRow("startup", "[data-remove-startup]") }]);
    await confirm();
    await app.until(async () => !(await list("startup")).length, "It still starts at login");
  });
  await app.test("End an application", { job: "end-application", way: "person" }, async () => {
    if ((await calculators()).length) throw new Error("A Calculator is open already; it is not this run's to end");
    await app.rpc("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Calculator" });
    await app.until(async () => (await calculators()).length, "The Calculator did not open");
    const [ours] = await app.windows();
    await app.rpc("DesktopWindowRpc.performAction", { id: ours.id, action: "focus" });
    await app.person([view("applications"), search("Calculator"), { action: "click", ...row("applications", "Calculator") }, { action: "click", selector: '.tm-inspector [data-action="end-app"]' }]);
    await app.until(async () => !(await calculators()).length, "The Calculator is still open");
  });

  await app.test("The Assistant finds, sorts, opens and closes", { job: ["open-view", "filter-tables", "sort-tables", "inspect-item", "close-inspector", "read-state", "read-tables", "read-performance"], way: "assistant" }, async () => {
    const mine = await sleeper();
    await app.assistant("task-manager.view.open", { view: "processes" });
    await app.assistant("task-manager.filter.set", { view: "processes", query: word });
    await app.assistant("task-manager.sort.set", { view: "processes", key: "name", direction: "asc" });
    await app.assistant("task-manager.inspect", { kind: "processes", key: mine.key });
    const now = await state();
    assert.deepEqual([now.view, now.filters.processes, now.sort.processes, now.selected.key], ["processes", word, { key: "name", direction: "asc" }, mine.key]);
    await app.assistant("task-manager.inspector.close");
    assert.equal((await state()).selected, null);
    assert.ok((await read("task-manager.performance")).memory.usedBytes > 0);
  });
  await app.test("The Assistant stops a process and works with a service", { job: ["stop-process", "control-service", "refresh-data"], way: "assistant" }, async () => {
    const mine = await app.until(async () => (await list("processes"))[0], "No process");
    const pid = mine.pid;
    await app.assistant("task-manager.process.stop", { key: mine.key, pid });
    await app.until(async () => !(await alive(pid)), "The process still runs");
    await user("start", service);
    await app.assistant("task-manager.view.open", { view: "services" });
    await app.assistant("task-manager.refresh");
    for (const [action, on] of [["stop", false], ["start", true], ["restart", true]]) { await app.assistant("task-manager.service.control", { name: service, action }); await app.until(async () => (await active()) === on, `${action} did nothing`); }
  });
  await app.test("The Assistant takes an application out of startup", { job: "remove-startup-application", way: "assistant" }, async () => {
    await startup();
    await app.assistant("task-manager.view.open", { view: "startup" });
    await app.assistant("task-manager.refresh");
    const [item] = await list("startup");
    await app.assistant("task-manager.startup.remove", { id: item.id });
    assert.ok(!(await list("startup")).length);
  });
  await app.test("The Assistant ends an application", { job: "end-application", way: "assistant" }, async () => {
    await app.rpc("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Calculator" });
    const found = await app.until(async () => (await list("applications", "Calculator"))[0], "The Calculator is not in the table");
    await app.assistant("task-manager.application.end", { applicationId: found.id });
    await app.until(async () => !(await calculators()).length, "The Calculator is still open");
  });

  await app.test("What isn't there, or isn't allowed, changes nothing and is said", { job: ["open-view", "filter-tables", "sort-tables", "inspect-item", "close-inspector", "show-application-processes", "end-application", "control-service", "remove-startup-application", "read-state", "read-tables", "read-performance", "refresh-data"], way: "failure" }, async () => {
    const was = await state();
    await refused("task-manager.view.open", { view: "windows" });
    await refused("task-manager.filter.set", { view: "overview", query: "a" });
    await refused("task-manager.sort.set", { view: "services", key: "pid", direction: "asc" });
    await refused("task-manager.inspect", { kind: "processes", key: "1:1" });
    await refused("task-manager.inspector.close", { all: true });
    await refused("task-manager.refresh", { all: true });
    await refused("task-manager.application.processes.show", { applicationId: word });
    await refused("task-manager.application.end", { applicationId: word });
    await refused("task-manager.service.control", { name: `${word}-none.service`, action: "stop" });
    await refused("task-manager.startup.remove", { id: `${word}-none.desktop` });
    for (const id of ["task-manager.state", "task-manager.performance"]) await assert.rejects(app.assistant("app.state.read", { id, input: { more: 1 } }), `${id} took more`);
    await assert.rejects(app.assistant("app.state.read", { id: "task-manager.list", input: { kind: "windows" } }));
    const now = await state();
    assert.deepEqual([now.view, now.filters, now.sort, now.selected], [was.view, was.filters, was.sort, was.selected]);
    assert.ok(await active(), "the service of this run still runs");
  });
  await app.test("A number that now belongs to another process is not stopped", { job: "stop-process", way: "failure" }, async () => {
    const mine = await sleeper();
    await refused("task-manager.process.stop", { key: `${mine.pid}:1`, pid: mine.pid });
    await refused("task-manager.process.stop", { key: mine.key, pid: mine.pid, force: true });
    assert.ok(await alive(mine.pid), "It was stopped");
  });

  await app.test("Everything works in the window that was opened again", { job: ["open-view", "read-state", "read-tables", "read-performance", "filter-tables", "sort-tables", "inspect-item", "close-inspector", "refresh-data", "stop-process", "show-application-processes", "control-service", "remove-startup-application", "end-application"], way: "reopen" }, async () => {
    await startup();
    await app.close();
    await app.openFromLauncher();
    assert.ok((await read("task-manager.performance")).memory.totalBytes > 5e8);
    const { pid } = await app.until(async () => (await list("processes")).find((item) => item.pid > 1 && item.name.startsWith(word.slice(0, 8))), "No process");
    await app.person([view("processes"), { action: "click", selector: 'table[data-table="processes"] th[data-sort="name"]' }, search(String(pid)), { action: "click", ...row("processes") }]);
    await app.until(async () => (await state()).selected, "No details");
    await app.person([{ action: "click", selector: ".tm-inspector-close" }, { action: "click", ...row("processes") }, { action: "click", selector: '.tm-inspector [data-action="end"]' }]);
    await app.until(async () => !(await alive(pid)), "The process still runs");
    await sleeper();
    await app.person([view("applications"), search(word), { action: "click", ...row("applications") }, { action: "click", selector: '.tm-inspector [data-action="show-processes"]' }]);
    await showsItsProcesses();
    if (!(await active())) await user("start", service);
    await app.person([view("services"), search(word), { action: "click", selector: '[data-command="task-manager.refresh"]' }, { action: "click", ...inRow("services", '[data-service-action="stop"]') }]);
    await confirm();
    await app.until(async () => !(await active()), "The service still runs");
    await app.person([view("startup"), { action: "click", ...inRow("startup", "[data-remove-startup]") }]);
    await confirm();
    await app.until(async () => !(await list("startup")).length, "It still starts at login");
    assert.equal(await there(entry) && !/Hidden=true|Enabled=false/u.test((await exec("cat", [entry])).stdout), false, "The file still starts it");
    await app.rpc("DesktopAppRegistryRpc.launchApp", { appId: "org.appmage.Calculator" });
    await app.until(async () => (await calculators()).length, "The Calculator did not open");
    const [ours] = await app.windows();
    await app.rpc("DesktopWindowRpc.performAction", { id: ours.id, action: "focus" });
    await app.person([view("applications"), search("Calculator"), { action: "click", ...row("applications", "Calculator") }, { action: "click", selector: '.tm-inspector [data-action="end-app"]' }]);
    await app.until(async () => !(await calculators()).length, "The Calculator is still open");
  });
  for (const way of ["person", "assistant", "reopen"]) app.notRun("Go back from all users' processes", { job: "release-all-users", way }, "Showing all users' processes needs the administrator's password");
} finally { await app.finish(); }
