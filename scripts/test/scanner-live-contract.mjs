// Live contract of Scanner: `just test-scanner-live <instance> <uid>`, run as root on the machine.
// It switches on SANE's own test scanner for the time of the run, so nothing on the glass of a real scanner is ever read.
// Results are the files in the person's Pictures/Scans folder; the script removes exactly the files it made.
import assert from "node:assert/strict";
import path from "node:path";
import { chmod, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { exec, openOwnedWindow, qualified, until } from "./live-contract-window.mjs";

export const JOBS = Object.freeze(["discover-scanners", "select-device", "configure-settings", "scan-document", "cancel-scan", "remove-page", "save-pages-again", "drop-unsaved-pages", "start-new-document", "open-document", "show-in-files"]);

const SWITCH = "/etc/sane.d/dll.d/appmage-live-test", FEEDER = "Automatic Document Feeder";
const uid = process.argv[2], app = await openOwnedWindow({ appId: "org.appmage.Scanner", uid });
const made = new Set(), opened = [];
let switched = false, folder = null, mode = null, folderIsNew = false, began = false;
const windows = async () => (await app.rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId !== "org.appmage.Scanner");
const state = () => app.read("scanner.state");
const files = async () => new Set(await readdir(folder).catch(() => []));

/** One scan to its end, however long; every new file is noted for the clean-up. */
async function scan(input) {
  const before = await files();
  let refused = null;
  await app.command("scanner.document.scan", input).catch(error => { refused = error; });
  const ended = await until(async () => { const now = await state(); return !now.isScanning && now; }, "the scan to end", { timeout: 180_000, every: 1000 });
  for (const name of await files()) if (!before.has(name)) made.add(path.join(folder, name));
  return { ...ended, refused };
}
const pagesIn = async file => Number(/\/Type \/Pages \/Count (\d+)/u.exec((await readFile(file)).toString("latin1"))?.[1]);

/** The window that a command opened, found by comparing the lists. It is closed again at the end. */
async function opens(commandId) {
  const before = new Set((await windows()).map(item => item.id));
  await app.command(commandId);
  opened.push(await until(async () => (await windows()).find(item => !before.has(item.id)), `${commandId} to open a window`));
}

await qualified({
  app: "scanner",
  async work(done) {
    const [person, , , , , home] = (await exec("getent", ["passwd", uid])).stdout.trim().split(":");
    await writeFile(SWITCH, "test\n", { flag: "wx" });
    switched = true;
    await app.open();
    const first = await state();
    assert.ok(!first.document && !first.unsavedPages && !first.isScanning, "PREFLIGHT_DIRTY: the person has a scan at hand");
    began = true;

    await app.command("scanner.refresh");
    await app.press("scanner.refresh");
    await until(async () => !(await state()).searching, "the search to end", { timeout: 40_000 });
    const device = (await app.read("scanner.devices")).find(item => item.device.startsWith("test:"))?.device;
    assert.ok(device, "SANE's test scanner is found");
    done("discover-scanners");
    assert.equal((await app.command("scanner.device.select", { device })).selectedDevice, device);
    const { offered } = await until(async () => { const now = await state(); return now.offeredKnown && now; }, "the scanner to say what it can do", { timeout: 40_000 });
    assert.ok(offered.sources.some(item => item.name === FEEDER && item.feeder));
    done("select-device");
    const flat = offered.sources.find(item => !item.feeder).name, small = { mode: "Gray", resolution: 75, source: flat, pageSize: "a5" };
    assert.deepEqual({ ...await app.command("scanner.settings.set", { ...small, kind: "png" }) }, { ...small, kind: "png" });
    await app.refused("scanner.settings.set", { resolution: 20 }, "INVALID_COMMAND_INPUT");
    await app.refused("scanner.settings.set", { mode: "Sepia" }, "INVALID_COMMAND_INPUT");
    done("configure-settings");

    // The Pictures folder may have another name in the person's language.
    const pictures = await exec("runuser", ["-u", person, "--", "env", `HOME=${home}`, "xdg-user-dir", "PICTURES"]).catch(() => null);
    folder = path.join(pictures?.stdout.trim() || path.join(home, "Pictures"), "Scans");
    folderIsNew = !(await stat(folder).catch(() => null));

    await app.press("scanner.document.scan");
    let now = await until(async () => { const one = await state(); return one.scan?.status === "done" && one; }, "the picture to be scanned", { timeout: 60_000 });
    made.add(now.document.path);
    assert.equal(path.dirname(now.document.path), folder);
    assert.equal((await readFile(now.document.path)).subarray(1, 4).toString(), "PNG");
    assert.equal((await stat(now.document.path)).uid, Number(uid), "the file is the person's");
    await opens("scanner.document.open");
    done("open-document");
    await opens("scanner.document.show-in-files");
    done("show-in-files");

    now = await scan({ ...small, kind: "pdf" });
    const file = now.document.path;
    now = await scan({ ...small, kind: "pdf", addPage: true });
    assert.equal(now.document.path, file, "the page is added to the same file");
    assert.equal(await pagesIn(file), 2);
    done("scan-document");
    await app.command("scanner.page.remove", { pageId: now.document.pages[0].id });
    assert.equal(await pagesIn(file), 1);
    done("remove-page");

    // The largest pages from the feeder take long enough to be cancelled; at 600 dpi the test scanner was sometimes faster than this script.
    const before = await files(), long = app.command("scanner.document.scan", { mode: "Color", resolution: Math.max(...offered.resolutions), source: FEEDER, pageSize: "a4", kind: "pdf", addPage: true }).catch(error => error);
    await until(async () => (await state()).scan?.status === "scanning", "the long scan to begin", { every: 100 });
    await app.refused("scanner.settings.set", { mode: "Gray" }, "SCAN_IN_PROGRESS");
    const cancelled = await app.command("scanner.scan.cancel").catch(async error => { throw new Error(`${error.message}; the scan ended with ${JSON.stringify((await state()).scan)}, ${(await long)?.message}`); });
    assert.equal(cancelled.cancelled, true);
    await long;
    assert.deepEqual([await files(), await pagesIn(file)], [before, 1], "nothing of the cancelled scan is left");
    done("cancel-scan");

    // A folder that can't be written: the page waits, and is saved again or given up.
    mode = (await stat(folder)).mode & 0o7777;
    const locked = async work => { await chmod(folder, 0o500); try { return await work(); } finally { await chmod(folder, mode); } };
    now = await locked(() => scan({ ...small, kind: "png" }));
    assert.deepEqual([now.scan.status, now.scan.code, now.unsavedPages], ["failed", "SCAN_NOT_SAVED", 1]);
    const known = await files();
    await app.command("scanner.pages.save");
    for (const name of await files()) if (!known.has(name)) made.add(path.join(folder, name));
    now = await state();
    assert.equal(now.unsavedPages, 0);
    assert.ok(!known.has(path.basename(now.document.path)) && await stat(now.document.path));
    done("save-pages-again");
    now = await locked(() => scan({ ...small, kind: "png" }));
    assert.equal(now.unsavedPages, 1);
    await app.command("scanner.pages.drop");
    assert.equal((await state()).unsavedPages, 0);
    done("drop-unsaved-pages");
    await app.command("scanner.document.new");
    assert.equal((await state()).document, null);
    assert.ok(await stat(file), "the finished file stays");
    done("start-new-document");
    await app.staleRefused("scanner.refresh");
  },
  cleanup: [
    ["finish the document at hand", async () => { if (began) { if ((await state()).unsavedPages) await app.command("scanner.pages.drop"); if ((await state()).document) await app.command("scanner.document.new"); } }],
    ["close the windows that were opened", async () => { for (const { id } of opened) await app.rpc("DesktopWindowRpc.performAction", { id, action: "close" }); }],
    ["close the window", () => app.close()],
    ["switch the test scanner off", async () => { if (switched) await rm(SWITCH); }],
    ["give the folder its rights back", async () => { if (mode !== null) await chmod(folder, mode); }],
    ["remove the scans of this run", async () => { for (const file of made) await rm(file, { force: true }); if (folder && folderIsNew) await rmdir(folder).catch(() => {}); }]
  ]
});
