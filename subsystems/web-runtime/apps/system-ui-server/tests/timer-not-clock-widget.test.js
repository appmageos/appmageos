// 2026-12-10 s04b take 3 (default, voice): "Start a ten minute timer on my desktop clock." was
// offered the timer (agent triggers create) and the clock widget, and the model placed the clock
// widget ("That clock was already there."): the timer's words were "Wake yourself later", and
// nothing said a widget starts no timer. The catalogue now says both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const catalogue = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
function entry(id) {
  let found = null;
  const walk = (o) => {
    if (found || !o || typeof o !== "object") return;
    if (o.id === id && typeof o.description === "string") { found = o; return; }
    for (const v of Object.values(o)) walk(v);
  };
  walk(catalogue);
  return found;
}

test("the timer says it is the timer, and counts down in the panel clock", () => {
  const timer = entry("cmd:agent triggers create");
  assert.match(timer.description, /^Start a timer/u);
  assert.match(timer.description, /panel clock/u);
  assert.ok(timer.intents.includes("timer on the clock"));
});

test("the desktop widgets say they start no timer", () => {
  const widget = entry("rpc:UserExtensionRpc.placeDesktopWidget");
  assert.match(widget.description, /starts no timer, reminder or alarm \(agent triggers create does\)/u);
});
