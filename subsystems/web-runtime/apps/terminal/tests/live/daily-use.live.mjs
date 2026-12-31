// Terminal, day by day: the commands of every tab are there again after Terminal was closed, and a long output has a scrollbar
// that fits the look (a picture for somebody to judge). Typed with a real keyboard, into shells of this run only.
// Run: just test-app-script <instance> <uid> terminal/tests/live/daily-use.live.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";
import { handsOf } from "./real-hands.mjs";

const uid = process.argv[2], app = new LiveApp({ uid, appId: "org.appmage.Terminal", name: "Terminal" }), hand = handsOf(uid);
const word = `live${Date.now().toString(36)}`, wait = (ms) => new Promise((done) => setTimeout(done, ms));
const home = (await promisify(execFile)("getent", ["passwd", uid])).stdout.split(":")[5];
const kept = async () => (await readFile(`${home}/.bash_history`, "utf8").catch(() => "")).split("\n").filter((line) => line.includes(word));
const say = (text) => hand.do([{ text }, { key: "Enter" }, { wait: 0.5 }]);

try {
  await app.test("The commands of both tabs are kept when Terminal is closed", { job: "new-tab", way: "person" }, async () => {
    await app.openFromLauncher(); await wait(2500);
    await say(`echo first-${word}`);
    await hand.key("Control+Shift+t"); await wait(2500);
    await say(`echo second-${word}`);
    await app.close(); await wait(1500);
    const lines = await kept();
    for (const tab of ["first", "second"]) assert.ok(lines.includes(`echo ${tab}-${word}`), `The command of the ${tab} tab is not kept: ${JSON.stringify(lines)}`);
  });
  await app.test("Opened again, the shell finds them, and a long output can be scrolled", { job: "new-tab", way: "reopen" }, async () => {
    await app.openFromLauncher(); await wait(2500);
    const [gap] = await app.person([{ action: "eval", code: `const at = [...document.querySelectorAll(".xterm-screen")].find((e) => e.getClientRects().length); const box = at.closest(".xterm").parentElement, all = box.getBoundingClientRect().height, used = at.getBoundingClientRect().height; return { all, used, unused: all - used };` }]);
    assert.ok(gap.unused < 20, `More than a line stays empty at the bottom: ${JSON.stringify(gap)}`);
    await say("seq 1 300"); await say(`history | grep ${word}`);
    await hand.do([{ key: "Shift+PageUp" }, { wait: 0.4 }]);
    await app.failurePicture(8);
    await hand.do([{ key: "Shift+PageDown" }, { wait: 0.4 }]);
    await app.failurePicture(9);
  });
} finally { await app.finish(); }
