// The two checks a test machine runs on the page How to install (tests/ui/batches/installer-space-slider.json and
// installer-too-little-room.json), tried here on the installer's real markup so that they are right before they are needed.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MiniDocument, MiniEvent } from "./helpers/mini-dom.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

const batch = async name => JSON.parse(await readFile(new URL(`../../../../../tests/ui/batches/${name}.json`, import.meta.url), "utf8")).steps.find(step => step.action === "eval").code;
const run = (code, app) => new Function("document", "window", "app", `return (async () => { ${code} })();`)(globalThis.document, globalThis.window, { layoutEngine: { componentManager: { componentInstances: { installer: app } } } });
const disk = (windows, free) => ({ stableId: "win", model: "Test SSD", size: 256e9, eligible: true, ineligibleReasons: [], eraseWarnings: [], estimatedFreeBytes: free,
  detectedOperatingSystems: [{ name: "Windows 11", partition: "/dev/sda3" }],
  children: [{ type: "part", path: "/dev/sda1", parttype: "c12a7328-f81f-11d2-ba4b-00a0c93ec93b", size: 5e8 }, { type: "part", path: "/dev/sda3", fstype: "ntfs", size: windows }] });

const names = ["window", "document", "Event", "CSS", "getComputedStyle"], old = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
let OsInstallerApp, style;
before(async () => {
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), {}), document: new MiniDocument(), CSS: { escape: value => String(value) }, getComputedStyle: () => ({ getPropertyValue: () => "" }) });
  Object.defineProperty(globalThis, "Event", { configurable: true, writable: true, value: MiniEvent });
  ({ OsInstallerApp } = await import("../src/client/components/OsInstallerApp.js"));
  style = Object.getOwnPropertyDescriptor(OsInstallerApp.prototype, "applyStyles");
  Object.defineProperty(OsInstallerApp.prototype, "applyStyles", { configurable: true, value() {} });
});
after(() => {
  if (style) Object.defineProperty(OsInstallerApp.prototype, "applyStyles", style); else delete OsInstallerApp.prototype.applyStyles;
  for (const name of names) if (old[name]) Object.defineProperty(globalThis, name, old[name]); else delete globalThis[name];
});

function page(t, disks) {
  const app = new OsInstallerApp({ appClient: null });
  const doc = globalThis.document = new MiniDocument(), host = doc.createElement("div");
  host.parentNode = doc.body; doc.body.children.push(host);
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "c", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: "c", generation: 1 }; } });
  app.uiController = controller; app.initializeCapabilities(); app.markCapabilitiesReady(); app._installerLoaded = true;
  Object.assign(app, { workspaceHost: host, rpc: async () => ({}), status: { available: true, portableSetupAvailable: false }, disks, view: "how" });
  app.ensureChoice(); app.render();
  t.after(() => app.destroy());
  return app;
}

test("the slider check passes on a drive with room and sees the size it chose", async t => {
  const app = page(t, [disk(200e9, 20e9)]);
  // The small DOM has no max property on a slider; a browser does.
  const slider = app.workspaceHost.querySelector("#coexist-space-range");
  slider.max = slider.getAttribute("max");
  const result = await run(await batch("installer-space-slider"), app);
  assert.ok(result.sizes >= 4); assert.equal(result.shrinks, true); assert.equal(result.continueEnabled, true);
  assert.equal(result.chosen, app.coexistStrategy.useFreeSpaceBytes);
});

test("the slider check notices a slider that is replaced while it moves", async t => {
  const app = page(t, [disk(200e9, 20e9)]);
  app.workspaceHost.querySelector("#coexist-space-range").addEventListener("input", () => app.render());
  await assert.rejects(run(await batch("installer-space-slider"), app), /was replaced at step 0/u);
});

test("the check for too little room passes on the grey card, and refuses a drive with room", async t => {
  const result = await run(await batch("installer-too-little-room"), page(t, [disk(25e9, 5e9)]));
  assert.deepEqual([result.recommended, result.chosen, result.continueEnabled], [null, null, false]);
  assert.match(result.text, /39\.7 GB.*GB/u);
  await assert.rejects(run(await batch("installer-too-little-room"), page(t, [disk(200e9, 20e9)])), /enough room/u);
});
