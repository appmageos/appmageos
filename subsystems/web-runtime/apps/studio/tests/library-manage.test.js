// STU-6: a person renames, duplicates and deletes a video, and deletes a render; nothing is erased or half made.
import { test, expect, describe, beforeEach, afterEach, setDefaultTimeout } from "bun:test";
import { chmod, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { studioWindow } from "./fixtures/studio-window.js";
import { duplicateDocument } from "../src/server/services/StudioLibraryOps.js";

setDefaultTimeout(60_000); // real files, on a machine that may be busy

let w, library;
const there = p => stat(p).then(() => true, () => false);
const trash = () => readdir(path.join(w.home, ".local/share/Trash/files")).catch(() => []);
const revision = async () => (await w.service.projectState({ project: "trip" })).revision;
const ids = async () => (await w.service.libraryList()).map(v => v.id).sort();
beforeEach(async () => {
  w = await studioWindow({ renderer: {} });
  w.service.trashOptions = { renameNoReplace: (from, to) => rename(from, to).then(() => 0, error => -error.errno) }; // answers an errno, as the helper binary does
  w.app.alerts = [];
  w.app.alertDialog = async text => { w.app.alerts.push(text); };
  library = path.join(w.home, "Videos/Studio");
  await w.run("createProject", { title: "Trip" });
  await writeFile(path.join(library, "trip.amstudio/media/a.bin"), "media bytes");
  await writeFile(path.join(library, "trip.amstudio/renders/r1.mp4"), "video");
  await writeFile(path.join(library, "trip.amstudio/renders/r1.json"), JSON.stringify({ key: "r1", file: "renders/r1.mp4", duration: 2, format: { id: "wide" }, renderedAt: new Date().toISOString() }));
});
afterEach(() => w.close());

describe("a video in the library", () => {
  test("its menu names icons as the shared menu wants them, which adds the \"bi-\" itself", () => {
    const icons = w.app.projectMenu(w.app.library[0]).filter(item => item.label).map(item => item.icon);
    expect(icons).toEqual(["pencil", "copy", "folder2-open", "trash"]);
  });

  test("renamed: the title changes everywhere, the id stays, and undo gives the old one back", async () => {
    await w.run("renameProject", { project: "trip", title: "  Our trip " });
    expect(w.app.library[0]).toMatchObject({ id: "trip", title: "Our trip" });
    expect(w.tab().document.document.title).toBe("Our trip");
    await w.service.projectUndo({ project: "trip" });
    expect((await w.service.projectState({ project: "trip" })).document.title).toBe("Trip");
  });

  test("duplicated: its media comes along, its renders don't, and the two are separate", async () => {
    const { project, title } = await w.run("duplicateProject", { project: "trip" });
    await w.idle();
    expect([project, title]).toEqual(["trip-2", "Trip (2)"]);
    expect(await ids()).toEqual(["trip", "trip-2"]);
    const copy = path.join(library, "trip-2.amstudio");
    expect(await readFile(path.join(copy, "media/a.bin"), "utf8")).toBe("media bytes");
    expect(await readdir(path.join(copy, "renders"))).toEqual([]);
    await w.service.projectPatch({ project: "trip-2", ops: [{ op: "replace", path: "/document/title", value: "Other" }] });
    expect((await w.service.projectState({ project: "trip" })).document.title).toBe("Trip");
    for (let i = 0; i < 200 && (w.app.copies.size || w.app.library.length < 2); i++) await new Promise(r => setTimeout(r, 20)); // told by the event, or asked
    expect(w.app.copies.size).toBe(0);
    expect(w.app.library.map(v => v.id).sort()).toEqual(["trip", "trip-2"]);
  });

  test("a copy that is cancelled, has no room or a taken id leaves nothing and replaces nothing", async () => {
    const doc = await w.service.open("trip");
    const target = path.join(library, "copy.amstudio");
    const code = async options => { try { await duplicateDocument(doc, target, { id: "copy", title: "Copy", ...options }); } catch (e) { return e.code; } return null; };
    const stop = new AbortController();
    expect(await code({ signal: stop.signal, onProgress: () => stop.abort() })).toBe("CANCELLED");
    expect(await code({ free: async () => 1 })).toBe("STUDIO_DISK_FULL");
    expect(await readdir(library)).toEqual(["trip.amstudio"]);
    await mkdir(target);
    await writeFile(path.join(target, "mine"), "x");
    expect(await code({})).toBe("STUDIO_EXISTS");
    expect(await readdir(target)).toEqual(["mine"]);
  });

  test("deleted: it goes to the Trash whole, and its tab closes", async () => {
    await w.run("deleteProject", { project: "trip", revision: await revision() });
    expect(await ids()).toEqual([]);
    expect(await trash()).toEqual(["trip.amstudio"]);
    expect(await readFile(path.join(w.home, ".local/share/Trash/files/trip.amstudio/media/a.bin"), "utf8")).toBe("media bytes");
    expect(w.app.tabsModel.findProject("trip")).toBeFalsy();
    // another window that still has it open: told, and nothing is made again in its place
    let said = null;
    try { await w.service.projectPatch({ project: "trip", ops: [{ op: "replace", path: "/document/title", value: "x" }] }); } catch (e) { said = e.code; }
    expect(said).toBe("STUDIO_NOT_FOUND");
    expect(await there(path.join(library, "trip.amstudio"))).toBe(false);
  });

  test("the question before the Trash is about the video as it was then: changed meanwhile, nothing is deleted", async () => {
    let meanwhile = async () => {};
    w.app.destructiveDialog = async () => { await meanwhile(); return true; };
    const press = async () => { await w.app.loadLibrary(); await w.app.projectMenu(w.app.library[0]).find(entry => entry.icon === "trash").action(); };
    meanwhile = () => w.service.projectPatch({ project: "trip", ops: [{ op: "replace", path: "/document/title", value: "Trip to Rome" }] });
    await press();
    expect([await ids(), await trash()]).toEqual([["trip"], []]);
    expect(w.app.alerts.pop()).toContain("Nothing was done");
    const looked = await revision();
    await meanwhile();
    await w.service.projectPatch({ project: "trip", ops: [{ op: "replace", path: "/document/title", value: "Rome" }] });
    await expect(w.app.deleteProject({ project: "trip", revision: looked })).rejects.toMatchObject({ code: "STALE_TARGET" });
    meanwhile = async () => {};
    await press();
    expect(await trash()).toEqual(["trip.amstudio"]);
  });

  test("not deleted while a job of it runs, nor when it can't be moved: it is said, and the video stays open", async () => {
    let finish;
    const now = await revision();
    const busy = w.service.queuedJob({ type: "import", project: "trip" }, () => new Promise(r => { finish = r; }), { waitMs: 0 });
    await busy;
    await w.app.manage(() => w.app.deleteProject({ project: "trip", revision: now }));
    expect(w.app.alerts.pop()).toContain("still being worked on");
    while (!finish) await new Promise(r => setTimeout(r, 5));
    finish({});
    await new Promise(r => setTimeout(r, 20));
    if (process.getuid() !== 0) {
      await chmod(library, 0o555);
      await w.app.manage(() => w.app.deleteProject({ project: "trip", revision: now }));
      await chmod(library, 0o755);
      expect(w.app.alerts.pop()).toContain("Nothing was deleted");
      expect(await trash()).toEqual([]);
    }
    expect(await ids()).toEqual(["trip"]);
    expect(w.tab().project).toBe("trip");
  });

  test("a render deleted: only its file goes to the Trash", async () => {
    await w.tab().load();
    await w.run("deleteRender", { key: "r1" });
    expect(await trash()).toEqual(["r1.mp4"]);
    expect(w.tab().renders.filter(r => r.path)).toEqual([]);
    expect(await ids()).toEqual(["trip"]);
  });
});
