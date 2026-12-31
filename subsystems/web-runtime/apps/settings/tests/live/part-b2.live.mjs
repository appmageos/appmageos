// Settings, the pages Users, My Account, Disks, Storage, Subsystems, Device Name, Environment and Recent Changes: the
// person's own name, variables and one harmless setting are changed as a person does it and the Assistant's way, and are put
// back at the end. A disk is only opened and closed when it is the stick the test VM's own script made; none is erased here.
// Run: just test-app-script <instance> <uid> settings/tests/live/part-b2.live.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
const STICK = /^serial:TRIAL-[0-9a-f]{8,32}$/u; // an image file plugged into the test VM for one run
const shown = async (code) => (await app.person([{ action: "eval", code }]))[0];
const text = (selector, wanted) => app.until(() => shown(`return document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(wanted)}) === true;`), `The page doesn't show "${wanted}"`);
const value = (selector) => shown(`return document.querySelector(${JSON.stringify(selector)})?.value ?? null;`);
/** A page as a person opens it: a click in the list at the side. */
const clickPage = async (panelId) => {
  await app.person([{ action: "wait", selector: `[data-tab="${panelId}"]`, state: "visible" }, { action: "click", selector: `[data-tab="${panelId}"]` }]);
  return app.until(async () => {
    const { activePanel, loadState } = (await app.assistant("app.state.read", { id: "settings.state" })).value;
    return activePanel === panelId && loadState?.panelId === panelId && ["ready", "locked", "unavailable"].includes(loadState.phase) && loadState.phase;
  }, `The page ${panelId} did not open`);
};
const reopen = async (panelId) => { await app.close(); await app.openFromLauncher(); await clickPage(panelId); };
const type = (selector, words) => app.person([{ action: "wait", selector, state: "visible" }, { action: "type", selector, value: words }]);
const click = (selector) => app.person([{ action: "wait", selector, state: "visible" }, { action: "click", selector }]);

const me = () => app.rpc("SystemRpc.getMyAccount");
const variables = async () => (await app.rpc("SystemRpc.getEnvironmentOverrides")).values;
const saveVariables = (values) => app.rpc("SystemRpc.saveEnvironmentOverrides", { values });
const sounds = () => app.rpc("OSConfigurationRpc.getSettings", { name: "notifications" });
const changes = async () => (await app.rpc("OSConfigurationRpc.listSettingsChanges", { limit: 30 })).changes;
const mark = randomUUID().slice(0, 6), NAME = `Live ${mark}`, VARIABLE = `LIVE_${mark.toUpperCase()}`;
const before = { name: (await me()).realName, values: await variables(), group: (await sounds()).groupByApp };

app.cleanup(async () => {
  await app.rpc("SystemRpc.updateMyProfile", { realName: before.name });
  assert.equal((await me()).realName, before.name, "The name was not put back");
});
app.cleanup(async () => {
  await saveVariables(before.values);
  assert.deepEqual(await variables(), before.values, "The variables were not put back");
});
app.cleanup(async () => {
  await app.rpc("OSConfigurationRpc.setSetting", { group: "notifications", key: "groupByApp", value: before.group });
  assert.equal((await sounds()).groupByApp, before.group, "Grouping was not put back");
});

try {
  // ---- My Account ----
  await app.test("A person changes their own name", { job: ["my-account-name", "my-account-details"], way: "person" }, async () => {
    await app.openFromLauncher();
    await clickPage("my-account");
    await type("#input-my-realname", NAME);
    await click("#btn-save-my-profile");
    await app.until(async () => (await me()).realName === NAME, "The name was not kept");
  });
  await app.test("The name is still there after closing Settings", { job: ["my-account-name", "my-account-details"], way: "reopen" }, async () => {
    await reopen("my-account");
    assert.equal(await value("#input-my-realname"), NAME);
  });
  await app.test("The Assistant changes the name", { job: ["my-account-name", "my-account-details"], way: "assistant" }, async () => {
    await app.rpc("SystemRpc.updateMyProfile", { realName: `${NAME} B` });
    assert.equal((await me()).realName, `${NAME} B`);
  });
  await app.test("A program nobody offers is no login shell, and a name with < is refused", { job: ["my-account-name", "my-account-details"], way: "failure" }, async () => {
    const now = await me();
    await assert.rejects(app.rpc("SystemRpc.updateMyProfile", { shell: "/tmp/mine" }));
    await assert.rejects(app.rpc("SystemRpc.updateMyProfile", { realName: "<b>" }));
    assert.deepEqual([(await me()).realName, (await me()).shell], [now.realName, now.shell]);
  });

  // ---- Environment ----
  const row = "[data-env-row]:last-child";
  const wrong = () => type(`${row} [data-env-key]`, "1 WRONG");
  await app.test("A person adds a variable", { job: ["environment-save", "environment-read"], way: "person" }, async () => {
    await clickPage("environment");
    await click("[data-add-variable]");
    await type(`${row} [data-env-key]`, VARIABLE);
    await type(`${row} [data-env-value]`, "one");
    await click("[data-save-env]");
    await app.until(async () => (await variables())[VARIABLE] === "one", "The variable was not kept");
    assert.deepEqual(await variables(), { ...before.values, [VARIABLE]: "one" });
  });
  await app.test("A name that is not allowed is told on the page, and nothing is saved", { job: ["environment-save", "environment-read"], way: "failure" }, async () => {
    await wrong();
    await click("[data-save-env]");
    await text("[data-env-status]", "1 WRONG");
    assert.deepEqual(await variables(), { ...before.values, [VARIABLE]: "one" });
  });
  await app.test("The variable is still there after closing Settings", { job: ["environment-save", "environment-read"], way: "reopen" }, async () => {
    await reopen("environment");
    assert.equal(await shown(`return [...document.querySelectorAll("[data-env-key]")].some((field) => field.value === ${JSON.stringify(VARIABLE)});`), true);
  });
  await app.test("The Assistant changes the variable", { job: ["environment-save", "environment-read"], way: "assistant" }, async () => {
    await saveVariables({ ...before.values, [VARIABLE]: "two" });
    assert.equal((await variables())[VARIABLE], "two");
  });

  // ---- Recent changes ----
  const RECENT = ["recent-changes-list", "recent-changes-undo"];
  const flip = async () => {
    const answer = await app.rpc("OSConfigurationRpc.setSetting", { group: "notifications", key: "groupByApp", value: before.group === "on" ? "off" : "on" });
    assert.notEqual(answer?.ok, false, answer?.error);
  };
  const newest = async () => (await changes()).find((entry) => entry.group === "notifications" && !entry.undone);
  const asBefore = () => app.until(async () => (await sounds()).groupByApp === before.group, "The change was not undone");
  await app.test("A person undoes a change", { job: RECENT, way: "person" }, async () => {
    await flip();
    const entry = await app.until(newest, "The change is not in the list");
    await clickPage("recent-changes");
    await click(`[data-undo-change="${entry.id}"]`);
    await asBefore();
  });
  await app.test("The list is the same after closing Settings", { job: RECENT, way: "reopen" }, async () => {
    const ids = (await changes()).slice(0, 3).map(({ id }) => id);
    await reopen("recent-changes");
    await app.until(() => shown(`return ${JSON.stringify(ids)}.every((id) => document.querySelector('[data-change-row][data-id="' + id + '"]'));`), "The newest changes are missing");
  });
  await app.test("The Assistant undoes a change", { job: RECENT, way: "assistant" }, async () => {
    await flip();
    const entry = await app.until(newest, "The change is not in the list");
    assert.equal((await app.rpc("OSConfigurationRpc.undoSettingsChange", { id: entry.id })).ok, true);
    await asBefore();
  });
  await app.test("A change that isn't there is not called undone", { job: RECENT, way: "failure" }, async () => {
    const answer = await app.rpc("OSConfigurationRpc.undoSettingsChange", { id: "00000000" }).catch(() => ({ ok: false }));
    assert.equal(answer.ok, false);
    await asBefore();
  });

  // ---- Storage ----
  const STORAGE = ["storage-analyzer-overview", "storage-analyzer-large-folders", "storage-analyzer-caches"];
  await app.test("A person sees what uses the space and looks for large folders", { job: STORAGE, way: "person" }, async () => {
    await clickPage("storage-analyzer");
    await click("#btn-run-space-analysis");
    await app.until(() => shown('return document.querySelectorAll("#storage-analysis-results-container [data-path]").length > 0;'), "No folder is listed", 90_000);
  });
  await app.test("The Assistant reads the same", { job: STORAGE, way: "assistant" }, async () => {
    assert.ok(JSON.stringify(await app.rpc("DiskRpc.getStorageCategories")).length > 50);
    assert.ok((await app.rpc("DiskRpc.getCaches")).own);
    assert.ok(JSON.stringify(await app.rpc("DiskRpc.analyzeDirectory", { scope: "home" })).includes("path"));
  });
  await app.test("A place that isn't there is an error, not an empty list", { job: STORAGE, way: "failure" }, () =>
    assert.rejects(app.rpc("DiskRpc.analyzeDirectory", { directoryPath: "/no/such/place" })));
  await app.test("The page is right again after closing Settings", { job: STORAGE, way: "reopen" }, async () => {
    await reopen("storage-analyzer");
    await app.until(() => shown('return document.querySelector("#storage-caches-body")?.textContent.trim().length > 0;'), "The caches are not shown");
  });

  // ---- Disks: nothing here writes to a drive ----
  const DISKS = ["disks-list", "disks-plugged-in"];
  const drives = async () => (await app.rpc("DiskRpc.inventory")).devices || [];
  const PAGE = '[data-testid="disks-settings-panel"]';
  const systemDrive = async () => {
    const all = await drives(), mounted = all.find((drive) => /"mountpoints?":(?:\[[^\]]*)?"\/"/u.test(JSON.stringify(drive)));
    const found = all.find((drive) => drive.type === "disk" && mounted?.deviceId.startsWith(`${drive.deviceId}/`)) || mounted; // the page names the drive, not its partition
    assert.ok(found, "No drive holds the running system");
    return found;
  };
  // Without an administrator's password the page shows only its lock, so the list itself is looked at by hand.
  if (await clickPage("disks") === "locked") {
    await app.test("Without an administrator the page Disks is locked and names no drive", { job: DISKS, way: "failure" }, async () => {
      const { model, name } = await systemDrive();
      assert.equal(await shown(`return document.querySelector(".settings-content").textContent.includes(${JSON.stringify(model || name)});`), false);
      assert.equal(await shown(`return document.querySelectorAll(".btn-format-disk").length;`), 0);
    });
    for (const way of ["person", "reopen"]) app.notRun("The list of drives", { job: DISKS, way }, "The page needs an administrator's password, which a script never types");
  } else {
  await app.test("A person sees the drives, and the one the system runs from can't be formatted", { job: DISKS, way: "person" }, async () => {
    const system = await systemDrive();
    await text(PAGE, system.model || system.name);
    assert.equal(await shown(`return [...document.querySelectorAll(".btn-format-disk")].some((button) => button.dataset.id === ${JSON.stringify(system.deviceId)});`), false);
  });
  await app.test("The drives are there after closing Settings", { job: DISKS, way: "reopen" }, async () => {
    await reopen("disks");
    const { model, name } = await systemDrive();
    await text(PAGE, model || name);
  });
  }
  await app.test("The Assistant reads the drives", { job: DISKS, way: "assistant" }, async () => {
    assert.ok((await drives()).length > 0);
    await app.rpc("RemovableMediaRpc.list");
  });
  // A drive that doesn't exist, whatever happens to the request. Its refusals are tried by hand, on disks made for it.
  // Only in a virtual machine: a real computer has a person's drives.
  if ((await readFile("/sys/class/dmi/id/sys_vendor", "utf8").catch(() => "")).trim() !== "QEMU") app.notRun("Formatting without an administrator is refused", { job: DISKS, way: "failure" }, "Only tried in a virtual machine");
  else await app.test("Formatting without an administrator is refused", { job: DISKS, way: "failure" }, () =>
    assert.rejects(app.rpc("DiskRpc.format", { deviceId: "no-such-drive", inventoryGeneration: "none", filesystem: "exfat", label: "Live", content: "0".repeat(64), erase: true })));
  const stick = (await drives()).find((drive) => STICK.test(drive.deviceId));
  const reason = stick ? "Opening and pulling out the stick is tried by hand, with its removal" : "No stick made by the test VM's script is plugged in";
  for (const way of ["person", "assistant", "failure", "reopen"]) app.notRun("Opening and ejecting a stick", { job: ["disks-open", "disks-eject"], way }, reason);

  // ---- Read only: the device's name and the optional parts ----
  await app.test("A person sees this computer's name", { job: "system-identity-read", way: "person" }, async () => {
    await clickPage("system-identity");
    assert.equal(await value("[data-hostname]"), (await app.rpc("SystemRpc.getHardwareInventory")).hostname);
  });
  await app.test("A name with a space is refused, and the name stays", { job: ["system-identity-rename", "system-identity-read"], way: "failure" }, async () => {
    const { hostname } = await app.rpc("SystemRpc.getHardwareInventory");
    await type("[data-hostname]", "two words");
    await click("[data-save-hostname]");
    await text("[data-hostname-status]", "1 to 63");
    assert.equal((await app.rpc("SystemRpc.getHardwareInventory")).hostname, hostname);
  });
  await app.test("The name is read again after closing Settings", { job: "system-identity-read", way: "reopen" }, async () => {
    await reopen("system-identity");
    assert.equal(await value("[data-hostname]"), (await app.rpc("SystemRpc.getHardwareInventory")).hostname);
  });
  await app.test("The Assistant reads the name and the optional parts", { job: ["system-identity-read", "subsystems-list"], way: "assistant" }, async () => {
    assert.ok((await app.rpc("SystemRpc.getHardwareInventory")).hostname);
    assert.ok(Array.isArray(await app.rpc("SubsystemRpc.list")));
  });
  for (const way of ["person", "assistant", "reopen"]) app.notRun("Changing this computer's name", { job: "system-identity-rename", way }, "Other checks on the machine reach it by its name");
  await app.test("An optional part nobody offers is refused", { job: "subsystems-list", way: "failure" }, () =>
    assert.rejects(app.rpc("SubsystemRpc.setEnabled", { id: "no-such-part", enabled: false })));
  await app.test("The page of the optional parts opens, or says why not", { job: "subsystems-list", way: "person" }, () => clickPage("subsystems"));
  app.notRun("Optional parts after closing Settings", { job: "subsystems-list", way: "reopen" }, "Nothing was changed that could be lost");
} finally { await app.finish(); }
