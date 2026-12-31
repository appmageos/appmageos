// A question goes with the window or page that asked it, counts as "cancel", and the next one comes up.
// The questions are asked as every app asks them (AppMageDialog.confirm) in Settings and Files; they do nothing.
// Run: just test-app-script <instance> <uid> desktop-shell/tests/live/questions.live.mjs
import assert from "node:assert/strict";
import { LiveApp } from "./live-app.mjs";

const uid = process.argv[2], JOB = "question-goes-with-window";
const settings = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" });
const files = new LiveApp({ uid, appId: "org.appmage.Files", name: "Files" });

const evaluate = async (app, code) => (await app.person([{ action: "eval", code }]))[0];
/** The app asks and keeps the answer in its page. */
const ask = (app, words) => evaluate(app, `window.__answer = "none yet"; window.AppMageDialog.confirm("It does nothing.", { title: ${JSON.stringify(words)} }).then((answer) => { window.__answer = answer; }); return true;`);
const onScreen = async () => (await settings.overlay([{ action: "eval", code: 'const card = document.querySelector(".oud-card"); return card?.getBoundingClientRect().width ? card.textContent : "";' }]))[0];
const says = (words, ms = 10_000) => settings.until(async () => (await onScreen()).includes(words), `Not on the screen: ${words}`, ms);
const nothing = (ms = 2_000) => settings.until(async () => !(await onScreen()), "A question is still on the screen", ms);
const yes = () => settings.clickWithRealMouse(".oud-actions .oud-btn:not(.oud-btn-secondary)");

try {
  await settings.test("Its window is closed: the question is gone, and the next one is asked at once", { job: JOB, way: "person" }, async () => {
    await settings.openFromLauncher();
    await ask(settings, "First question?");
    await says("First question?");
    await settings.close();
    await nothing();
    await settings.openFromLauncher();
    await ask(settings, "Second question?");
    await says("Second question?");
    await yes();
    await settings.until(() => evaluate(settings, "return window.__answer === true;"), "The answer did not reach the page");
    await settings.close();
  });
  await settings.test("Two windows: the question behind it comes up and can be answered", { job: JOB, way: "person" }, async () => {
    await settings.openFromLauncher();
    await files.openFromLauncher();
    await ask(settings, "Settings asks?");
    await says("Settings asks?");
    await ask(files, "Files asks?");
    await settings.close();
    await says("Files asks?", 3_000);
    assert.equal(await evaluate(files, "return window.__answer;"), "none yet");
    await yes();
    await settings.until(() => evaluate(files, "return window.__answer === true;"), "The answer did not reach Files");
  });
  await settings.test("Two windows: a waiting question of a closed window never comes up", { job: JOB, way: "failure" }, async () => {
    await settings.openFromLauncher();
    await ask(files, "Files asks first?");
    await says("Files asks first?");
    await ask(settings, "Settings waits?");
    await settings.close();
    assert.match(await onScreen(), /Files asks first\?/u);
    await yes();
    await nothing();
    await new Promise((done) => setTimeout(done, 1500));
    await nothing(1);
  });
  await settings.test("Its page starts again: the question is gone, the window stays", { job: JOB, way: "reopen" }, async () => {
    await ask(files, "Asked before the page went?");
    await says("Asked before the page went?");
    await evaluate(files, "setTimeout(() => location.reload(), 200); return true;");
    await nothing(8_000);
    assert.equal((await files.windows()).length, 1);
  });
} finally {
  if (files.target) await files.close();
  await settings.finish();
}
