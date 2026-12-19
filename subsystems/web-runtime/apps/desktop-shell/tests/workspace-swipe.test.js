// Swiping sideways in the workspace overview moves between workspaces, following the fingers.
// The three-finger desktop swipe is Wayfire's vswipe (see touchpad-gestures in system-ui-server); a touchpad's
// feel and a real touch screen can only be judged by hand.
globalThis.window ??= globalThis;
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { WorkspaceSwipe, swipeOffset, swipeTarget, WHEEL_IDLE_MS, SWIPE_COOLDOWN_MS } from "../src/client/components/overlays/WorkspaceSwipe.js";

function host({ canPrev = true, canNext = true, step = 1000 } = {}) {
  const log = [];
  return {
    log,
    step: () => step,
    canGo: dir => (dir < 0 ? canPrev : canNext),
    begin: () => log.push("begin"),
    move: offset => log.push(Math.round(offset)),
    end: dir => log.push(`end:${dir}`)
  };
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test("the stage follows the fingers and resists towards a missing neighbour", () => {
  assert.equal(swipeOffset(-300, 1000, { canPrev: true, canNext: true }), -300);
  assert.equal(swipeOffset(-300, 1000, { canPrev: true, canNext: false }), -75);
  assert.equal(swipeOffset(5000, 1000, { canPrev: true, canNext: true }), 1000, "never past one workspace");
});

test("a quarter of the way, or a flick, changes workspace; less goes back", () => {
  const both = { canPrev: true, canNext: true };
  assert.equal(swipeTarget(-300, 1000, both), 1);
  assert.equal(swipeTarget(300, 1000, both), -1);
  assert.equal(swipeTarget(-100, 1000, both), 0);
  assert.equal(swipeTarget(-100, 1000, { ...both, velocity: -1 }), 1, "a flick towards the next one");
  assert.equal(swipeTarget(-900, 1000, { canPrev: true, canNext: false }), 0, "no workspace there");
});

test("a two-finger sideways scroll follows, then snaps to the next workspace once the fingers stop", async () => {
  const h = host();
  const swipe = new WorkspaceSwipe(h);
  assert.equal(swipe.wheel({ deltaX: 2, deltaY: 30 }), false, "a vertical scroll is not a swipe");
  for (let i = 0; i < 10; i++) assert.equal(swipe.wheel({ deltaX: 40, deltaY: 1 }), true);
  assert.equal(h.log[0], "begin");
  assert.equal(h.log.at(-1), -400, "the stage moved 400px towards the next workspace");
  await wait(WHEEL_IDLE_MS + 40);
  assert.equal(h.log.at(-1), "end:1");
  assert.equal(swipe.wheel({ deltaX: 40, deltaY: 0 }), true, "momentum right after the snap is swallowed");
  assert.equal(h.log.at(-1), "end:1", "and starts nothing");
});

test("scrolling the other way goes to the previous workspace; a short one goes back", async () => {
  const h = host();
  const swipe = new WorkspaceSwipe(h);
  for (let i = 0; i < 8; i++) swipe.wheel({ deltaX: -40, deltaY: 0 });
  await wait(WHEEL_IDLE_MS + 40);
  assert.equal(h.log.at(-1), "end:-1");
  const h2 = host();
  const swipe2 = new WorkspaceSwipe(h2);
  swipe2.wheel({ deltaX: 50, deltaY: 0 });
  await wait(WHEEL_IDLE_MS + 40);
  assert.equal(h2.log.at(-1), "end:0");
});

test("a finger dragged sideways swipes; a mostly vertical one does not", () => {
  let t = 0;
  const h = host();
  const swipe = new WorkspaceSwipe(h, { now: () => t });
  swipe.touchStart(500);
  assert.equal(swipe.touchMove(504, 0), false, "too small yet");
  t = 10; assert.equal(swipe.touchMove(400, 0), true);
  t = 200; swipe.touchMove(150, 0);
  assert.equal(swipe.touchEnd(), true);
  assert.equal(h.log.at(-1), "end:1");

  const h2 = host();
  const swipe2 = new WorkspaceSwipe(h2);
  swipe2.touchStart(500);
  assert.equal(swipe2.touchMove(520, 300, 0), false);
  assert.equal(swipe2.touchEnd(), false);
  assert.deepEqual(h2.log, []);
});

test("the overview wires swipes to its stage: wheel, touch, and the stage that moves", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsWorkspaceOverview.js", import.meta.url), "utf8");
  assert.match(source, /addEventListener\("wheel"[\s\S]{0,120}this\.swipe\.wheel\(event\)/u);
  assert.match(source, /pointerType === "touch"/u);
  assert.match(source, /class="wo-stage"/u);
  assert.ok(SWIPE_COOLDOWN_MS > WHEEL_IDLE_MS);
});
