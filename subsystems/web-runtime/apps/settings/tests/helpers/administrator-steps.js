// What the live scripts of Settings' pages with an administrator's password share. The password window is the system's own:
// the runner answers it (APPMAGE_LIVE_PASSWORD=1, scripts/just/live-password.sh), or a person does; no script sees a password.
import { execFile } from "node:child_process";
import { chmod, chown, readFile, rm, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

export const run = promisify(execFile);
/** What a program writes, or null when it ends with an error. */
export const said = (...argv) => run(argv[0], argv.slice(1), { env: { ...process.env, LC_ALL: "C" } }).then(({ stdout }) => stdout, () => null);

/** @param {object} app a LiveApp of Settings */
export function steps(app) {
  const shown = async (code) => (await app.person([{ action: "eval", code }]))[0];
  const click = (selector) => app.person([{ action: "wait", selector, state: "visible", timeout: 15_000 }, { action: "click", selector }]);
  const loaded = async () => (await app.assistant("app.state.read", { id: "settings.state" })).value;
  /** Opens a page from the list; "ready" or "locked". */
  const page = async (id) => {
    await click(`.sidebar-btn[data-tab="${id}"]`);
    return app.until(async () => {
      const { activePanel, loadState } = await loaded();
      return activePanel === id && loadState?.panelId === id && ["ready", "locked"].includes(loadState.phase) && loadState.phase;
    }, `The page ${id} did not open`);
  };
  /** From here the next password window is this script's. */
  const passwordFor = (what) => process.stderr.write(`PASSWORD MAY BE GIVEN settings.system: ${what}\n`);
  const unlock = async (id) => {
    if (await page(id) !== "locked") throw new Error(`The page ${id} opened without an administrator`);
    passwordFor(`Settings, page ${id}`);
    await click("#btn-tab-unlock");
    await app.until(async () => (await loaded()).loadState?.phase === "ready", "Settings was not unlocked", 100_000);
  };
  /** Text a person can read on the page or in the notice above it. */
  const reads = (text, ms = 30_000) => app.until(() => shown(`return document.body.textContent.includes(${JSON.stringify(text)});`), `The page doesn't say: ${text}`, ms);
  return { shown, click, page, unlock, reads, passwordFor };
}

/** A file as it is now, to be put back byte for byte, or taken away again when it wasn't there. */
export async function keepFile(file) {
  const about = await stat(file).catch(() => null), bytes = about && await readFile(file);
  return async () => {
    if (!about) return rm(file, { force: true });
    await writeFile(file, bytes);
    await chown(file, about.uid, about.gid);
    return chmod(file, about.mode & 0o777);
  };
}

/** The words of the question on the screen, or "". */
const questionOf = async (app) => (await app.overlay([{ action: "eval", code: 'const card = document.querySelector(".oud-card"); return card?.getBoundingClientRect().width ? card.textContent : "";' }]).catch(() => [""]))[0] || "";

/** Cancels what is still asked, for example by a case that failed: a question outlives its window, and the next one waits behind it. */
export async function noQuestions(app) {
  for (let left = 5; left && await questionOf(app); left -= 1) {
    const cancel = ".oud-actions .oud-btn-secondary";
    const [both] = await app.overlay([{ action: "eval", code: `return Boolean(document.querySelector("${cancel}"));` }]);
    await app.clickWithRealMouse(both ? cancel : ".oud-actions .oud-btn");
    await new Promise((done) => setTimeout(done, 700));
  }
}

/** Answers the question that says `words` with the mouse, and sees that it went. A question may still be on its way onto the screen when it is clicked, so it is clicked again. */
export async function answerQuestion(app, words, selector = ".oud-actions .oud-btn:not(.oud-btn-secondary)", ms = 15_000) {
  const said = () => questionOf(app);
  await app.until(async () => (await said()).includes(words), `Nothing on the screen says: ${words}`, ms);
  for (let left = 3; left; left -= 1) {
    await app.clickWithRealMouse(selector);
    if (await app.until(async () => !(await said()).includes(words), "", 5_000).catch(() => false)) return;
  }
  throw new Error(`The question stays open: ${words}`);
}
