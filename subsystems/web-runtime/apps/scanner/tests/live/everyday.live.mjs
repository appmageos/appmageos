// Scanner, every job as a person does it, with SANE's own test scanner, which is switched on for the time of the run:
// nothing on the glass of a real scanner is read. The files land in Pictures/Scans; exactly those of the run are removed.
// The Assistant's way is in `just test-scanner-live`.
// Run: just test-apps-live --instance <n> --app org.appmage.Scanner
import assert from "node:assert/strict";
import { chmod, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Scanner", name: "Scanner" });
const SWITCH = "/etc/sane.d/dll.d/appmage-live-everyday", { pictures, home } = await app.rpc("FileManagerRpc.getUserDirectories");
const folder = path.join(pictures || path.join(home, "Pictures"), "Scans"), isNew = !(await stat(folder).catch(() => null));
const files = async () => new Set(await readdir(folder).catch(() => [])), before = await files();
const read = async (id) => { const now = await app.assistant("app.state.read", { id }); return now.value ?? now; };
const state = () => read("scanner.state");
const press = (command, more = {}) => ({ action: "click", selector: `[data-command="${command}"]`, ...more });
const field = async (name, value) => { await app.person([{ action: "select", selector: `.scanner-settings select[data-focus-key="${name}"]`, value: String(value) }]); await app.until(async () => String((await state())[name]) === String(value), `${name} is not ${value}`); };
const pagesIn = async (file) => Number(/\/Type \/Pages \/Count (\d+)/u.exec((await readFile(file)).toString("latin1"))?.[1]);
const ended = (more = () => true) => app.until(async () => { const now = await state(); return !now.isScanning && more(now) && now; }, "The scan did not end", 120_000);
const scan = async (more) => { await app.person([press("scanner.document.scan")]); return ended(more); };
const others = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter((item) => item.appId !== app.appId);
/** The window that a click opens; it is closed, and Scanner has the keyboard again. */
const opens = async (command) => {
  const known = new Set((await others()).map((item) => item.id));
  await app.person([press(command)]);
  const found = await app.until(async () => (await others()).find((item) => !known.has(item.id)), "No window opened");
  await app.rpc("DesktopWindowRpc.performAction", { id: found.id, action: "close" });
  await app.until(async () => !(await others()).some((item) => item.id === found.id), "That window did not close");
  await app.rpc("DesktopWindowRpc.performAction", { id: (await app.windows())[0].id, action: "focus" });
};
const chosen = async () => {
  await app.until(async () => !(await state()).searching, "The search did not end", 60_000);
  const device = await app.until(async () => (await read("scanner.devices")).find((item) => item.device.startsWith("test:"))?.device, "The test scanner is not found");
  const name = (await read("scanner.devices")).find((item) => item.device === device);
  await app.person([{ action: "click", selector: ".scanner-row", words: `${name.vendor} ${name.model}`.trim(), optional: true }]);
  if ((await state()).selectedDevice !== device) await app.person([{ action: "click", selector: ".scanner-row" }]);
  await app.until(async () => { const now = await state(); return now.selectedDevice === device && now.offeredKnown; }, "The test scanner is not chosen", 60_000);
};
const refused = (command, input) => assert.rejects(app.assistant(command, input), `${command} took ${JSON.stringify(input)}`);
let mode = null;
const locked = async (work) => { mode = (await stat(folder)).mode & 0o7777; await chmod(folder, 0o500); try { return await work(); } finally { await chmod(folder, mode); mode = null; } };

await writeFile(SWITCH, "test\n", { flag: "wx" });
app.cleanup(() => rm(SWITCH, { force: true }));
app.cleanup(async () => { if (mode !== null) await chmod(folder, mode); for (const name of await files()) if (!before.has(name)) await rm(path.join(folder, name), { force: true }); if (isNew) await rmdir(folder).catch(() => {}); });

try {
  await app.test("Look for scanners and choose one", { job: ["discover-scanners", "select-device"], way: "person" }, async () => {
    await app.openFromLauncher();
    const now = await state();
    assert.ok(!now.document && !now.unsavedPages && !now.isScanning, "A scan is at hand already");
    app.whileOpen(async () => { if ((await state()).unsavedPages) await app.assistant("scanner.pages.drop"); if ((await state()).document) await app.assistant("scanner.document.new"); });
    await app.until(async () => !(await state()).searching, "The search did not end", 60_000);
    await app.person([press("scanner.refresh")]);
    await chosen();
  });
  await app.test("Set colour, resolution, page size and kind of file", { job: "configure-settings", way: "person" }, async () => {
    const { offered } = await state();
    await field("source", offered.sources.find((item) => !item.feeder).name);
    await field("kind", "png");
    await field("mode", "Gray");
    await field("resolution", 75);
    if (offered.pageSizes) await field("pageSize", "a5");
  });
  await app.test("Scan a picture, open it and show it in Files", { job: ["scan-document", "open-document", "show-in-files"], way: "person" }, async () => {
    const now = await scan((one) => one.document);
    assert.equal((await readFile(now.document.path)).subarray(1, 4).toString(), "PNG");
    await opens("scanner.document.open");
    await opens("scanner.document.show-in-files");
  });
  await app.test("Two pages in one PDF, one taken out, then a new document", { job: ["scan-document", "remove-page", "start-new-document"], way: "person" }, async () => {
    await field("kind", "pdf");
    const first = await scan((one) => one.document?.kind === "pdf"), file = first.document.path;
    await scan((one) => one.document?.pages.length === 2);
    assert.equal(await pagesIn(file), 2);
    await app.person([{ action: "click", selector: '.scanner-pages li:first-child [data-command="scanner.page.remove"]' }]);
    await app.until(async () => (await state()).document.pages.length === 1, "The page is still there");
    assert.equal(await pagesIn(file), 1);
    await app.person([press("scanner.document.new")]);
    await app.until(async () => !(await state()).document, "The document is still at hand");
    assert.ok(await stat(file), "the finished file stays");
  });
  await app.test("Cancel a scan", { job: "cancel-scan", way: "person" }, async () => {
    const { offered } = await state(), known = await files();
    await field("source", offered.sources.find((item) => item.feeder).name);
    await field("mode", "Color");
    if (offered.pageSizes) await field("pageSize", "a4");
    await field("resolution", Math.max(...offered.resolutions));
    await app.person([press("scanner.document.scan"), press("scanner.scan.cancel")]);
    const now = await ended();
    assert.equal(now.scan.status, "cancelled");
    assert.deepEqual(await files(), known, "nothing of it is left");
    await field("resolution", 75);
    await field("mode", "Gray");
    await field("source", offered.sources.find((item) => !item.feeder).name);
  });
  await app.test("Pages that couldn't be saved are saved again, or given up", { job: ["save-pages-again", "drop-unsaved-pages"], way: "person" }, async () => {
    await field("kind", "png");
    await locked(() => scan((one) => one.unsavedPages === 1));
    const known = await files();
    await app.person([press("scanner.pages.save")]);
    await app.until(async () => !(await state()).unsavedPages, "The page is still waiting");
    assert.equal((await files()).size, known.size + 1);
    await locked(() => scan((one) => one.unsavedPages === 1));
    await app.person([press("scanner.pages.drop")]);
    await app.until(async () => !(await state()).unsavedPages, "The page is still waiting");
    assert.equal((await files()).size, known.size + 1);
  });

  await app.test("A folder that can't be written is said, and the page isn't lost", { job: ["scan-document", "save-pages-again"], way: "failure" }, async () => {
    await locked(async () => {
      const now = await scan((one) => one.unsavedPages === 1);
      assert.equal(now.scan.code, "SCAN_NOT_SAVED");
      await app.person([{ action: "wait", selector: ".scanner-trouble", state: "visible" }, press("scanner.pages.save"), { action: "sleep", ms: 2500 }]);
      assert.equal((await state()).unsavedPages, 1, "it still waits");
    });
    await app.person([press("scanner.pages.save")]);
    await app.until(async () => !(await state()).unsavedPages, "The page is still waiting");
  });
  await app.test("What isn't possible is refused, and nothing changes", { job: ["discover-scanners", "select-device", "configure-settings", "cancel-scan", "remove-page", "drop-unsaved-pages", "start-new-document", "open-document", "show-in-files"], way: "failure" }, async () => {
    if ((await state()).document) await app.assistant("scanner.document.new");
    const now = await state(), known = await files();
    await refused("scanner.refresh", { more: 1 });
    await refused("scanner.device.select", { device: "no-such-scanner" });
    await refused("scanner.settings.set", { resolution: 20 });
    await refused("scanner.settings.set", { mode: "Sepia" });
    await refused("scanner.page.remove", { pageId: "none" });
    for (const command of ["scanner.scan.cancel", "scanner.pages.drop", "scanner.document.open", "scanner.document.show-in-files"]) await refused(command, {});
    await refused("scanner.document.new", { more: 1 });
    assert.deepEqual([await state(), await files()], [now, known]);
  });

  await app.test("Closed and opened again, everything works", { job: ["discover-scanners", "select-device", "configure-settings", "scan-document", "remove-page", "open-document", "show-in-files", "start-new-document"], way: "reopen" }, async () => {
    await field("kind", "pdf");
    await app.close();
    await app.openFromLauncher();
    await chosen();
    await field("kind", "pdf");
    await field("resolution", 75);
    await scan((one) => one.document?.kind === "pdf");
    await scan((one) => one.document?.pages.length === 2);
    await app.person([{ action: "click", selector: '.scanner-pages li:first-child [data-command="scanner.page.remove"]' }]);
    await app.until(async () => (await state()).document.pages.length === 1, "The page is still there");
    await opens("scanner.document.open");
    await opens("scanner.document.show-in-files");
    await app.person([press("scanner.document.new")]);
    await app.until(async () => !(await state()).document, "The document is still at hand");
  });
  await app.test("A page that waits to be saved is there after closing and opening, and can be saved, dropped and cancelled for", { job: ["save-pages-again", "drop-unsaved-pages", "cancel-scan"], way: "reopen" }, async () => {
    await field("kind", "png");
    await locked(() => scan((one) => one.unsavedPages === 1));
    await app.close();
    await app.openFromLauncher();
    await app.until(async () => (await state()).unsavedPages === 1, "The page is lost");
    await app.person([press("scanner.pages.save")]);
    await app.until(async () => !(await state()).unsavedPages, "The page is still waiting");
    await chosen();
    await field("kind", "png");
    await locked(() => scan((one) => one.unsavedPages === 1));
    await app.person([press("scanner.pages.drop")]);
    await app.until(async () => !(await state()).unsavedPages, "The page is still waiting");
    const { offered } = await state();
    await field("source", offered.sources.find((item) => item.feeder).name);
    await field("resolution", Math.max(...offered.resolutions));
    await app.person([press("scanner.document.scan"), press("scanner.scan.cancel")]);
    assert.equal((await ended()).scan.status, "cancelled");
  });
} finally { await app.finish(); }
