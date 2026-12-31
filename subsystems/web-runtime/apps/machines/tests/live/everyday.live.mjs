// Machines, the everyday jobs with a small container: an environment, an image, a container from it, its log, stop and start,
// a blueprint and machines from it, and everything deleted again. Each job is done as a person does it, the Assistant's way, has
// one failure case and is checked in Podman and in the records on the disk, not in the window. Only what this script made is
// touched; it downloads two images of about 2 MB. Virtual machines, displays and Android and Windows Boxes are not tried here.
// Run: just test-apps-live --instance <n> --app org.appmage.Machines
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir, realpath, rename, stat } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";

const exec = promisify(execFile);
const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Machines", name: "Machines" });
const mark = `amlive-${randomUUID().slice(0, 6)}`;   // begins every name this script gives
const records = `/var/lib/appmage/machines/users/${app.uid}`;
const runtime = `/run/user/${app.uid}`;
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const gid = String((await stat(home)).gid);

/** Podman as the person has it, asked directly. */
const podman = async (...args) => (await exec("setpriv", ["--reuid", app.uid, "--regid", gid, "--init-groups", "env", "-i", "PATH=/usr/bin", `HOME=${home}`, `XDG_RUNTIME_DIR=${runtime}`, "podman", ...args], { cwd: "/", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
/** The container of a machine as Podman has it, or null. */
const container = async (id) => JSON.parse(await podman("ps", "--all", "--filter", `label=io.appmage.component=${id}`, "--format", "json") || "[]")[0] || null;
const runs = async (id) => (await container(id))?.State === "running";
const imageIds = async () => new Set((await podman("images", "--all", "--quiet", "--no-trunc")).split("\n").filter(Boolean));
const hasImage = (name) => podman("image", "exists", name).then(() => true, (error) => { if (error.code === 1) return false; throw error; });

/** What Machines keeps on the disk about KIND. A record that goes away while we read is gone. */
const kept = async (kind) => {
  const names = (await readdir(path.join(records, kind)).catch((error) => { if (error.code === "ENOENT") return []; throw error; })).filter((name) => name.endsWith(".json"));
  const all = await Promise.all(names.map((name) => readFile(path.join(records, kind, name), "utf8").then(JSON.parse, (error) => { if (error.code === "ENOENT") return null; throw error; })));
  return all.filter(Boolean);
};
const nameOf = (item) => String(item.name ?? item.metadata?.name ?? "");
const ours = async (kind) => (await kept(kind)).filter((item) => nameOf(item).startsWith(mark));
const named = async (kind, name) => (await kept(kind)).find((item) => nameOf(item) === name) || null;
const recorded = async (kind, id) => (await kept(kind)).some((item) => item.id === id);
const count = async () => Object.fromEntries(await Promise.all(["environments", "workloads", "components", "blueprints"].map(async (kind) => [kind, (await kept(kind)).map((item) => item.id).sort()])));
const inventory = async (kind) => (await app.assistant("app.state.read", { id: "machines.inventory", input: { kind, limit: 100 } })).value;
/** The window shows the state too: only then is a machine free for the next command. A program that ignores the engine's first signal makes Stop last 10 seconds. */
const shows = (id, health) => app.target && ownTab ? app.until(async () => (await inventory("components")).rows.some((item) => item.id === id && item.health === health), `Machines doesn't show the machine as ${health}`, 40_000) : null;
const running = async (id) => { await app.until(() => runs(id), "Podman doesn't run the container", 90_000); await shows(id, "running"); };
const stopped = async (id) => { await app.until(async () => ["exited", "stopped"].includes((await container(id))?.State), "Podman still runs the container", 40_000); await shows(id, "stopped"); };
/** The text of the message on the screen; it is closed again. */
const said = async () => {
  const [, words] = await app.overlay([{ action: "wait", selector: ".oud-message", state: "visible" }, { action: "text", selector: ".oud-message" }, { action: "click", selector: ".oud-actions button" }]);
  await app.overlay([{ action: "wait", selector: ".oud-message", state: "absent" }]).catch(() => {});   // the overlay itself may be gone by then
  return words;
};
/** A tab of its own, so the tabs the person left open stay as they are. */
let ownTab = null;
const refused = (work, code) => assert.rejects(work, (error) => { assert.match(`${error.code} ${error.message}`, code); return true; });

// Whatever went wrong before: only records with our mark, and only containers of those machines and images we downloaded.
const pulled = [];
app.cleanup(async () => {
  const problems = [];
  const attempt = (work) => work().catch((error) => problems.push(error.message));
  for (const item of await ours("components")) await attempt(async () => {
    await app.rpc("MachinesComponentRpc.delete", { id: item.id, scope: "user" });
    await app.until(async () => !(await container(item.id)), `The container of ${item.name} is still there`);
  });
  for (const [kind, method] of [["blueprints", "MachinesBlueprintRpc.delete"], ["workloads", "MachinesWorkloadRpc.delete"], ["environments", "MachinesEnvironmentRpc.delete"]]) {
    for (const item of await ours(kind)) await attempt(() => app.rpc(method, { id: item.id, scope: "user" }));
  }
  for (const name of pulled) if (await hasImage(name)) await attempt(() => podman("rmi", name));
  for (const kind of ["components", "blueprints", "workloads", "environments"]) for (const item of await ours(kind)) problems.push(`Left behind: ${kind} ${nameOf(item)}`);
  if (problems.length) throw new Error(problems.join("; "));
});

const js = (code) => ({ action: "eval", code });
/** Click the entry called NAME in a list of the window: it is found by its own text, as a person finds it. */
const clickNamed = (list, name) => app.person([{ action: "click", selector: `${list} span`, words: name }]);
const click = (selector) => app.person([{ action: "wait", selector, state: "visible" }, { action: "click", selector }]);
const DIALOG = ".machines-modal";
const SUBMIT = `${DIALOG} .action-submit`;
const dialogGone = () => app.person([{ action: "wait", selector: DIALOG, state: "absent", timeout: 30_000 }]);
const closeDialog = async () => { await click(`${DIALOG} [data-action="close"]`); await dialogGone(); };
const answer = (action) => app.overlay([{ action: "wait", selector: `.oud-actions [data-action="${action}"]`, state: "visible" }, { action: "click", selector: `.oud-actions [data-action="${action}"]` }]);
/** A log opens in a tab that has no way to another machine, so this goes back to its own tab first. */
const goTo = async (entry) => {
  await app.until(() => app.assistant("machines.tab.select", { tabId: ownTab }), "Machines stays busy", 40_000);
  await app.person([{ action: "wait", selector: ".machines-scope-btn", state: "visible" }, { action: "click", selector: ".machines-scope-btn" }, { action: "wait", selector: entry, state: "visible" }, { action: "click", selector: entry }]);
};
const scopeOf = (id) => `.machines-scope-menu-item[data-type="environment"][data-id="${id}"]`;
const newMenu = (entry) => app.person([{ action: "wait", selector: ".action-new-main", state: "visible" }, { action: "click", selector: ".action-new-main" }, { action: "wait", selector: `.new-menu-popup .${entry}`, state: "visible" }, { action: "click", selector: `.new-menu-popup .${entry}` }, { action: "wait", selector: SUBMIT, state: "visible" }]);
const showMachine = async (machine) => {
  await goTo(scopeOf(machine.environmentId));
  await clickNamed(".machines-col-workloads .machines-col-item", (await named("workloads", `${machine.name}-stack`)).name);
  await clickNamed(".machines-col-components .machines-col-item", machine.name);
};
const openMachines = async () => {
  await app.openFromLauncher();
  ownTab = (await app.assistant("machines.tab.new")).tabId;
};

const COMMAND = ["tail", "-n", "1", "-f", "/etc/passwd"];   // writes one line and stays
const [IMAGE, OTHER_IMAGE] = await (async () => {
  const free = [];
  for (const tag of ["1.36.1", "1.35.0", "1.34.1", "1.33.1"]) if (!(await hasImage(`docker.io/library/busybox:${tag}`))) free.push(`docker.io/library/busybox:${tag}`);
  if (free.length < 2) throw new Error("This computer already has the images the script would download and delete");
  return free;
})();
const before = await imageIds();
/** A port of this computer that nothing uses now. */
const port = await new Promise((resolve, reject) => { const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); }); });
const recordsBefore = await count();
let env, spare, byHand, byAssistant, deployed;

try {
  await app.test("New environment from the New menu", { job: "create-environment", way: "person" }, async () => {
    await openMachines();
    await newMenu("action-menu-env");
    await app.person([{ action: "type", selector: "#env-name", value: `${mark} work` }, { action: "click", selector: SUBMIT }]);
    await dialogGone();
    env = await app.until(() => named("environments", `${mark} work`), "The environment is not on the disk");
  });
  await app.test("New environment by the Assistant", { job: "create-environment", way: "assistant" }, async () => {
    const { id } = await app.assistant("machines.environment.create", { name: `${mark} spare` });
    spare = await named("environments", `${mark} spare`);
    assert.equal(spare?.id, id);
  });
  await app.test("An environment without a name is not made, and the dialog says why", { job: "create-environment", way: "failure" }, async () => {
    const was = await count();
    await newMenu("action-menu-env");
    await app.person([{ action: "click", selector: SUBMIT }, { action: "wait", selector: `${DIALOG} .machines-dialog-said`, state: "visible" }]);
    await closeDialog();
    await assert.rejects(app.assistant("machines.environment.create", { name: "   " }));
    assert.deepEqual(await count(), was);
  });

  const pullDone = async (name) => {
    await app.until(() => hasImage(name), "The image did not arrive", 180_000);
    // Podman may have the same image under another name already; then deleting it would delete the person's.
    const id = (await podman("image", "inspect", "--format", "{{.Id}}", name)).replace(/^sha256:/u, "");
    assert.ok(![...before].some((had) => had.replace(/^sha256:/u, "") === id), "this image was already here under another name");
    pulled.push(name);
  };
  await app.test("Download an image by its name in the dialog", { job: "pull-image", way: "person" }, async () => {
    await goTo('.machines-scope-menu-item[data-type="images"]');
    await click(".action-pull-img");
    await click(`${DIALOG} .source-tab-btn[data-mode="custom"]`);
    await app.person([{ action: "wait", selector: "#custom-image-ref", state: "visible" }, { action: "type", selector: "#custom-image-ref", value: IMAGE }, { action: "click", selector: `${DIALOG} .action-submit-pull` }]);
    await pullDone(IMAGE);
    await dialogGone();
  });
  await app.test("Download an image by the Assistant", { job: "pull-image", way: "assistant" }, async () => {
    await app.assistant("machines.image.pull", { type: "container", reference: OTHER_IMAGE });
    await pullDone(OTHER_IMAGE);
  });
  await app.test("A download that can't work ends as failed and leaves nothing", { job: "pull-image", way: "failure" }, async () => {
    const was = await imageIds();
    const nowhere = `localhost:9/${mark}/nothing:1`;   // nothing answers there
    let operationId = null;
    try { ({ operationId } = await app.assistant("machines.image.pull", { type: "container", reference: nowhere })); } catch { /* it failed before the command had read it back */ }
    if (operationId) await app.until(async () => (await inventory("operations")).rows.some((item) => item.id === operationId && item.status === "failed"), "The download is not reported as failed", 60_000);
    assert.deepEqual(await imageIds(), was);
  });

  await app.test("New container from the New menu", { job: "create-component", way: "person" }, async () => {
    await goTo(scopeOf(env.id));
    await newMenu("action-menu-container");
    await app.person([
      { action: "type", selector: "#cnt-name", value: `${mark}-hand` },
      { action: "select", selector: "#cnt-env", value: env.id },
      { action: "select", selector: "#cnt-workload", value: "__new__" },
      { action: "type", selector: "#cnt-image", value: IMAGE },
      { action: "click", selector: `${DIALOG} [data-tab="env"]` },
      { action: "wait", selector: "#cnt-cmd", state: "visible" },
      { action: "type", selector: "#cnt-cmd", value: COMMAND.join(" ") },
      { action: "click", selector: SUBMIT },
    ]);
    await dialogGone();
    byHand = await app.until(() => named("components", `${mark}-hand`), "The machine is not on the disk");
    assert.equal(byHand.environmentId, env.id);
    await running(byHand.id);
    const made = await container(byHand.id);
    assert.match(made.Image, /busybox:/u);
    assert.deepEqual(made.Command, COMMAND);
  });
  await app.test("New container by the Assistant", { job: "create-component", way: "assistant" }, async () => {
    const { id } = await app.assistant("machines.component.create", { name: `${mark}-ask`, environmentId: env.id, runtimeType: "podman-container", source: { type: "oci", reference: IMAGE }, command: COMMAND.join(" "), start: true, ports: [{ host: port, container: 8080 }] });
    byAssistant = await named("components", `${mark}-ask`);
    assert.equal(byAssistant?.id, id);
    await running(id);
    // The port is there for this computer only: nobody chose to open it to the network.
    const listeners = await app.until(async () => {
      const found = (await exec("ss", ["-Hltn", `sport = :${port}`])).stdout.trim().split("\n").filter(Boolean).map((line) => line.trim().split(/\s+/u)[3]);
      return found.length ? found : null;
    }, "Nothing listens at the container's port");
    assert.deepEqual([...new Set(listeners)], [`127.0.0.1:${port}`]);
  });
  await app.test("A container for an environment that isn't there is not made, nor a workload for it", { job: "create-component", way: "failure" }, async () => {
    const was = await count();
    await assert.rejects(app.assistant("machines.component.create", { name: `${mark}-lost`, environmentId: `${mark}-none`, runtimeType: "podman-container", source: { type: "oci", reference: IMAGE } }));
    // A port can't be passed on to a virtual machine: said, not saved.
    await refused(app.assistant("machines.component.create", { name: `${mark}-vm`, environmentId: env.id, runtimeType: "incus-vm", source: { type: "none" }, ports: [{ host: port, container: 80 }] }), /VM_NO_PORTS|address/u);
    assert.deepEqual(await count(), was);
  });

  // Two containers as earlier versions made them: a port open on every address, a file inside and one in a volume of the image.
  const OPEN = ".machines-open-ports .action-reload";
  const image = `localhost/${mark}-volume:1`;
  const listeners = async (at) => [...new Set((await exec("ss", ["-Hltn", `sport = :${at}`])).stdout.trim().split("\n").filter(Boolean).map((line) => line.trim().split(/\s+/u)[3].replace(/:\d+$/u, "")))];
  const read = async (id, file) => (await podman("exec", (await container(id)).Id, "cat", file)).trim();
  const inspect = async (id) => JSON.parse(await podman("inspect", (await container(id)).Id))[0];
  const volumesOf = async (id) => (await inspect(id)).Mounts.filter((mount) => mount.Type === "volume").map((mount) => mount.Name);
  const openMachine = async (name, at) => {
    const { id } = await app.assistant("machines.component.create", { name, environmentId: env.id, runtimeType: "podman-container", source: { type: "oci", reference: image }, command: COMMAND.join(" "), start: true, ports: [{ host: at, container: 8080, openToNetwork: true }] });
    await running(id);
    await podman("exec", (await container(id)).Id, "sh", "-c", "echo inside > /inside; echo volume > /data/volume");
    assert.ok((await listeners(at)).some((address) => address !== "127.0.0.1"), "the port is open to begin with");
    return id;
  };
  const closed = async (id, at, { Id: before, Config: { Hostname }, Path, Args }) => {
    await app.until(async () => { const now = await container(id); return now?.State === "running" && now.Id !== before && (await listeners(at)).join() === "127.0.0.1"; }, "The port is still open to the network", 90_000);
    assert.deepEqual([await read(id, "/inside"), await read(id, "/data/volume")], ["inside", "volume"]);
    assert.equal((await podman("ps", "--all", "--filter", `label=io.appmage.component=${id}`, "--quiet")).trim().split("\n").length, 1, "only the new one is left");
    const now = await inspect(id);
    assert.deepEqual([now.Config.Hostname, now.Path, now.Args], [Hostname, Path, Args], "it has the same name on its network and starts the same program");
  };
  let openByHand, openByAssistant;
  await app.test("An open port is said on the machine; without a yes it stays as it is", { job: "close-component-ports", way: "failure" }, async () => {
    await podman("commit", "--change", "VOLUME /data", (await container(byHand.id)).Id, image);
    pulled.push(image);
    openByHand = await openMachine(`${mark}-open`, port + 1);
    const { Id } = await container(openByHand);
    await showMachine(await named("components", `${mark}-open`));
    assert.match((await app.person([{ action: "wait", selector: OPEN, state: "visible" }, { action: "text", selector: ".machines-open-ports" }]))[1], new RegExp(String(port + 1), "u"));
    await click(OPEN);
    await answer("cancel");
    assert.equal((await container(openByHand)).Id, Id);
    await refused(app.assistant("machines.component.ports.close", { id: byHand.id }), /CONTROL_NOT_ACTIONABLE|no port/u);
  });
  await app.test("Only this computer: the port closes and everything is still in the machine", { job: "close-component-ports", way: "person" }, async () => {
    const before = await inspect(openByHand);
    await click(OPEN);
    await answer("confirm");
    await closed(openByHand, port + 1, before);
    await app.person([{ action: "wait", selector: ".machines-open-ports", state: "absent", timeout: 30_000 }]);
  });
  await app.test("The Assistant closes an open port", { job: "close-component-ports", way: "assistant" }, async () => {
    openByAssistant = await openMachine(`${mark}-open2`, port + 2);
    const before = await inspect(openByAssistant);
    await app.assistant("machines.refresh", {});
    await app.assistant("machines.component.ports.close", { id: openByAssistant });
    await closed(openByAssistant, port + 2, before);
  });

  const LOG = ".machines-logs-body";
  await app.test("The log shows what the container wrote", { job: "read-component-logs", way: "person" }, async () => {
    const wrote = (await podman("logs", (await container(byHand.id)).Id)).trim();
    assert.ok(wrote, "the container wrote its line");
    await showMachine(byHand);
    await click(".machines-col-details .action-launch-logs");
    await app.until(async () => (await app.person([{ action: "text", selector: LOG }]))[0].includes(wrote), "The log doesn't show the line");
  });
  await app.test("The Assistant reads the same log", { job: "read-component-logs", way: "assistant" }, async () => {
    const wrote = (await podman("logs", (await container(byAssistant.id)).Id)).trim();
    const { lines } = await app.assistant("machines.component.logs.read", { id: byAssistant.id, tail: 20 });
    assert.ok(lines.some((line) => line.includes(wrote)), "the line is not in the answer");
  });
  await app.test("There is no log of a machine that isn't there", { job: "read-component-logs", way: "failure" }, async () => {
    await assert.rejects(app.assistant("machines.component.logs.read", { id: `${mark}-none` }));
  });

  await app.test("Stop", { job: "stop-component", way: "person" }, async () => {
    await showMachine(byHand);
    await click(".machines-col-details .action-stop");
    await stopped(byHand.id);
    assert.ok(await runs(byAssistant.id), "the other one still runs");
  });
  await app.test("Stop by the Assistant", { job: "stop-component", way: "assistant" }, async () => {
    await app.assistant("machines.component.stop", { id: byAssistant.id });
    await stopped(byAssistant.id);
  });
  await app.test("Start", { job: "start-component", way: "person" }, async () => {
    await showMachine(byHand);
    await click(".machines-col-details .action-start");
    await running(byHand.id);
    assert.equal(await runs(byAssistant.id), false, "the other one stays stopped");
  });
  await app.test("Start by the Assistant", { job: "start-component", way: "assistant" }, async () => {
    await app.assistant("machines.component.start", { id: byAssistant.id });
    await running(byAssistant.id);
  });
  await app.test("Stopping a machine that isn't there stops no other", { job: "stop-component", way: "failure" }, async () => {
    await assert.rejects(app.assistant("machines.component.stop", { id: `${mark}-none` }));
    assert.ok(await runs(byHand.id) && await runs(byAssistant.id));
  });

  await app.test("While two machines stop, each refuses the next change and says why; tabs and reading go on", { job: "stop-component", way: "failure" }, async () => {
    // Their program ignores the engine's first signal, so each stop lasts 10 seconds.
    const both = [byHand.id, byAssistant.id];
    const work = Promise.allSettled(both.map((id) => app.assistant("machines.component.stop", { id })));
    try {
      await app.until(async () => (await Promise.all(both.map(container))).every((item) => item.State === "stopping"), "They don't stop at the same time", 9_000);
      await refused(app.assistant("machines.component.pause", { id: byHand.id }), /COMPONENT_BUSY/u);
      await app.assistant("machines.component.logs.read", { id: openByHand, tail: 5 });
      const { tabId } = await app.assistant("machines.tab.new");
      await app.assistant("machines.tab.select", { tabId: ownTab });
      await app.assistant("machines.tab.close", { tabId });
      assert.ok((await Promise.all(both.map(container))).some((item) => item.State === "stopping"), "all of it was done before the stops ended");
    } finally { await work; }
    assert.deepEqual((await work).map((one) => one.reason?.message ?? "done"), ["done", "done"]);
    for (const id of both) await stopped(id);
    for (const id of both) await app.assistant("machines.component.start", { id });
    for (const id of both) await running(id);
  });
  await app.test("A machine whose files are gone says so, that its data is still there, and what Reset would do", { job: "start-component", way: "failure" }, async () => {
    await app.assistant("machines.component.stop", { id: openByHand });
    await stopped(openByHand);
    const { Id, GraphDriver, Mounts } = await inspect(openByHand);
    const files = await realpath(path.dirname(GraphDriver.Data.UpperDir));
    assert.match(files, /\/overlay\/[0-9a-f]{64}$/u);
    // Only the files of the machine this script made are moved, next to where they were, and back whatever happens.
    const away = path.join(path.dirname(files), `${mark}-away`);
    await rename(files, away);
    const back = async () => { if (await stat(away).catch(() => null)) await rename(away, files); };
    app.cleanup(back);
    try {
      await refused(app.assistant("machines.component.start", { id: openByHand }), /INSTANCE_DAMAGED/u);
      await showMachine(await named("components", `${mark}-open`));
      await click(".machines-col-details .action-start");
      const words = await said();
      assert.ok(words.length > 80 && !words.includes(Id) && !words.includes("/overlay/"), `a sentence for people: ${words}`);
      assert.match(await podman("volume", "export", Mounts.find((mount) => mount.Type === "volume").Name), /\0volume\n/u, "what the guide says to save is there");
    } finally { await back(); }
    // The start that failed holds the machine's port a moment longer; Machines waits for it.
    await app.assistant("machines.component.start", { id: openByHand });
    await running(openByHand);
    assert.deepEqual([await read(openByHand, "/inside"), await read(openByHand, "/data/volume")], ["inside", "volume"], "trying to start it deleted nothing");
  });

  const blueprintOf = (machine) => named("blueprints", `${machine.name}-stack-blueprint`);
  await app.test("Save the workload as a blueprint", { job: "save-workload-blueprint", way: "person" }, async () => {
    await goTo(scopeOf(env.id));
    await clickNamed(".machines-col-workloads .machines-col-item", `${byHand.name}-stack`);
    await click(".machines-col-details .action-save-bp");
    const saved = await app.until(() => blueprintOf(byHand), "The blueprint is not on the disk");
    assert.match(JSON.stringify(saved.components), /busybox:/u, "it names the image");
  });
  await app.test("Save the workload as a blueprint by the Assistant", { job: "save-workload-blueprint", way: "assistant" }, async () => {
    const { id } = await app.assistant("machines.workload.blueprint.save", { id: byAssistant.workloadId });
    assert.equal((await blueprintOf(byAssistant))?.id, id);
  });
  await app.test("A workload that isn't there gives no blueprint", { job: "save-workload-blueprint", way: "failure" }, async () => {
    const was = await count();
    await assert.rejects(app.assistant("machines.workload.blueprint.save", { id: `${mark}-none` }));
    assert.deepEqual(await count(), was);
  });
  const madeFrom = async (blueprint) => {
    const workload = await app.until(async () => (await kept("workloads")).find((item) => item.blueprintId === blueprint.id && item.environmentId === spare.id), "No workload was made from the blueprint", 60_000);
    const machines = (await kept("components")).filter((item) => item.workloadId === workload.id);
    assert.equal(machines.length, 1);
    assert.match(JSON.stringify(machines[0].source), /busybox:/u);
    assert.equal(await runs(machines[0].id), false, "made, not started");
    return { workload, machine: machines[0] };
  };
  await app.test("Make machines from the blueprint", { job: "deploy-blueprint", way: "person" }, async () => {
    const blueprint = await blueprintOf(byHand);
    await goTo('.machines-scope-menu-item[data-type="blueprints"]');
    await app.person([{ action: "click", selector: ".action-deploy", words: { inside: ".machines-card", text: blueprint.metadata.name } }]);
    await app.person([{ action: "wait", selector: "#deploy-env", state: "visible" }, { action: "select", selector: "#deploy-env", value: spare.id }, { action: "click", selector: SUBMIT }]);
    await dialogGone();
    deployed = await madeFrom(blueprint);
  });
  await app.test("Make machines from the blueprint by the Assistant, and start them", { job: "deploy-blueprint", way: "assistant" }, async () => {
    const blueprint = await blueprintOf(byAssistant);
    await app.assistant("machines.blueprint.deploy", { blueprintId: blueprint.id, environmentId: spare.id });
    const { workload, machine } = await madeFrom(blueprint);
    // The blueprint keeps the port, and the first machine still uses it: that is said, and with that one stopped it starts.
    await refused(app.assistant("machines.workload.start", { id: workload.id }), /PORT_IN_USE/u);
    await app.assistant("machines.component.stop", { id: byAssistant.id });
    await stopped(byAssistant.id);
    await app.assistant("machines.workload.start", { id: workload.id });
    await running(machine.id);
  });
  await app.test("A blueprint makes nothing in an environment that isn't there", { job: "deploy-blueprint", way: "failure" }, async () => {
    const was = await count();
    await assert.rejects(app.assistant("machines.blueprint.deploy", { blueprintId: (await blueprintOf(byHand)).id, environmentId: `${mark}-none` }));
    assert.deepEqual(await count(), was);
  });

  await app.test("After closing and opening again all of it is still so", { job: ["create-environment", "pull-image", "create-component", "close-component-ports", "read-component-logs", "stop-component", "start-component", "save-workload-blueprint", "deploy-blueprint"], way: "reopen" }, async () => {
    await app.assistant("machines.component.stop", { id: byAssistant.id });
    await app.close();
    await openMachines();
    const machines = (await inventory("components")).rows;
    assert.equal(machines.find((item) => item.id === byHand.id)?.health, "running");
    assert.equal(machines.find((item) => item.id === byAssistant.id)?.health, "stopped");
    assert.ok(machines.some((item) => item.id === deployed.machine.id));
    assert.ok(await runs(byHand.id) && !(await runs(byAssistant.id)), "Podman says the same");
    await showMachine(byHand);
    await app.person([{ action: "wait", selector: ".machines-col-details .action-stop", state: "visible" }]);
    await click(".machines-col-details .action-launch-logs");
    await app.until(async () => (await app.person([{ action: "text", selector: LOG }]))[0].trim().length > 0, "The log is empty");
    assert.ok(!machines.find((item) => item.id === openByHand)?.openPorts, "its port is still closed to the network");
    const images = (await inventory("images")).rows;
    for (const name of [IMAGE, OTHER_IMAGE]) assert.ok(images.some((item) => JSON.stringify(item).includes(name.replace("docker.io/library/", ""))), `${name} is not listed`);
    assert.ok((await inventory("blueprints")).rows.some((item) => JSON.stringify(item).includes(`${byHand.name}-stack-blueprint`)));
  });

  await app.test("A machine that is gone from Podman is not started, and not made anew", { job: "start-component", way: "failure" }, async () => {
    await podman("rm", (await container(byAssistant.id)).Id);
    await assert.rejects(app.assistant("machines.component.start", { id: byAssistant.id }));
    assert.equal(await container(byAssistant.id), null, "no new, empty one stands in its place");
    assert.ok(await recorded("components", byAssistant.id), "its record is still there");
  });
  await app.test("An image is kept while a container needs it", { job: "delete-image", way: "failure" }, async () => {
    const id = (await inventory("images")).rows.find((item) => JSON.stringify(item).includes(IMAGE.replace("docker.io/library/", ""))).id;
    await refused(app.assistant("machines.image.delete", { type: "container", id, confirm: true }), /IMAGE_IN_USE|container was made from/u);
    assert.ok(await hasImage(IMAGE));
    assert.ok(await runs(byHand.id));
  });
  await app.test("An environment with machines in it is not deleted", { job: "delete-environment", way: "failure" }, async () => {
    const was = await count();
    await refused(app.assistant("machines.environment.delete", { id: env.id, confirm: true }), /ENVIRONMENT_NOT_EMPTY|still has/u);
    assert.deepEqual(await count(), was);
    assert.ok(await runs(byHand.id));
  });
  await app.test("A machine is not deleted without a yes", { job: "delete-component", way: "failure" }, async () => {
    await assert.rejects(app.assistant("machines.component.delete", { id: byHand.id, confirm: false }));
    await showMachine(byHand);
    await click(".machines-col-details .action-comp-more");
    await click(".machines-col-details .action-delete");
    await answer("cancel");
    await app.person([{ action: "sleep", ms: 1500 }]);
    assert.ok(await runs(byHand.id));
    assert.ok(await recorded("components", byHand.id));
  });
  await app.test("Delete a machine", { job: "delete-component", way: "person" }, async () => {
    await showMachine(byHand);
    await click(".machines-col-details .action-comp-more");
    await click(".machines-col-details .action-delete");
    await answer("confirm");
    await app.until(async () => !(await container(byHand.id)) && !(await recorded("components", byHand.id)), "The machine is still there", 40_000);
  });
  await app.test("Delete machines by the Assistant", { job: "delete-component", way: "assistant" }, async () => {
    const left = await ours("components");
    assert.equal(left.length, 5);
    const volumes = [...await volumesOf(openByHand), ...await volumesOf(openByAssistant)];
    assert.equal(volumes.length, 2);
    for (const item of left) await app.assistant("machines.component.delete", { id: item.id, confirm: true });
    await app.until(async () => !(await ours("components")).length, "A machine is still on the disk", 40_000);
    for (const item of left) assert.equal(await container(item.id), null);
    for (const id of [openByHand, openByAssistant]) assert.equal(await hasImage(`localhost/appmage-kept/${id}:kept`), false, "what was kept to make it again goes with it");
    for (const name of volumes) await assert.rejects(podman("volume", "inspect", name), undefined, "a volume that belonged to the container goes with it");
    await podman("rmi", image);
  });
  await app.test("Delete an image", { job: "delete-image", way: "person" }, async () => {
    await goTo('.machines-scope-menu-item[data-type="images"]');
    const short = IMAGE.replace("docker.io/library/", "");
    await app.person([{ action: "click", selector: ".machines-card .action-delete", words: { inside: ".machines-card", text: short } }]);
    await answer("confirm");
    await app.until(async () => !(await hasImage(IMAGE)), "The image is still there");
    assert.ok(await hasImage(OTHER_IMAGE), "the other one is still there");
  });
  await app.test("Delete an image by the Assistant", { job: "delete-image", way: "assistant" }, async () => {
    const id = (await inventory("images")).rows.find((item) => JSON.stringify(item).includes(OTHER_IMAGE.replace("docker.io/library/", ""))).id;
    await app.assistant("machines.image.delete", { type: "container", id, confirm: true });
    assert.equal(await hasImage(OTHER_IMAGE), false);
    assert.deepEqual(await imageIds(), before, "the images are those that were here before");
  });
  await app.test("Delete an environment", { job: "delete-environment", way: "person" }, async () => {
    for (const item of await ours("workloads")) await app.assistant("machines.workload.delete", { id: item.id, confirm: true });
    for (const item of await ours("blueprints")) await app.assistant("machines.blueprint.delete", { id: item.id, confirm: true });
    await goTo(`${scopeOf(env.id)} .action-del-env`);
    await answer("confirm");
    await app.until(async () => !(await named("environments", env.name)), "The environment is still on the disk");
  });
  await app.test("Delete an environment by the Assistant", { job: "delete-environment", way: "assistant" }, async () => {
    await app.assistant("machines.environment.delete", { id: spare.id, confirm: true });
    assert.deepEqual(await count(), recordsBefore, "the records are those that were here before");
  });
  await app.test("After closing and opening again what was deleted is still gone", { job: ["delete-component", "delete-image", "delete-environment"], way: "reopen" }, async () => {
    await app.close();
    await openMachines();
    for (const kind of ["environments", "workloads", "components", "blueprints"]) assert.ok(!JSON.stringify((await inventory(kind)).rows).includes(mark), `${kind}: something came back`);
    assert.deepEqual(await count(), recordsBefore);
    assert.deepEqual(await imageIds(), before);
  });
  if (app.target && ownTab) await app.assistant("machines.tab.close", { tabId: ownTab }).catch(() => {});   // gone already is fine
} finally {
  await app.finish();
}
