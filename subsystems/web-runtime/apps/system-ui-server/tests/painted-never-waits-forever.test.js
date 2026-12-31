// Waiting for a drawn frame ends also when none comes: a covered page gets no animation frames.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { painted } from "../src/client/core/Painted.js";

test("it ends after two frames, and after the deadline when none comes", async () => {
  const waits = [];
  let done = false;
  const shown = painted({ withinMs: 60_000, win: { requestAnimationFrame: (fn) => waits.push(fn) } }).then(() => { done = true; });
  waits.shift()();
  await Promise.resolve();
  assert.equal(done, false);
  waits.shift()();
  await shown;
  await painted({ withinMs: 5, win: { requestAnimationFrame() {} } });
});

test("no page waits for an animation frame by itself", async () => {
  const apps = new URL("../../", import.meta.url);
  const found = [];
  for (const app of await readdir(apps)) {
    const client = new URL(`${app}/src/client/`, apps);
    for (const file of await readdir(client, { recursive: true }).catch(() => [])) {
      if (!file.endsWith(".js") || file.includes("vendor/") || /(?:Painted|OpenTiming)\.js$/u.test(file)) continue;
      if (/new Promise\([^\n]{0,60}requestAnimationFrame/u.test(await readFile(new URL(file, client), "utf8"))) found.push(`${app}/${file}`);
    }
  }
  assert.deepEqual(found, [], "use painted() from the app SDK");
});
