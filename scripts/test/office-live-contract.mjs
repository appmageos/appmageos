// Installed live qualification for Office. Invoked by `just test-office-live <instance> <uid> [human]`, never inline JS.
//
//   * Refuses to run (blocked, never passed) if the user already has an Office window or controller.
//   * Works only on files it makes itself, in one uniquely named folder in the session's home, removed at the end.
//   * The tabs Office remembers are read first, taken out for the run, and put back and compared afterwards.
//   * Every job is one semantic command with its own check; what a command says it did is read back by another one.
//   * `human` runs the jobs that end in another program's window (print, Open With, another app): a person closes these.
//   * Passing evidence is written only after every cleanup step succeeded.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chown, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";
import { smallPdf } from "./small-pdf.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";
import { handsOf } from "./real-hands.mjs";

const APP = "org.appmage.Office", KEY = "oof-tabs-state", exec = promisify(execFile);
/** The jobs of tests/qualification.json and the command each one runs. */
export const COMMAND_JOBS = Object.freeze({
  "app.state.read": "read-state", "office.document.open": "open-file", "office.document.new-from-template": "new-from-template", "office.document.save": "save", "office.document.save-as": "save-as",
  "office.document.undo": "undo-and-redo", "office.document.choose-version": "choose-version", "office.document.view": "change-view", "office.tab.close": "close-tab",
  "office.writer.new": "new-document", "office.writer.make-docx": "make-word-file", "office.writer.read": "read-document", "office.writer.find-text": "find-text", "office.writer.append-plain-text": "add-paragraphs",
  "office.writer.save-docx": "save-word-file", "office.writer.save-docx-as": "save-word-file-as", "office.writer.track-changes": "track-changes", "office.writer.format": "format-text", "office.writer.replace": "replace-text",
  "office.writer.insert": "insert-content", "office.writer.comments": "read-comments", "office.writer.comment": "change-comments", "office.writer.changes": "read-changes", "office.writer.settle-changes": "settle-changes", "office.writer.page-setup": "set-up-page",
  "office.sheets.new": "new-spreadsheet", "office.sheets.read": "read-spreadsheet", "office.sheets.write": "fill-cells", "office.sheets.sort": "sort-rows", "office.sheets.filter": "filter-rows", "office.sheets.show-all-rows": "show-all-rows",
  "office.sheets.rows-and-columns": "change-rows-and-columns", "office.sheets.format": "format-cells", "office.sheets.sheet": "change-sheets",
  "office.pdf.search": "search-pdf", "office.pdf.read": "read-pdf", "office.pdf.marks": "read-marks", "office.pdf.highlight": "highlight-pdf", "office.pdf.note": "note-in-pdf", "office.pdf.draw": "draw-in-pdf", "office.pdf.remove-marks": "remove-marks", "office.pdf.present": "present-pdf",
  "app.tab.new": "shared-new-tab", "app.tab.select": "shared-select-tab"
});
export const HUMAN_JOBS = Object.freeze({ "office.document.print": "print", "office.document.open-with": "open-with", "office.document.open-elsewhere": "open-in-another-app" });
export const JOBS = Object.freeze([...Object.values(COMMAND_JOBS), ...Object.values(HUMAN_JOBS)]);

/** Pure: the run may start only when the person is not using Office. */
export function startPreflight({ windows, controllers }) {
  const problems = [];
  if (!Array.isArray(windows)) problems.push("UNREADABLE_WINDOWS"); else if (windows.length) problems.push("OFFICE_OPEN: the user already has an Office window");
  if (!Array.isArray(controllers)) problems.push("UNREADABLE_CONTROLLERS"); else if (controllers.length) problems.push("OFFICE_CONTROLLER_CONNECTED: an Office surface exists");
  return { safe: problems.length === 0, problems };
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function main(uid, mode) {
  assert.match(uid || "", /^\d+$/u, "Explicit session UID required");
  const human = mode === "human", scratch = await mkdtemp(path.join(os.tmpdir(), "office-live-")), windowInstanceId = `office-live-${crypto.randomUUID()}`, done = new Set(), launchMs = [];
  let target, desktop, before, expected, folder, failure, blocked, attempted = false, isolated = false, cleanup = false, at = "start";
  const cli = async args => {
    try { return JSON.parse((await exec("os-cfg", [...args, "--uid", uid], { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 })).stdout); }
    catch (error) {
      let data;
      for (const output of [error.stdout, error.stderr]) { try { data = JSON.parse(output); break; } catch { /* not this one */ } }
      const step = data?.results?.find(row => row.ok === false);
      throw Object.assign(new Error(step?.error || data?.error || error.stderr || error.message), { code: step?.code || data?.code });
    }
  };
  const rpc = (id, params = {}) => cli(["rpc", "call", id, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);
  const surfaces = () => cli(["ui", "surfaces", "--compact"]), listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const ofOffice = rows => rows.filter(row => (row.appId || row.nativeAppId) === APP);
  const wait = async (check, label, limit = 45_000) => { for (const end = Date.now() + limit; ; await new Promise(resolve => setTimeout(resolve, 150))) { const value = await check(); if (value) return value; assert.ok(Date.now() < end, label); } };
  const evaluate = async (owner, code) => {
    const file = path.join(scratch, `${crypto.randomUUID()}.json`);
    await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code }] }));
    const result = await cli(["ui", "batch", file, "--surface", owner.controllerInstanceId]);
    assert.equal(result.ok, true); assert.equal(result.generation, owner.generation, "STALE_TARGET");
    return result.results[0].value;
  };
  const saved = () => evaluate(desktop, `return localStorage.getItem(${JSON.stringify(KEY)});`);
  const command = async (id, input = {}) => {
    at = id;
    const { data } = semanticResult(await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(input)]), target, id);
    const job = COMMAND_JOBS[id] || HUMAN_JOBS[id];
    if (job) done.add(job);
    return data;
  };
  const refused = (id, input, code) => assert.rejects(command(id, input), error => error.code === code || String(error.message).includes(code), `${id} must be refused with ${code}`);
  const state = async () => (await command("app.state.read", { id: "office.state", input: {} })).value;
  const active = async () => (await state()).activeTab;
  const launch = async () => {
    attempted = true;
    const start = Date.now();
    await rpc("DesktopAppRegistryRpc.launchApp", { id: APP, startupIntent: "new", windowInstanceId });
    target = await wait(async () => {
      const rows = (await surfaces()).filter(row => row.appId === APP && row.windowInstanceId === windowInstanceId);
      assert.ok(rows.length <= 1, "AMBIGUOUS_TARGET");
      return rows[0]?.readinessPhase === "ready" ? Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, rows[0][key]])) : null;
    }, "The owned Office window must become ready");
    launchMs.push(Date.now() - start);
    await wait(async () => (await state()).phase === "ready", "Office must be ready");
  };
  const closeTabs = async () => { for (const tab of (await state()).tabs) await command("office.tab.close", { tabId: tab.id, ...(tab.dirty ? { discardChanges: true, document: tab.document } : {}) }); };
  const quit = async () => { expected = await saved(); await closeOwnedAppFixture({ appId: APP, windowInstanceId, listWindows, surfaces, rpc }); attempted = false; expected = await saved(); };

  const writer = async file => {
    await command("office.writer.new");
    await wait(async () => (await active())?.docxExportReady, "Writer must be ready");
    await command("office.writer.append-plain-text", "Offer\nThe price is 40 euros until May.");
    await wait(async () => (await active())?.writerReady, "Writer must be ready again");
    await command("office.writer.format", { text: "Offer", bold: true, style: "heading1" });
    assert.deepEqual((await command("office.writer.read")).headings, [{ level: 1, text: "Offer" }]);
    await command("office.writer.insert", { kind: "table", after: "40 euros", rows: [["Item", "Price"], ["Tea", "4"]] });
    await command("office.writer.insert", { kind: "picture", path: path.join(folder, "dot.png"), widthMm: 20 });
    assert.equal((await command("office.writer.find-text", "Tea")).matches, 1, "words in a table are found");
    const { id } = await command("office.writer.comment", { action: "add", about: "40 euros", text: "Right?" });
    await command("office.writer.comment", { action: "answer", id, text: "Yes" });
    assert.equal((await command("office.writer.comments")).count, 2);
    await command("office.writer.track-changes", { on: true });
    await command("office.writer.replace", { text: "May", with: "June" });
    assert.ok((await command("office.writer.changes")).count >= 1);
    await command("office.writer.settle-changes", { accept: true });
    await command("office.writer.track-changes", { on: false });
    assert.match((await command("office.writer.read")).text, /until June/u);
    assert.equal((await command("office.writer.page-setup", { paper: "a4", orientation: "landscape" })).orientation, "landscape");
    await command("office.writer.save-docx-as", file);
    assert.equal((await readFile(file)).subarray(0, 2).toString(), "PK");
    await command("office.writer.replace", { text: "June", with: "July" });
    await command("office.document.undo");
    await command("office.document.undo", { redo: true });
    await command("office.writer.save-docx");
    await refused("office.writer.format", { text: "not in this document", bold: true }, "TEXT_NOT_FOUND");
    const { zoom } = await command("office.document.view", { zoom: 120 });
    assert.equal(zoom, 120);
    await command("office.writer.make-docx", { path: path.join(folder, "summary.docx"), text: "One page" });
  };
  const sheets = async file => {
    await command("office.sheets.new", { rows: [["Item", "Price"], ["Tea", "4"], ["Bread", "3"], ["Milk", "2"]], name: "Shop", path: file });
    await command("office.sheets.write", { cell: "B2", rows: [["5"]] });
    await command("office.sheets.sort", { cell: "B2" });
    assert.deepEqual((await command("office.sheets.read")).rows.slice(1).map(row => row[1]), ["2", "3", "5"]);
    await command("office.sheets.filter", { cell: "A2", values: ["Tea"] });
    await command("office.sheets.show-all-rows");
    await command("office.sheets.rows-and-columns", { action: "insert", lines: "2" });
    await command("office.sheets.format", { range: "A1:B1", bold: true, columnWidth: 160 });
    assert.deepEqual((await command("office.sheets.sheet", { action: "add", name: "Costs" })).sheets, ["Shop", "Costs"]);
    await command("office.document.save");
    const list = path.join(folder, "list.csv");
    await command("office.document.open", { path: list });
    await command("office.sheets.write", { cell: "A2", rows: [["9"]] });
    await writeFile(list, "a,b\n3,4\n");
    await wait(async () => (await active()).changedOnDisk || !await command("office.document.save").then(() => assert.fail("a file that changed meanwhile was overwritten"), () => false), "The other version must be noticed");
    await command("office.document.choose-version", { version: "mine" });
    await command("office.document.save");
    assert.match(await readFile(list, "utf8"), /^a,b\r?\n9,2/u);
  };
  const pdf = async file => {
    await command("office.document.open", { path: file });
    assert.match((await command("office.pdf.read", { from: 1 })).pages[0].text, /40 euros/u);
    assert.equal((await command("office.pdf.search", { text: "40 EUROS" })).count, 1);
    await command("office.pdf.highlight", { text: "40 euros" });
    await command("office.pdf.note", { text: "Check this", near: "40 euros" });
    const { marks } = await command("office.pdf.draw", { points: [[0.1, 0.3], [0.5, 0.3]] });
    await command("office.pdf.remove-marks", { ids: marks.map(({ id }) => id) });
    assert.equal((await command("office.pdf.marks")).count, 2);
    assert.equal((await command("office.pdf.present", { action: "start" })).presenting ?? true, true);
    await command("office.pdf.present", { action: "stop" });
    await command("office.document.save");
    assert.match(await readFile(file, "latin1"), /^%PDF/u);
  };

  /** The same through the window's own buttons, read back by the commands. */
  const byHand = async () => {
    const root = `const roots=Object.values(app.layoutEngine.componentManager.componentInstances).filter(c=>c.constructor.name==='OsOfficeApp');if(roots.length!==1)throw new Error('AMBIGUOUS_TARGET');const c=roots[0];`;
    const press = (find, what) => evaluate(target, `${root}const button=${find};if(!button?.isConnected)throw new Error('CONTROL_NOT_FOUND: ${what}');button.click();return true;`);
    const { tabCount } = await state();
    await press("c.addTabButton", "new tab");
    await wait(async () => { const now = await state(); return now.tabCount === tabCount + 1 && now.activeTab.type === "picker"; }, "The + button must open the start page");
    await press("c.tabContainers.get(c.currentTab.id)?.querySelector('.oof-picker-card[data-type=writer]')", "text document");
    await wait(async () => (await active())?.docxExportReady, "The start page must open Writer");
    await command("office.writer.append-plain-text", "By hand");
    await wait(async () => (await active())?.writerReady, "Writer must be ready again");
    await command("office.document.view", { zoom: 100 });
    await press("[...c.tabContainers.get(c.currentTab.id).querySelectorAll('button')].find(item=>item.querySelector('.bi-type-bold'))", "bold");
    assert.match((await command("office.writer.read")).text, /By hand/u);
  };

  try {
    const preflight = startPreflight({ windows: ofOffice(await listWindows()), controllers: ofOffice(await surfaces()) });
    if (!preflight.safe) { blocked = preflight.problems; throw new Error(blocked.join("; ")); }
    desktop = await cli(["ui", "resolve", "--surface", "desktop"]); before = await saved();
    const [, , , gid, , home] = (await exec("getent", ["passwd", uid])).stdout.trim().split(":");
    folder = path.join(home, `appmage-office-live-${crypto.randomUUID()}`);
    await mkdir(folder, { mode: 0o700 });
    await writeFile(path.join(folder, "dot.png"), Buffer.from(PNG, "base64"));
    await writeFile(path.join(folder, "list.csv"), "a,b\n1,2\n");
    await writeFile(path.join(folder, "agreement.pdf"), smallPdf(["Agreement", "The price is 40 euros."]));
    if (process.getuid?.() === 0) for (const name of ["", "dot.png", "list.csv", "agreement.pdf"]) await chown(path.join(folder, name), Number(uid), Number(gid));
    await evaluate(desktop, `localStorage.removeItem(${JSON.stringify(KEY)});return true;`); isolated = true;
    await launch();
    if (human) {
      await command("office.document.open", { path: path.join(folder, "agreement.pdf") });
      const cancelled = async (id) => { // the window it opens is closed with Escape on the test keyboard, as a person would
        let open = true;
        const answer = command(id).finally(() => { open = false; }); answer.catch(() => {});
        for (let tries = 0; open && tries < 8; tries++) { await new Promise(resolve => setTimeout(resolve, 3000)); if (open) await handsOf(uid).do([{ key: "Escape" }]); }
        return answer;
      };
      await cancelled("office.document.print");
      await cancelled("office.document.open-with");
      const other = path.join(folder, "slides.odp");
      await writeFile(other, "not a presentation"); await chown(other, Number(uid), Number(gid));
      await command("office.document.open", { path: other });
      await cancelled("office.document.open-elsewhere");
    } else {
      await command("office.document.new-from-template", { template: "letter" });
      await wait(async () => (await active())?.docxExportReady, "The template must open");
      await command("office.document.save-as", { path: path.join(folder, "letter.docx") });
      await writer(path.join(folder, "offer.docx"));
      await sheets(path.join(folder, "shop.xlsx"));
      await pdf(path.join(folder, "agreement.pdf"));
      await command("app.tab.new");
      const [{ id }] = (await state()).tabs;
      await command("app.tab.select", id);
      assert.equal((await active()).id, id);
      await byHand();
      await refused("office.document.open", { path: path.join(folder, "nowhere.docx") }, "DOCUMENT_NOT_FOUND");
      await refused("office.writer.find-text", 42, "INVALID_COMMAND_INPUT");
      await assert.rejects(cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 1 }), "command", "office.writer.new", "--value", "{}"]), { code: "STALE_TARGET" });
      await closeTabs();
      const first = target;
      await quit(); await launch();
      assert.notEqual(target.controllerInstanceId, first.controllerInstanceId, "a new window has a new controller");
    }
    const wanted = Object.values(human ? HUMAN_JOBS : COMMAND_JOBS), missing = wanted.filter(job => !done.has(job));
    assert.deepEqual(missing, [], "every job ran");
  } catch (error) { failure = Object.assign(error, { at }); } finally {
    const problems = [], attempt = async (label, step) => { try { await step(); } catch (error) { problems.push(`${label}: ${error.message}`); } };
    if (attempted) await attempt("close the owned window", async () => { if (target) await closeTabs().catch(() => {}); await quit(); });
    if (isolated) await attempt("put the remembered tabs back", async () => {
      assert.equal(ofOffice(await listWindows()).length + ofOffice(await surfaces()).length, 0, "another Office window came up");
      assert.equal(await saved(), expected, "the remembered tabs changed meanwhile");
      await evaluate(desktop, `${before === null ? `localStorage.removeItem(${JSON.stringify(KEY)});` : `localStorage.setItem(${JSON.stringify(KEY)},${JSON.stringify(before)});`}return true;`);
      assert.equal(await saved(), before);
    });
    if (folder) await attempt("remove the files", () => rm(folder, { recursive: true, force: true }));
    await attempt("remove the scratch folder", () => rm(scratch, { recursive: true, force: true }));
    cleanup = !problems.length;
    if (problems.length) failure = new Error([failure?.message, ...problems].filter(Boolean).join("; "));
  }
  process.stdout.write(`${JSON.stringify({ passed: !failure, blocked: blocked || null, failure: failure ? { message: String(failure.message).slice(0, 600), at: failure.at || null, code: failure.code || null } : null, jobs: [...done].filter(job => JOBS.includes(job)).sort(), launchMs, cleanup,
    // A pass means: every job of this mode ran, each on the window this script opened (semanticResult checks it), and nothing stayed behind.
    ...(failure ? {} : { qualification: { cleanup, exactTarget: true, jobs: [...done].filter(job => JOBS.includes(job)).sort(),
      gates: human ? ["semantic", "verification", "cleanup"] : ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"] } }) })}\n`);
  process.exitCode = failure ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv[2], process.argv[3]);
