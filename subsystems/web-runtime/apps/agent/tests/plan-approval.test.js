// 2026-12-10 s12 frame: the main window's "Approve 9 actions for this task up front" card showed a raw
// "request_permissions" line and monospace items like `Delete capture (path: "/home/<user>/Pictures/…")`:
// a method name and the username on screen. It now shows the task and one plain line per action, with
// file names instead of paths; the raw list stays behind Details, with the home folder as ~.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.location = globalThis.location || { pathname: "/agent", search: "", hash: "" };
globalThis.window = globalThis.window || globalThis;

const { plainPlan, shortHomePaths } = await import("../src/client/components/planApproval.js");

const shot = (n) => `/home/alex/Pictures/Screenshots/Screenshot_2025-0${n}-01.png`;
const s12 = {
  toolName: "request_permissions",
  args: { reason: "Move all 9 screenshots from 2025 to the Trash", items: [1, 2, 3].map((n) => ({ tool: "os", args: { cmd: "capture delete", args: { path: shot(n) } }, why: "Move 2025 screenshot to Trash" })) },
  formattedInput: `Move all 9 screenshots from 2025 to the Trash\n\n${[1, 2, 3].map((n) => `• Delete capture (path: "${shot(n)}")\n   Move 2025 screenshot to Trash`).join("\n")}\n\nThese run without asking again for this task.`,
};

test("regression s12: an up-front plan is the task and one plain line per action, no username or method", () => {
  const plan = plainPlan(s12);
  assert.equal(plan.summary, "Move all 9 screenshots from 2025 to the Trash");
  assert.deepEqual(plan.items[0], { text: "Move 2025 screenshot to Trash", subject: "Screenshot_2025-01-01.png" });
  const shown = JSON.stringify(plan);
  assert.doesNotMatch(shown, /alex|\/home\/|request_permissions|path:/u);
});

test("root work in a plan is told by its own checked words", () => {
  const plan = plainPlan({ args: { items: [{ tool: "run_privileged", why: "Tidies up", args: { script: "rm -rf /srv/photos", reason: "Deletes the folder photos. This cannot be undone." } }] } });
  assert.equal(plan.items[0].text, "Deletes the folder photos. This cannot be undone.");
});

test("an action with no reason of its own is said in its own words, without the technical part", () => {
  const plan = plainPlan({ args: { reason: "Tidy", items: [{ tool: "os", args: { path: shot(4) } }] }, formattedInput: `Tidy\n\n• Delete capture (path: "${shot(4)}")` });
  assert.deepEqual(plan.items, [{ text: "Delete capture", subject: "Screenshot_2025-04-01.png" }]);
});

test("the raw detail behind Details shows the home folder as ~", () => {
  assert.equal(shortHomePaths(`Delete capture (path: "${shot(1)}")`), 'Delete capture (path: "~/Pictures/Screenshots/Screenshot_2025-01-01.png")');
  assert.equal(shortHomePaths("/var/home/ann/x and /root/y"), "~/x and ~/y");
});

test("regression s12: the main window's card puts the plain plan in view and the raw list behind Details", async () => {
  const source = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8"));
  const banner = source.slice(source.indexOf("_renderApprovalBanner() {"), source.indexOf("this._startApprovalCountdown();"));
  assert.match(banner, /plainPlan\(/u, "the plan card is built from plainPlan");
  assert.match(banner, /shortHomePaths\(formattedInput/u, "the raw detail has no username");
  assert.match(banner, /data-panel="details"\$\{approval\.descriptionUnchecked \|\| \(isPlan && !planBody\) \? "" : " hidden"\}/u, "with a plain plan, the raw list starts folded, unless its words could not be checked");
});
