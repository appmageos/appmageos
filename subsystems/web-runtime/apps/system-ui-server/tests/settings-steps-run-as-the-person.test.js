// Steps no request asked for (the start of the session, a timer, another service) read the person's settings too. Without a
// person set they failed with "Authenticated OS user context is required": at every sign-in the workspaces of several monitors
// were not set and a style that moved to the App Store was not kept, and a change of the look was not in force.
import { test } from "node:test";
import assert from "node:assert/strict";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import ThemeService from "../src/server/services/ThemeService.js";

/** A person is set only inside runAsSessionOwner. */
function person() {
  let set = false;
  return {
    get set() { return set; },
    async run(fn) { const before = set; set = true; try { return await fn(); } finally { set = before; } },
    need() { if (!set) throw new Error("Authenticated OS user context is required."); },
  };
}

test("the compositor is told about the monitors when nobody asked", async () => {
  const who = person(), told = [], warned = [], service = Object.create(OSConfigurationService.prototype);
  Object.defineProperty(service, "log", { value: { warn: (...args) => warned.push(args) } });
  Object.assign(service, {
    runAsSessionOwner: (fn) => who.run(fn),
    getSettings: async (name) => { who.need(); return name === "workspaces" ? { monitors: "main" } : { mainMonitor: "eDP-1" }; },
    getDisplays: async () => [{ name: "eDP-1", enabled: true, currentMode: "1920x1080", position: "0,0", scale: 1 }],
    appServer: { getService: async () => ({ setWorkspaceMode: async (...args) => { told.push(args); } }) },
  });
  await service.applyWorkspaceMode();
  assert.deepEqual([told, warned], [[["main", "eDP-1"]], []]);
});

test("every part that brings a change into force runs as the person", async () => {
  const who = person(), ran = [], service = Object.create(OSConfigurationService.prototype);
  Object.assign(service, {
    runAsSessionOwner: (fn) => who.run(fn),
    findHelpersByBinding: () => [{ async onSettingsChanged() { who.need(); ran.push("helper"); } }],
    appliers: new Map([["appearance", new Set([async () => { who.need(); ran.push("service"); }])]]),
    applier: { apply: async (_group, parts) => { for (const part of parts) await part(); } },
  });
  await service.applySettings("appearance", {}, { user: { uid: 1000 }, previous: {} });
  assert.deepEqual(ran, ["helper", "service"]);
});

test("a style that moved to the App Store is kept at the start, as the person", async () => {
  const who = person(), service = Object.create(ThemeService.prototype), kept = [];
  Object.defineProperty(service, "log", { value: { info() {}, warn: (...args) => kept.push(args) } });
  Object.assign(service, {
    appServer: { getService: async () => ({ runAsSessionOwner: (fn) => who.run(fn) }) },
    keepMovedTheme: async () => { who.need(); kept.push("kept"); },
  });
  await service.initialize().catch(() => {}); // what comes after this step is not looked at here
  assert.deepEqual(kept, ["kept"]);
});
