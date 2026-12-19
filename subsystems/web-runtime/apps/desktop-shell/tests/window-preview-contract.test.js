import test from "node:test";
import assert from "node:assert/strict";
import { OsWindowPreview } from "../src/client/components/overlays/OsWindowPreview.js";

const card = (overrides = {}) => Object.assign(Object.create(OsWindowPreview.prototype), {
  request: { requestId: "r1", generation: 2, props: {} }, windows: [], cardHover: false, anchorHover: true, closeTimer: null,
  setRegion() {}, requestClose() {}, rpc: async () => ({}), clearMirrors() {}, element: null,
  log: { debug() {}, warn() {} }
}, overrides);

test("window titles and ids stay literal text in the card markup", () => {
  const preview = card();
  assert.equal(preview.escape('Literal <b>window</b> & "x"'), "Literal &lt;b&gt;window&lt;/b&gt; &amp; &quot;x&quot;");
  assert.equal(preview.escape("it's"), "it&#39;s");
});

test("in-shell window titles lose the shell's instance and app-id suffixes", () => {
  const preview = card();
  assert.equal(preview.cleanTitle("Calculator | 1a2b - AppMageOS - org.appmage.Calculator"), "Calculator");
  assert.equal(preview.cleanTitle("Inbox - AppMageOS - org.appmage.Mail"), "Inbox");
  assert.equal(preview.cleanTitle("Plain native title"), "Plain native title");
});

test("the card closes only once the pointer is on neither the dock icon nor the card", async () => {
  let closed = 0;
  const preview = card({ close() { closed++; } });
  preview.anchorHover = false;
  preview.cardHover = true;
  preview.scheduleClose();
  assert.equal(preview.closeTimer, null, "pointer on the card keeps it");
  preview.cardHover = false;
  preview.scheduleClose();
  preview.anchorHover = true; // back on the icon before the delay ends
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(closed, 0);
  preview.anchorHover = false;
  preview.scheduleClose();
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(closed, 1);
});

test("closing a window from the card targets its exact native incarnation", async () => {
  const calls = [];
  let closed = 0;
  const preview = card({
    windows: [{ id: "7", nativeIncarnation: "n7", title: "a" }],
    rpc: async (method, input) => { calls.push({ method, input }); return { phase: "dispatched" }; },
    close() { closed++; }
  });
  await preview.act(0, "close");
  assert.deepEqual(calls, [{ method: "DesktopWindowRpc.performAction", input: { id: "7", expectedIncarnation: "n7", action: "close" } }]);
  assert.equal(closed, 1, "the last window closing closes the card");
});

test("deactivating releases the card's input region and its mirrors", () => {
  const regions = [];
  let cleared = 0;
  const preview = card({ setRegion: rect => regions.push(rect), clearMirrors() { cleared++; } });
  preview.deactivate();
  assert.deepEqual(regions, [null]);
  assert.equal(cleared, 1);
  assert.equal(preview.request, null);
});

test("tiles follow creation order and rank identical titles so each gets its own window's picture", () => {
  const windows = OsWindowPreview.inCreationOrder([
    { id: "h82", title: "Files", sequence: 9 }, { id: "h80", title: "Files", sequence: 4 },
    { id: "h81", title: "Notes", sequence: 6 }, { id: "old", title: "Files" }
  ]);
  assert.deepEqual(windows.map(w => w.id), ["h80", "h81", "h82", "old"]);
  assert.deepEqual(card({ windows }).mirrorTargets().map(({ index, appIndex }) => ({ index, appIndex })),
    [{ index: 0, appIndex: 0 }, { index: 0, appIndex: 1 }, { index: 1, appIndex: 2 }, { index: 2, appIndex: 3 }]);
});

test("tiles are GNOME-sized on a 1080p screen and shrink only to fit many windows", () => {
  assert.deepEqual(OsWindowPreview.tileSize(1920, 1032, 1), { width: 422, height: 237 });
  assert.deepEqual(OsWindowPreview.tileSize(1536, 816, 3), { width: 338, height: 190 });
  const many = OsWindowPreview.tileSize(1536, 816, 6);
  assert.ok(many.width * 6 + 5 * 4 + 6 * 8 <= 1536 - 32, "six tiles fit across the screen");
  assert.ok(OsWindowPreview.tileSize(1920, 1032, 6, true).height * 6 < 1032);
});

test("each tile takes its window's shape at one card height, scaled together to fit", () => {
  const base = { width: 422, height: 237 };
  const one = OsWindowPreview.slotSizes([{ width: 1082, height: 722 }], base, 1536, 816);
  assert.equal(one.height, 237);
  assert.equal(one.widths[0], Math.round(237 * 1082 / 722), "a 3:2 window gets a 3:2 tile, no side bands");
  const mixed = OsWindowPreview.slotSizes([{ width: 1536, height: 816 }, null, { width: 400, height: 900 }], base, 1536, 816);
  assert.deepEqual(mixed.widths, [Math.round(237 * 1536 / 816), Math.round(237 * 16 / 9), Math.round(237 * 0.75)]);
  const many = OsWindowPreview.slotSizes(Array(6).fill({ width: 1920, height: 1080 }), base, 1536, 816);
  const total = many.widths.reduce((a, b) => a + b, 0) + 10 + 6 * 8 + 5 * 4;
  assert.ok(total <= 1536 - 32 && many.height < 237, "six wide windows shrink together to fit");
});

test("one dock group measures and mirrors each native identity independently", async () => {
  const calls = [];
  const ids = ["waydroid.org.example", "wine-program.exe", "WAYDROID.org.example", "com.appmage.shell.desktop",
    "com.appmage.shell.apphost", "org.flatpak.Example", "com.appmage.shell.app.web.window-5", null];
  const windows = ids.map(nativeAppId => ({ nativeAppId, appId: "group", title: "Shared" }));
  const slot = { getBoundingClientRect: () => ({ left: 1, top: 2, width: 160, height: 90 }), classList: { add() {} } };
  const tiles = windows.map((_, index) => ({ dataset: { index }, querySelector: () => slot }));
  const preview = card({ windows, mirrorToken: 0, origin: () => ({ x: 0, y: 0 }),
    element: { querySelectorAll: () => tiles }, rpc: async (_, input) => {
      calls.push(input);
      return { success: true, size: { width: 160, height: 90 } };
    } });
  await preview.measureWindows();
  await preview.showMirrors();
  const measured = calls.slice(0, ids.length);
  assert.deepEqual(measured.map(m => m.appId), [ids[0], ids[1], ids[2], "group", "group", ids[5], ids[6], "group"]);
  assert.deepEqual(measured.map(m => m.index), [0, 0, 1, 0, 1, 0, 0, 2]);
  assert.deepEqual(measured.map(({ measureOnly, ...target }) => target),
    calls.slice(ids.length).map(({ rect, fps, ...target }) => target));
});
