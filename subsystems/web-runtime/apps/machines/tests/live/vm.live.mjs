// A virtual machine in Machines, as a person has it: made in its dialog from an installer disc, discs and a folder put in and taken
// out, and everything the bar over its display does; the same through the app's commands; what isn't there is refused.
// The disc is an empty file, so nothing is downloaded and no system runs in it: its start screen is enough for the display.
// It needs KVM and 1 GB of free memory. Run: just test-app-script <instance> <uid> machines/tests/live/vm.live.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, chown, mkdir, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Machines", name: "Machines" });
const mark = `amlive-${randomUUID().slice(0, 6)}`, NAME = `${mark}-vm`;
const { home } = await app.rpc("FileManagerRpc.getUserDirectories");
const owner = await stat(home), folder = path.join(home, mark), disc = path.join(folder, "one.iso"), other = path.join(folder, "two.iso"), shared = path.join(folder, "shared");
app.cleanup(() => rm(folder, { recursive: true, force: true }));
await mkdir(shared, { recursive: true });
for (const file of [disc, other]) { await writeFile(file, ""); await truncate(file, 4 * 1024 * 1024); }
for (const one of [folder, shared, disc, other]) await chown(one, owner.uid, owner.gid);

const click = (selector, words, more) => ({ action: "click", selector, ...(words ? { words } : {}), ...more }), rest = (ms) => ({ action: "sleep", ms });
const wait = (selector, state = "visible") => ({ action: "wait", selector, state, timeout: 30_000 }), type = (selector, value) => ({ action: "type", selector, value });
const DIALOG = ".machines-modal", DETAILS = ".machines-col-details", TAB = (id) => `.oas-tab[data-tab-id=${JSON.stringify(id)}]`;
const evaluate = async (code) => (await app.person([{ action: "eval", code }]))[0];
const read = async (id, input) => { const now = await app.assistant("app.state.read", input ? { id, input } : { id }); return now.value ?? now; };
const list = async (kind) => (await read("machines.inventory", { kind, limit: 100 })).rows;
const active = async () => (await read("machines.state")).activeTab?.id;
const does = (command, input) => app.assistant(`machines.${command}`, input);
const devices = async () => (await does("component.devices.list", { id: vm.id })).devices;
const viewer = () => app.rpc("MachinesConsoleRpc.getViewerStatus", { sessionId: `native-${vm.id}` });
const shows = (test, what) => app.until(async () => { const now = await viewer(); return test(now) && now; }, what, 30_000);
const connected = () => shows((now) => now.connected === true && now.displayActive === true, "The display is not connected");
app.whileOpen(async () => {
  if (vm) await app.rpc("MachinesConsoleRpc.ungrab", { sessionId: `native-${vm.id}` }).catch(() => {});
  for (const [kind, one] of [["components", "component"], ["workloads", "workload"], ["environments", "environment"]])
    for (const item of await list(kind)) if (String(item.name || item.title || "").startsWith(mark)) {
      if (kind === "components") await does("component.stop", { id: item.id, force: true }).catch(() => {});
      await does(`${one}.delete`, { id: item.id, confirm: true });
      await app.until(async () => !(await list(kind)).some((left) => left.id === item.id), `${kind} left behind`, 60_000);
    }
});

let vm = null, env, list0, display;
const place = `/run/user/${owner.uid}/appmage/spice-shots`, shots = async () => (await readdir(place).catch(() => [])).map((name) => path.join(place, name));
/** To the machine's own page: the environment, its workload, the machine. */
const show = async () => {
  if (!(await evaluate('return Boolean([...document.querySelectorAll(".machines-scope-btn")].find((e) => e.getClientRects().length));'))) await app.person([click(".oas-add-tab-button"), rest(1500)]);
  await app.person([click(".machines-scope-btn"), rest(400), click(`.machines-scope-menu-item[data-type="environment"][data-id="${env.id}"]`), rest(900), click(".machines-col-workloads .machines-col-item span", `${NAME}-stack`), rest(700), click(".machines-col-components .machines-col-item span", NAME), wait(`${DETAILS} .action-launch-display`)]);
};
const device = (kind, test, what) => app.until(async () => { const found = (await devices()).find((item) => item.kind === kind); return test(found) && (found || true); }, what, 40_000);
/** Force stop with its question, or start, with the buttons over the machine. */
const power = async (on) => {
  if (on) await app.person([click(`${DETAILS} .action-start`)]);
  else { await app.person([click(`${DETAILS} .action-comp-more`), rest(300), click(`${DETAILS} .action-force-stop`)]); await app.overlay([wait(".oud-message"), rest(300), click(".oud-actions button:last-child")]); }
  await app.until(async () => ((await list("components")).find((item) => item.id === vm.id)?.health === "running") === on, on ? "It does not start" : "It does not stop", 90_000);
};
const discsAndFolder = async () => {
  await show();
  await app.person([wait(".action-insert-disc")]);
  await app.person([click(".action-insert-disc")]); await app.chooseFile(other);
  await device("iso", (one) => one?.path === other, "The other disc is not in it");
  await app.person([rest(1000)]);
  await app.person([click(".action-choose-folder")]); await app.chooseFolder(shared);
  await app.person([wait("#machine-folder-place"), type("#machine-folder-place", "/mnt/live"), click(".action-share")]);
  await device("folder", (one) => one?.guestPath === "/mnt/live" && one.readOnly === true, "The folder is not shared");
  await power(false); // no system runs in it that could let go of a device
  await show();
  for (const words of ["Stop sharing", "Eject"]) await app.person([rest(1200), click(".action-remove-device", words)]);
  await app.until(async () => !(await devices()).length, "Something is still in it", 40_000);
  await access(shared); await access(other);
  await power(true);
};
const menu = async (entry) => {
  const item = `.machines-dropdown-item.${entry}`;
  if (!(await evaluate(`return Boolean(document.querySelector(${JSON.stringify(item)})?.getClientRects().length);`))) await app.person([click(".capability-action-btn"), rest(400)]);
  await app.person([click(item)]);
};
const openDisplay = async () => {
  await show(); list0 = await active();
  await app.person([click(`${DETAILS} .action-launch-display`)]);
  display = await app.until(async () => { const now = await active(); return now !== list0 && now; }, "No display opened");
  await connected();
};
const overTheDisplay = async () => {
  await openDisplay();
  const { autoScale } = await viewer();
  await menu("action-autoscale"); await shows((now) => now.autoScale === !autoScale, "Its size did not change");
  await menu("action-autoscale"); await shows((now) => now.autoScale === autoScale, "Its size did not change back");
  const { combosQueued } = await viewer();
  await menu("action-cad"); await shows((now) => now.combosQueued > combosQueued && now.lastCombo === "ctrl-alt-del", "The keys were not sent");
  const had = await shots();
  await menu("action-screenshot");
  await app.overlay([wait(".oud-message"), rest(300), click(".oud-actions button")]);
  const made = (await shots()).filter((file) => !had.includes(file)); assert.equal(made.length, 1, "no picture was saved");
  assert.ok((await stat(made[0])).size > 100); await rm(made[0]);
  await menu("action-reconnect"); await connected();
  await app.person([rest(1500)]);
};
const fullscreen = async () => {
  await app.person([click(".capability-fs-btn")]);
  await app.until(() => evaluate("return Boolean(document.fullscreenElement);"), "It does not fill the screen"); await app.person([rest(1000)]);
  const top = () => app.hands.do([{ move: [0.5, 0.5] }, { wait: 0.3 }, { move: [0.5, 0.02] }, { wait: 0.3 }, { move: [0.51, 0.001] }, { wait: 0.8 }]); // the mouse at the top brings the bar
  await top();
  await app.person([click(".capability-pin-btn")]); await app.until(() => evaluate('return document.querySelector(".capability-pin-btn").classList.contains("pinned");'), "The bar is not pinned");
  await app.person([click(".capability-pin-btn")]); await app.until(() => evaluate('return !document.querySelector(".capability-pin-btn").classList.contains("pinned");'), "The bar is still pinned");
  await app.hands.do([{ move: [0.5, 0.6] }, { wait: 4.5 }]); await top();
  await app.person([click(".capability-fs-btn")]);
  await app.until(() => evaluate("return !document.fullscreenElement;"), "It still fills the screen"); await app.person([rest(1000)]);
};
const captured = async () => {
  await menu("action-cursor"); await shows((now) => now.mouseGrabbed === true && now.keyboardGrabbed === true, "The mouse is not in the machine");
  await does("console.cursor-capture.set", { id: vm.id, captured: false }); // the mouse is in the machine: nobody can click now
  await shows((now) => now.mouseGrabbed === false && now.keyboardGrabbed === false, "The mouse is still in the machine");
};
const closeDisplay = () => app.person([click(`.oas-tab-row[data-tab-id=${JSON.stringify(display)}] .oas-tab-close`), rest(800)]);

try {
  await app.openFromLauncher();
  env = await does("environment.create", { name: `${mark} work` });
  await app.test("Make a virtual machine from an installer disc", { job: "create-component", way: "person" }, async () => {
    await access("/dev/kvm").catch(() => app.notHere("This computer can't run virtual machines", { rest: true }));
    if (!(await evaluate('return Boolean(document.querySelector(".action-new-main")?.getClientRects().length);'))) await app.person([click(".oas-add-tab-button"), rest(1500)]);
    await app.person([click(".action-new-main"), rest(400), click(".action-menu-vm"), wait("#vm-name"), rest(1500)]);
    await app.person([type("#vm-name", NAME), { action: "select", selector: "#vm-env", value: env.id }, { action: "select", selector: "#vm-workload", value: "__new__" }, click('input[name="boot-src"][value="iso"]'), type("#vm-iso-path", disc),
      click(`${DIALOG} .tab-btn[data-tab="compute"]`), rest(300), click('.ram-pill[data-ram="1GiB"]'), rest(300), click('.disk-pill[data-disk="10GiB"]'), rest(300), click(`${DIALOG} .action-submit`), { action: "wait", selector: DIALOG, state: "absent", timeout: 60_000 }]);
    vm = await app.until(async () => (await list("components")).find((item) => item.name === NAME && item.health === "running"), "The virtual machine does not run", 180_000);
  });
  if (!vm) app.stopped ||= "The virtual machine could not be made";
  await app.test("Another disc and a shared folder, in and out again", { job: ["list-component-devices", "insert-iso", "share-folder", "remove-component-device"], way: "person" }, discsAndFolder);
  await app.test("Its display: size, keys, a picture, connect again", { job: ["set-console-autoscale", "send-console-key", "take-console-screenshot", "reconnect-console"], way: "person" }, overTheDisplay);
  await app.test("Its display on the whole screen, with the bar pinned", { job: ["set-console-fullscreen", "set-console-hud-pin"], way: "person" }, fullscreen);
  await app.test("The mouse into the machine and out of it", { job: "set-console-cursor-capture", way: "person" }, captured);
  await app.test("The Assistant does the same", { job: ["list-component-devices", "insert-iso", "share-folder", "remove-component-device", "set-console-autoscale", "set-console-hud-pin", "send-console-key", "take-console-screenshot", "reconnect-console"], way: "assistant" }, async () => {
    const { id } = vm;
    await does("component.iso.insert", { id, path: disc });
    await does("component.folder.add", { id, path: shared, guestPath: "/mnt/live", readOnly: true });
    assert.deepEqual((await devices()).map((item) => item.kind).sort(), ["folder", "iso"]);
    await does("component.stop", { id, force: true });
    for (const item of await devices()) await does("component.device.detach", { id, device: item.device });
    assert.equal((await devices()).length, 0);
    await does("component.start", { id }); await connected();
    const { autoScale } = await viewer();
    for (const enabled of [!autoScale, autoScale]) await does("console.autoscale.set", { id, enabled });
    for (const pinned of [true, false]) await does("console.hud-pin.set", { id, pinned });
    await does("console.key.send", { id, combo: "ctrl-alt-del" });
    const had = await shots(), shot = await does("console.screenshot.take", { id }); assert.ok(shot.width > 0);
    for (const file of (await shots()).filter((one) => !had.includes(one))) await rm(file);
    await does("console.reconnect", { id }); await connected();
  });
  await app.test("The Assistant puts the mouse into the machine and out of it", { job: "set-console-cursor-capture", way: "assistant" }, async () => {
    for (const value of [true, false]) await does("console.cursor-capture.set", { id: vm.id, captured: value });
  });
  await app.test("What isn't there or makes no sense is refused, and the machine stays as it is", { job: ["list-component-devices", "insert-iso", "share-folder", "remove-component-device", "set-console-autoscale", "set-console-fullscreen", "set-console-hud-pin", "send-console-key", "take-console-screenshot", "reconnect-console", "set-console-cursor-capture"], way: "failure" }, async () => {
    const { id } = vm, none = "amlive-none", seen = async () => JSON.stringify([await devices(), (await viewer()).autoScale]), before = await seen();
    for (const [command, input] of [["component.devices.list", { id: none }], ["component.iso.insert", { id, path: path.join(folder, "no.iso") }], ["component.iso.insert", { id: none, path: disc }], ["component.folder.add", { id, path: path.join(folder, "no"), guestPath: "/mnt/live" }],
      ["component.folder.add", { id, path: "/etc", guestPath: "/mnt/live" }], ["component.device.detach", { id, device: "no-such-device" }], ["console.autoscale.set", { id: none, enabled: true }],
      ["console.fullscreen.set", { id: none, enabled: true }], ["console.hud-pin.set", { id: none, pinned: true }], ["console.key.send", { id, combo: "any-key" }], ["console.screenshot.take", { id: none }], ["console.reconnect", { id: none }], ["console.cursor-capture.set", { id: none, captured: true }]])
      await assert.rejects(does(command, input), `${command} took ${JSON.stringify(input)}`);
    assert.equal(await seen(), before);
  });
  await closeDisplay();
  await app.test("Closed and opened again, the machine is there and all of it works", { job: ["create-component", "list-component-devices", "insert-iso", "share-folder", "remove-component-device", "set-console-autoscale", "send-console-key", "take-console-screenshot", "reconnect-console", "set-console-cursor-capture", "set-console-fullscreen", "set-console-hud-pin"], way: "reopen" }, async () => {
    await app.close(); await app.openFromLauncher();
    await discsAndFolder(); await overTheDisplay(); await captured(); await fullscreen(); await closeDisplay();
  });
  app.notRun("Give a USB device to the machine", { job: "connect-usb", way: "person" }, "It needs a USB device that this computer can do without");
  app.notRun("Make the storage larger", { job: "grow-storage", way: "person" }, "It can't be undone");
  app.notRun("Delete a shared resource of an earlier version", { job: "delete-resource", way: "person" }, "This version makes none");
} finally { await app.finish(); }
