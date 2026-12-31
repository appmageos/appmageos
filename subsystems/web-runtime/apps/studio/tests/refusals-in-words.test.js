// What the engine says when something fails is for the log; the window says it in words for a person, translated.
import test from "node:test";
import assert from "node:assert/strict";
import { NewVideoDialog } from "../src/client/components/NewVideoDialog.js";
import { ProjectTab } from "../src/client/tabs/ProjectTab.js";

const log = { warn() {}, debug() {}, info() {} };
const said = (error) => {
  const line = { hidden: true, textContent: "" };
  const box = new NewVideoDialog({ log, t: (text) => `~${text}` });
  box.dialog = { querySelector: () => line };
  box.showError(error);
  assert.equal(line.hidden, false);
  return line.textContent;
};

test("a new video that can't be made is explained without the engine's text", () => {
  const raw = (code) => Object.assign(new Error("EEXIST: mkdir '/home/x/Videos/Studio/a.amstudio'"), { code });
  assert.equal(said(raw("STUDIO_EXISTS")), "~The video could not be created");
  assert.equal(said(raw("RPC_TIMEOUT")), "~The video could not be created");
  assert.equal(said(raw("STUDIO_DISK_FULL")), "~There is not enough free space for this video.");
  assert.equal(said(Object.assign(new Error("~Give the video a title"), { code: "INVALID_INPUT" })), "~Give the video a title");
});

test("a preview that fails is explained without the engine's text; the state keeps it", async () => {
  const shown = [];
  const section = { hidden: false, querySelector: () => ({}), replaceChildren: (...items) => shown.push(items.map((item) => item.textContent).join("")) };
  const tab = Object.create(ProjectTab.prototype);
  Object.assign(tab, { model: { id: "tab-1", project: "a" }, preview: null, previewInfo: null, suspended: null, previewBusy: false, placing: new Map(),
    el: () => ({}), closePreviewEngine() {}, changed() {}, root: { querySelector: (what) => (what === "[data-preview-section]" ? section : null), querySelectorAll: () => [] },
    app: { log, t: (text) => `~${text}`, releaseCommandBindings() {}, rpc: async () => ({ ok: false, error: { code: "STUDIO_COMPILE_FAILED", message: "plan.json: ENOENT /home/x" } }) } });
  await assert.rejects(tab.openPreview(), /ENOENT/u);
  assert.equal(tab.previewError, "plan.json: ENOENT /home/x");
  assert.equal(shown.at(-1), "~The preview couldn't be shown. Try again; if it happens again, the reason is in the system log.");
});

const tabWith = (extra) => Object.assign(Object.create(ProjectTab.prototype), { model: { id: "tab-1", project: "a" }, jobs: [], ...extra });

test("a button whose command fails says so, in words", () => {
  const notices = [], bound = [];
  const tab = tabWith({ notice: (text) => notices.push(text), app: { log, t: (text) => `~${text}`, bindCommand: (_element, options) => bound.push(options) } });
  tab.bind({}, { commandId: "studio.render.copy" });
  for (const code of ["STUDIO_NOT_FOUND", "COMMAND_BUSY", "COMMAND_TIMEOUT", undefined]) bound[0].onError(Object.assign(new Error("raw text"), { code }));
  bound[0].onError(Object.assign(new Error("~The video file is gone"), { code: "NOT_FOUND" }));
  assert.deepEqual(notices, ["~That did not work. Nothing was changed.", "~The last step is still running. Try again.",
    "~This may not have worked. Look at the video before you try again.", "~This may not have worked. Look at the video before you try again.", "~The video file is gone"]);
});

test("an edit and a render that got no answer are not explained with the connection's text", () => {
  const tab = tabWith({ document: null, app: { log, t: (text) => `~${text}` } });
  const late = Object.assign(new Error("RPC timed out after 30000 ms"), { code: "RPC_TIMEOUT" });
  assert.equal(tab.editRefusal(late), "~This may not have worked. Look at the video before you try again.");
  assert.equal(tab.renderRefusal(late), "~This may not have worked. Look at the video before you try again.");
});

test("one answer that didn't come doesn't end the asking about a running job", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let asked = 0;
  const tab = tabWith({ jobs: [{ id: "j", project: "a", status: "running" }], trackJob(job) { this.jobs = [job]; },
    app: { log, rpc: async () => { asked += 1; if (asked === 1) throw new Error("connection lost"); return { ok: true, data: { id: "j", project: "a", status: "done" } }; } } });
  tab.pollJobs();
  for (let round = 0; round < 3; round += 1) { context.mock.timers.tick(1000); await new Promise((resolve) => setImmediate(resolve)); }
  assert.equal(asked, 2);
  assert.equal(tab.jobs[0].status, "done");
});
