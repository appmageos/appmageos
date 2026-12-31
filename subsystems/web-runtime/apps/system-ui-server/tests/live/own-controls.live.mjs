// The controls an app shows for its own commands (every one says which command it is for: data-command), each used the
// way a person does, with the mouse and keyboard. It counts only when the app ran that command because of the click and
// the command's own check of its result agreed, or what the app says of itself changed. Then the app is closed, opened
// and each is used once more. Not here: what sends, erases, needs a password or asks a person (those have scripts of their own).
// Run: just test-app-script <instance> <uid> system-ui-server/tests/live/own-controls.live.mjs org.appmage.Draw
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chown, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveApp } from "./live-app.mjs";

const APPS = "/usr/share/appmage/web-runtime/apps", CATALOGUE = "/usr/share/appmage/agent-contracts/catalogue.json";
const CAREFUL = new Set(["destructive", "outward", "privileged"]);
const [uid, appId] = process.argv.slice(2);
const about = JSON.parse(await readFile(CATALOGUE, "utf8")).sources.apps.apps.find((item) => item.id === appId);
assert.ok(about, `The catalogue has no app ${appId}`);
let plan, title;
for (const folder of await readdir(APPS)) {
  const found = JSON.parse(await readFile(path.join(APPS, folder, "tests/qualification.json"), "utf8").catch(() => "null"));
  if (found?.appId !== appId) continue;
  plan = found; title = JSON.parse(await readFile(path.join(APPS, folder, "app.json"), "utf8")).name;
}
const named = plan?.qualification?.checks?.find((item) => item.id === "own-controls")?.jobs;
const risk = (id) => (about.commands || []).find((item) => item.id === id)?.risk;
const jobs = new Map((plan?.operationInventory?.jobs || []).filter((job) => job.execution?.kind === "semantic-command" && (!named || named.includes(job.id))).map((job) => [job.execution.reference, job]));
const app = new LiveApp({ uid, appId, name: title });

const home = execFileSync("getent", ["passwd", uid], { encoding: "utf8" }).split(":")[5];
let folder;
const file = async (name, content) => {
  folder ||= await mkdtemp(path.join(home, "appmage-live-controls-"));
  await chown(folder, Number(uid), Number(uid));
  const at = path.join(folder, name); await writeFile(at, content); await chown(at, Number(uid), Number(uid)); return at;
};
app.cleanup(async () => { if (folder) await rm(folder, { recursive: true, force: true }); });
/** What an app needs in front of it before its controls mean anything: a document, something chosen in it. */
const PREPARE = {
  "org.appmage.Draw": async () => {
    for (const x of [40, 200]) await app.assistant("draw.element.add", { element: { type: "rect", x, y: 60, w: 100, h: 80 } });
  },
  "org.appmage.TextEditor": async () => app.assistant("text-editor.document.open", { path: await file("note.txt", "one two\nthree\n") }),
};

const page = async (code) => (await app.person([{ action: "eval", code }]))[0];
const WATCH = `const contract = Object.values(app.layoutEngine.componentManager.componentInstances).find((one) => one.applicationContract)?.applicationContract; if (!contract) return false; const kind = Object.getPrototypeOf(contract);
if (!window.__ran) { window.__ran = []; const run = kind.execute; kind.execute = function (id, input, more) { const line = { id, ok: null }; window.__ran.push(line);
  return run.call(this, id, input, more).then((done) => { line.ok = true; line.checked = done?.verification?.passed === true; return done; }, (error) => { line.ok = false; line.why = String(error?.message || error).slice(0, 200); throw error; }); }; } return true;`;
const CONTROLS = `return [...document.querySelectorAll("[data-command]")].filter((e) => e.getClientRects().length && !e.disabled && e.getAttribute("aria-disabled") !== "true" && !e.hasAttribute("data-human-only"))
  .map((e) => ({ command: e.dataset.command, tag: e.tagName, type: e.type || "" })).filter((item, at, all) => all.findIndex((other) => other.command === item.command) === at);`;
const states = (about.states || []).map((item) => item.id);
const look = async () => { const all = {}; for (const id of states) all[id] = await app.assistant("app.state.read", { id }).catch(() => null); return JSON.stringify(all); };

const use = async ({ command, tag, type }) => {
  // The first of these that is shown and can be used; several (rows of a list) are one kind of control.
  const selector = `[data-command="${command}"]:not([disabled]):not([aria-disabled="true"])`;
  if (tag === "SELECT") {
    const value = await page(`const box = document.querySelector(${JSON.stringify(selector)}); return [...box.options].find((item) => !item.disabled && item.value !== box.value)?.value ?? null;`);
    assert.ok(value !== null, "The list has nothing else to choose");
    return app.person([{ action: "select", selector, value }]);
  }
  if (type === "range") return app.person([{ action: "key", selector, key: "ArrowLeft" }]);
  if (tag === "TEXTAREA" || (tag === "INPUT" && !["checkbox", "radio", "button", "submit"].includes(type))) {
    return app.person([{ action: "type", selector, value: type === "number" ? "7" : type === "color" ? "" : "tea" }, { action: "key", selector, key: "Enter" }]);
  }
  return app.person([{ action: "click", selector }]);
};

/** What the controls changed is not kept: the question about unsaved work gets its "Don't Save". */
const DISCARD = ':is([data-action="discard"], [data-command="discard"], [data-value="discard"])';
const shut = async () => {
  const closing = app.close(); closing.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const [asked] = await app.look("shell:system_overlay", [{ action: "eval", code: `return [...document.querySelectorAll('${DISCARD}')].some((one) => one.getClientRects().length);` }]);
  if (asked) await app.overlay([{ action: "click", selector: DISCARD }]);
  await closing;
};

async function round(way, only) {
  const done = [];
  assert.equal(await page(WATCH), true, "The app has no commands to watch");
  await PREPARE[appId]?.();
  await new Promise((resolve) => setTimeout(resolve, 800));
  const shown = await page(CONTROLS);
  for (const item of shown) {
    const job = jobs.get(item.command);
    if (!job || (only && !only.includes(item.command))) continue;
    if ([risk(item.command), job.permission].some((one) => CAREFUL.has(one))) continue;
    const result = await app.test(`${way === "reopen" ? "Again after closing and opening: " : ""}${job.summary || job.id}`, { job: job.id, way }, async () => {
      const before = await look();
      await page("window.__ran.length = 0; return true;");
      await use(item);
      const ran = await app.until(async () => (await page("return window.__ran;")).find((line) => line.id === item.command && line.ok !== null), "The control did nothing", 10_000);
      assert.equal(ran.ok, true, ran.why);
      if (!ran.checked) await app.until(async () => (await look()) !== before, "Nothing in the app changed", 5_000);
    });
    if (result.status === "passed") done.push(item.command);
    // A menu, a list or a question it opened is put away before the next one.
    await app.person([{ action: "key", selector: "body", key: "Escape" }]).catch(() => {});
  }
  return { done, shown };
}

try {
  await app.openFromLauncher();
  const { done, shown } = await round("person");
  const seen = new Set(shown.map((item) => item.command));
  console.error(`OWN-CONTROLS ${JSON.stringify({ shown: seen.size, without: [...jobs.keys()].filter((id) => !seen.has(id)) })}`);
  if (done.length) { await shut(); await app.openFromLauncher(); await round("reopen", done); }
  if (app.target) await shut();
} finally { await app.finish(); }
