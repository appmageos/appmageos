// Mini mode's compositor part -- always on top, every workspace, glided to one of nine
// anchors (the Assistant's card: top-center by default), remembered where the user dragged it,
// grown away from its anchor, and glided back.
import test from "node:test";
import assert from "node:assert/strict";
import { WindowModes } from "../src/server/desktop/WindowModes.js";
import { ANCHORS, anchorPoint, glideSteps } from "../src/server/desktop/anchors.js";

const AREA = { x: 0, y: 32, width: 1920, height: 1048 };

function fakeCompositor({ geometry = true } = {}) {
  const calls = [];
  const views = [
    { id: 7, title: "Notes | w-1 - AppMageOS - org.appmage.Notes", x: 100, y: 80, width: 900, height: 700 },
    { id: 9, title: "Installer - AppMageOS - org.appmage.Install", x: 10, y: 10, width: 800, height: 600 },
  ];
  return {
    calls, views,
    async listViews() { return views; },
    async call(method, data) {
      calls.push([method, data]);
      if (method === "list-methods") return { methods: ["wm-actions/set-always-on-top", ...(geometry ? ["appmage/set-view-geometry"] : [])] };
      if (method === "appmage/set-view-geometry") {
        const v = views.find((x) => x.id === data.id);
        if (!data.query) {
          if (data.keep) {
            const w = data.width ?? v.width, h = data.height ?? v.height;
            if (data.keep.startsWith("bottom")) v.y = v.y + v.height - h;
            v.width = w; v.height = h;
          } else for (const k of ["x", "y", "width", "height"]) if (k in data) v[k] = data[k];
        }
        return { x: v.x, y: v.y, width: v.width, height: v.height, workarea: AREA };
      }
      return { result: "ok" };
    },
  };
}

const named = (calls, m) => calls.filter(([x]) => x === m).map(([, d]) => d);
const moves = (calls) => named(calls, "appmage/set-view-geometry").filter((d) => !d.query && !d.keep);
const modesWith = (c, extra = {}) => new WindowModes({ compositor: async () => c, sleep: async () => {}, ...extra });

test("nine anchors inside the work area", () => {
  assert.equal(ANCHORS.length, 9);
  const size = { width: 360, height: 250 };
  assert.deepEqual(anchorPoint(AREA, size, "top-center"), { x: 780, y: 56 });
  assert.deepEqual(anchorPoint(AREA, size, "bottom-right"), { x: 1536, y: 806 });
  assert.deepEqual(anchorPoint(AREA, size, "center"), { x: 780, y: 431 });
  assert.deepEqual(anchorPoint(AREA, size, "middle-left"), { x: 24, y: 431 });
  const steps = glideSteps({ x: 0, y: 0 }, { x: 100, y: 50 }, 4);
  assert.equal(steps.length, 4);
  assert.deepEqual(steps.at(-1), { x: 100, y: 50 });
  assert.ok(steps[0].x > 25, "eases out: the first step covers the most ground");
});

test("mini: on top, every workspace, glides to the configured anchor; normal glides back", async () => {
  const c = fakeCompositor();
  const events = [];
  const modes = modesWith(c, { emit: (e, d) => events.push([e, d]), anchorFor: async (appId) => (appId === "org.appmage.Notes" ? "top-center" : "bottom-right"), glide: 4 });
  const out = await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  assert.equal(out.placed, true);
  assert.equal(out.anchor, "top-center");
  assert.deepEqual(named(c.calls, "wm-actions/set-always-on-top"), [{ view_id: 7, state: true }]);
  assert.deepEqual(named(c.calls, "wm-actions/set-sticky"), [{ view_id: 7, state: true }]);
  assert.equal(moves(c.calls).length, 4, "it glides");
  assert.deepEqual([c.views[0].x, c.views[0].y], [780, 56]);
  await modes.set("w-1", "normal", { appId: "org.appmage.Notes" });
  assert.deepEqual([c.views[0].x, c.views[0].y, c.views[0].width, c.views[0].height], [100, 80, 900, 700], "back where it was");
  assert.deepEqual(named(c.calls, "wm-actions/set-always-on-top").at(-1), { view_id: 7, state: false });
  assert.deepEqual(events.map(([e, d]) => [e, d.mode]), [["desktop-window-mode-changed", "mini"], ["desktop-window-mode-changed", "normal"]]);
});

test("a dragged position wins until the user picks another anchor", async () => {
  const c = fakeCompositor();
  let anchor = "top-center";
  const modes = modesWith(c, { anchorFor: async () => anchor });
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  Object.assign(c.views[0], { x: 40, y: 500 }); // the user drags the card
  await modes.set("w-1", "normal", { appId: "org.appmage.Notes" });
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  assert.deepEqual([c.views[0].x, c.views[0].y], [40, 500]);
  await modes.set("w-1", "normal", { appId: "org.appmage.Notes" });
  anchor = "bottom-left";
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  assert.deepEqual([c.views[0].x, c.views[0].y], [24, 806]);
});

test("growing while mini keeps its anchor's edge", async () => {
  const c = fakeCompositor();
  const modes = modesWith(c, { anchorFor: async () => "bottom-right" });
  await modes.set("w-1", "mini", { width: 360, height: 250 });
  await modes.set("w-1", "mini", { width: 360, height: 400 });
  const grow = named(c.calls, "appmage/set-view-geometry").at(-1);
  assert.equal(grow.keep, "bottom-right");
  assert.equal(c.views[0].y + c.views[0].height, 806 + 250, "the bottom edge stays");
  assert.equal(named(c.calls, "wm-actions/set-always-on-top").length, 1, "stacking is not redone");
  await modes.set("w-1", "normal");
  assert.deepEqual([c.views[0].x, c.views[0].y], [100, 80], "the normal place survives a resize");
});

test("without the placement method: stacking only; native windows are found by app id", async () => {
  const c = fakeCompositor({ geometry: false });
  const modes = modesWith(c);
  const out = await modes.set("singleton-org.appmage.Install", "mini", { appId: "org.appmage.Install" });
  assert.equal(out.placed, false);
  assert.deepEqual(named(c.calls, "wm-actions/set-sticky"), [{ view_id: 9, state: true }]);
  assert.equal(named(c.calls, "appmage/set-view-geometry").length, 0);
  await assert.rejects(modes.set("nope", "mini"), /not open/u);
});

test("get: a reloaded page learns the mode and the real normal size", async () => {
  const c = fakeCompositor();
  const modes = modesWith(c);
  assert.deepEqual(modes.get("w-1"), { windowInstanceId: "w-1", mode: "normal", anchor: null, normalSize: null });
  await modes.set("w-1", "mini", { width: 360, height: 250 });
  assert.deepEqual(modes.get("w-1").normalSize, { width: 900, height: 700 });
  assert.equal(modes.get("w-1").mode, "mini");
});

test("Reduce Motion: the window jumps in one move instead of gliding", async () => {
  const c = fakeCompositor();
  const modes = modesWith(c, { anchorFor: async () => "top-center", glide: 6, reducedMotion: async () => true });
  await modes.set("w-1", "mini", { width: 360, height: 250 });
  assert.equal(moves(c.calls).length, 1);
});

// One window model -- a window's mode is forgotten when it closes, an ordinary launch
// means the normal window, and a window that opened mini has no "normal" size of the card's.
test("a window that opened mini has no normal size; going normal centres it at the launch size", async () => {
  const c = fakeCompositor();
  c.views[0].width = 360; c.views[0].height = 250;
  const modes = modesWith(c, { glide: 1 });
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  assert.equal(modes.get("w-1").normalSize, null);
  await modes.set("w-1", "normal", { appId: "org.appmage.Notes", width: 720, height: 680 });
  assert.deepEqual(moves(c.calls).at(-1), { id: 7, x: 600, y: 216, width: 720, height: 680 });
});

test("a closed window's mode is forgotten; a launch brings an open mini window back to normal", async () => {
  const c = fakeCompositor();
  const modes = modesWith(c);
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  const out = await modes.forLaunch("w-1", { appId: "org.appmage.Notes", width: 720, height: 680 });
  assert.equal(out.mode, "normal");
  assert.equal(modes.get("w-1").mode, "normal");
  assert.equal(c.views[0].width, 900, "its own normal size, not the launch size");
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  c.views.splice(0, 1); // the window closed
  assert.equal((await modes.current("w-1")).mode, "normal");
  assert.equal(modes.list().length, 0);
  assert.equal((await modes.forLaunch("w-1", { appId: "org.appmage.Notes" })).mode, "normal");
});

// 2026-12-06: the voice card and its captions sat below other apps. A resident window that is
// hidden and shown again is a new compositor view, and a just-shown window maps a moment after
// the request; both left the card without always-on-top.
test("a window shown again as a new view is put on top and on every workspace again", async () => {
  const c = fakeCompositor();
  const modes = modesWith(c);
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  c.views[0].id = 70; // hidden and shown again: the compositor made a new view
  await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  const onTop = named(c.calls, "wm-actions/set-always-on-top");
  assert.equal(onTop.length, 2);
  assert.deepEqual(onTop.at(-1), { view_id: 70, state: true });
  assert.deepEqual(named(c.calls, "wm-actions/set-sticky").at(-1), { view_id: 70, state: true });
  await modes.set("w-1", "normal", { appId: "org.appmage.Notes" });
  assert.deepEqual([c.views[0].width, c.views[0].height], [900, 700], "the normal size from before survives");
});

test("a window that maps a moment after it was shown is waited for, not refused", async () => {
  const c = fakeCompositor();
  const notes = c.views.shift(); // not mapped yet
  let polls = 0;
  const modes = modesWith(c, { sleep: async () => { if (++polls === 3) c.views.unshift(notes); } });
  const out = await modes.set("w-1", "mini", { appId: "org.appmage.Notes", width: 360, height: 250 });
  assert.equal(out.mode, "mini");
  assert.deepEqual(named(c.calls, "wm-actions/set-always-on-top")[0], { view_id: 7, state: true });
});

test("a window that never maps is still refused, after a bounded wait", async () => {
  const c = fakeCompositor();
  c.views.shift();
  let polls = 0;
  const modes = modesWith(c, { sleep: async () => { polls++; } });
  await assert.rejects(modes.set("w-1", "mini", { appId: "org.appmage.Notes" }), /not open/);
  assert.ok(polls > 0 && polls <= 40, `bounded wait (${polls} polls)`);
});
