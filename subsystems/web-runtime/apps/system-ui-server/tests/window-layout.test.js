// Work-along -- the Assistant places itself and the app it works in so the user can
// watch; it leaves alone a window the user moved; "restore" puts everything back.
import test from "node:test";
import assert from "node:assert/strict";
import { WindowLayout } from "../src/server/desktop/WindowLayout.js";

const AREA = { x: 0, y: 32, width: 1920, height: 1048 };

function fakeCompositor() {
  const calls = [];
  const views = [
    { id: 3, title: "Assistant - AppMageOS - org.appmage.Agent", x: 500, y: 200, width: 720, height: 680 },
    { id: 5, title: "budget.odt | w-2 - AppMageOS - org.appmage.Office", x: 300, y: 150, width: 1000, height: 700 },
    { id: 6, title: "Browser | w-3 - AppMageOS - org.appmage.Browser", x: 200, y: 100, width: 1200, height: 800 },
  ];
  return {
    calls, views,
    async listViews() { return views; },
    async call(method, data) {
      calls.push([method, data]);
      if (method === "list-methods") return { methods: ["appmage/set-view-geometry"] };
      if (method === "appmage/set-view-geometry") {
        const v = views.find((x) => x.id === data.id);
        if (!data.query) for (const k of ["x", "y", "width", "height"]) if (k in data) v[k] = data[k];
        return { x: v.x, y: v.y, width: v.width, height: v.height, workarea: AREA };
      }
      return { result: "ok" };
    },
  };
}

function setup() {
  const c = fakeCompositor();
  const layout = new WindowLayout({ compositor: async () => c, glideSteps: 1, sleep: async () => {} });
  return { c, layout };
}
// The Assistant's window is minimized and un-minimized by the compositor; it has no mini mode (its
// compact surface is the voice overlay, mini-mode-and-one-assistant-surface.md §2).
const minimized = (c, id) => c.calls.filter(([m, d]) => m === "wm-actions/set-minimized" && d.view_id === id).at(-1)?.[1].state;
const final = (c, id) => c.calls.filter(([m, d]) => m === "appmage/set-view-geometry" && d.id === id && !d.query).at(-1)?.[1];

test("side-by-side: the app gets 70 %, the Assistant a full-height side panel", async () => {
  const { c, layout } = setup();
  const out = await layout.arrange("t1", { layout: "side-by-side", app: "org.appmage.Office" });
  assert.equal(out.ok, true);
  const app = final(c, 5), me = final(c, 3);
  assert.equal(me.width, Math.round(1920 * 0.3));
  assert.deepEqual([me.x + me.width, me.y, me.height], [1920, 32, 1048]);
  assert.deepEqual([app.x, app.y, app.height], [0, 32, 1048]);
  assert.ok(app.x + app.width <= me.x, "they do not overlap");
});

test("app-focus: the app fills the work area, the Assistant's window is minimized (no mini window)", async () => {
  const { c, layout } = setup();
  await layout.arrange("t1", { layout: "app-focus", app: "org.appmage.Office" });
  assert.deepEqual(final(c, 5), { id: 5, x: 0, y: 32, width: 1920, height: 1048 });
  assert.ok(c.calls.some(([m, d]) => m === "appmage/focus-view" && d.id === 5), "the app in focus is brought to the front");
  assert.equal(minimized(c, 3), true, "the Assistant gets out of the way");
  assert.ok(!c.calls.some(([m, d]) => d?.id === 3 && m === "appmage/set-view-geometry" && !d.query), "its window is not shrunk into a card");
  assert.ok(!c.calls.some(([m]) => /always-on-top|sticky/u.test(m)), "nothing is pinned above other windows");
});

test("split: two apps side by side", async () => {
  const { c, layout } = setup();
  await layout.arrange("t1", { layout: "split", app: "org.appmage.Office", secondApp: "org.appmage.Browser" });
  assert.deepEqual([final(c, 5).x, final(c, 5).width], [0, 956]);
  assert.deepEqual([final(c, 6).x, final(c, 6).width], [964, 956]);
});

test("a window the user moved is left alone; restore puts the others back", async () => {
  const { c, layout } = setup();
  await layout.arrange("t1", { layout: "side-by-side", app: "org.appmage.Office" });
  Object.assign(c.views[1], { x: 40, y: 400 }); // the user drags the document
  const again = await layout.arrange("t1", { layout: "app-focus", app: "org.appmage.Office" });
  assert.deepEqual(again.leftAlone, ["org.appmage.Office"]);
  assert.deepEqual([c.views[1].x, c.views[1].y], [40, 400]);
  const back = await layout.arrange("t1", { layout: "restore" });
  assert.equal(back.ok, true);
  assert.deepEqual([c.views[0].x, c.views[0].y, c.views[0].width, c.views[0].height], [500, 200, 720, 680], "the Assistant is back");
  assert.equal(minimized(c, 3), false, "the Assistant's window is shown again");
  assert.deepEqual([c.views[1].x, c.views[1].y], [40, 400], "the user's own placement stays");
});

test("unknown app, missing placement, glide steps", async () => {
  const { layout } = setup();
  await assert.rejects(layout.arrange("t1", { layout: "side-by-side", app: "org.appmage.Nope" }), /not open/u);
  await assert.rejects(layout.arrange("t1", { layout: "spiral", app: "org.appmage.Office" }), /layout/u);
  const c = fakeCompositor();
  const glide = new WindowLayout({ compositor: async () => c, glideSteps: 4, sleep: async () => {} });
  await glide.arrange("t2", { layout: "split", app: "org.appmage.Office", secondApp: "org.appmage.Browser" });
  assert.equal(c.calls.filter(([m, d]) => m === "appmage/set-view-geometry" && d.id === 5 && !d.query).length, 4, "moves glide in steps");
  const c2 = fakeCompositor();
  const jump = new WindowLayout({ compositor: async () => c2, glideSteps: 4, reducedMotion: async () => true, sleep: async () => {} });
  await jump.arrange("t3", { layout: "split", app: "org.appmage.Office", secondApp: "org.appmage.Browser" });
  assert.equal(c2.calls.filter(([m, d]) => m === "appmage/set-view-geometry" && d.id === 5 && !d.query).length, 1, "Reduce Motion: one jump");
  const none = { listViews: async () => [], call: async (m) => (m === "list-methods" ? { methods: [] } : {}) };
  await assert.rejects(new WindowLayout({ compositor: async () => none }).arrange("t", { layout: "restore" }), /placement/u);
});
