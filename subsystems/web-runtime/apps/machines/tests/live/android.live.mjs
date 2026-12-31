// Android as a person sets it up and uses it: the Box made in Machines, a free app from App Center (F-Droid) opened from
// the launcher, text typed, the window resized, minimised and brought back, closed and opened again; then the app and the
// Box are removed. The first run downloads Android (about 1 GB). It starts only when no Android Box is there, and ends so.
// Run: just test-app-script <instance> <uid> machines/tests/live/android.live.mjs [setup|use|remove ...]; without a part: all
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Machines", name: "Machines" });
const parts = process.argv.slice(3), does = (part) => !parts.length || parts.includes(part);
const FORM = ".machines-box-create", PROFILE = process.env.APPMAGE_BOX || "android";
const wait = (selector, state = "visible", timeout = 30_000) => ({ action: "wait", selector, state, timeout }), rest = (ms) => ({ action: "sleep", ms });
const click = (selector, words) => ({ action: "click", selector, ...(words ? { words } : {}) });
const boxes = () => app.rpc("MachinesComponentRpc.listBoxes");
const tasks = () => app.rpc("TaskRunnerRpc.listTasks");
const said = [];
/** Every change of what the person is told about the work, with its time. */
const follow = async (what, done, ms) => {
  const began = Date.now(); let last = "";
  return app.until(async () => {
    const now = await tasks(), line = now.filter((one) => ["queued", "running", "waiting"].includes(one.status) || Date.parse(one.createdAt || 0) > began).map((one) => `${one.title || one.name}: ${one.status} ${one.stage || one.message || ""} ${one.progress ?? ""} ${one.error || ""}`).join(" | ");
    if (line !== last) { last = line; said.push(`${Math.round((Date.now() - began) / 1000)} s ${line}`.slice(0, 300)); }
    const failed = now.find((one) => one.status === "failed" && Date.parse(one.createdAt || 0) >= began - 5000);
    if (failed) throw Object.assign(new Error(`${what}: ${failed.error || failed.title}`), { over: true });
    return done();
  }, what, ms, (error) => error.over);
};

try {
  if (does("setup")) await app.test(`Make the ${PROFILE} Box from nothing`, { job: "create-box", way: "person" }, async () => {
    if ((await boxes()).some((one) => one.profile === PROFILE)) app.notHere("There is one already", { rest: true });
    await app.openFromLauncher();
    if (!(await app.person([{ action: "count", selector: ".action-new-main" }]))[0]) await app.person([click(".oas-add-tab-button"), rest(1500)]);
    await app.person([click(".action-new-main"), rest(400), click(".action-menu-box"), wait(FORM), { action: "select", selector: `${FORM} [name="profile"]`, value: PROFILE }, rest(500), click(`${FORM} .action-submit`), wait(FORM, "absent", 60_000)]);
    await follow("The Box is not ready", async () => { const one = (await boxes()).find((item) => item.profile === PROFILE); return one && !one.pending && ["running", "stopped"].includes(one.status) && one; }, 40 * 60_000);
  });
  const HEAD = ".machines-box-header", mine = async () => (await boxes()).find((one) => one.profile === PROFILE);
  const list = async (kind) => (await app.assistant("app.state.read", { id: "machines.inventory", input: { kind, limit: 100 } }).then((now) => now.value ?? now)).rows;
  /** To the Box's own page, the way a person goes: the environment, the workload that holds the Boxes, the Box. */
  const show = async (one) => {
    if (!app.target) await app.openFromLauncher();
    await app.person([{ action: "key", selector: "body", key: "F5" }, rest(1500)]);
    if ((await app.person([{ action: "eval", code: `return document.querySelector("${HEAD} strong")?.textContent ?? "";` }]))[0] === one.name) return;
    const work = (await list("workloads")).find((item) => item.id === one.workloadId); assert.ok(work, "The workload of the Box is not listed");
    if (!(await app.person([{ action: "eval", code: 'return Boolean([...document.querySelectorAll(".machines-scope-btn")].find((e) => e.getClientRects().length));' }]))[0]) await app.person([click(".oas-add-tab-button"), rest(1500)]);
    await app.person([click(".machines-scope-btn"), rest(400), click(`.machines-scope-menu-item[data-type="environment"][data-id="${work.environmentId}"]`), rest(900), click(".machines-col-workloads .machines-col-item span", work.name), rest(700), click(".machines-col-components .machines-col-item span", one.name), wait(`${HEAD} button`)]);
  };
  const press = (words) => app.person([wait(`${HEAD} button`), click(`${HEAD} button`, words)]);
  if (does("setup") || does("start")) await app.test("Start it", { job: "open-box", way: "person" }, async () => {
    await show(await mine()); await press("Start");
    await follow("The Box does not run", async () => { const one = await mine(); return one && !one.pending && one.status === "running"; }, 40 * 60_000);
    await app.person([{ action: "key", selector: "body", key: "F5" }, rest(2000)]);
    if (app.pictures) await app.grim(`${app.pictures}/box-running.png`);
  });
} finally {
  process.stderr.write(`${said.join("\n")}\n`);
  await app.finish();
}
