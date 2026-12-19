// Camera keys derived from a take's events (window geometry, zoom-hint marks) instead of guessed coordinates.
import { test, expect } from "bun:test";
import { planCamera, frameRect, cropOf, croppedWindows } from "../src/server/engine/CameraPlanner.js";

const output = { x: 0, y: 0, width: 1536, height: 864 }; // a 1920x1080 screen at scale 1.25
// Recorded App Center take (test laptop, 2026-12-03): opens windowed, maximizes at 3.83 s.
const view = (x, y, width, height) => ({ id: 146, appId: "com.appmage.shell.desktop", title: "App Center | singleton-org.appmage.AppCenter - AppMageOS - org.appmage.AppCenter", x, y, width, height });
const events = [
  { v: -0.22, type: "windows", views: [] },
  { v: 0.94, type: "window", change: "mapped", view: view(247, 95, 1042, 722) },
  { v: 0.94, type: "window", change: "focused", view: view(247, 95, 1042, 722) },
  { v: 3.83, type: "window", change: "geometry", view: view(0, 48, 1536, 816) },
  { v: 5.0, type: "director", kind: "zoom-hint", label: "install", data: { rect: { x: 400, y: 300, width: 300, height: 120 }, hold: 1 } },
];

test("a rectangle is framed with padding, within zoom limits, and the crop stays inside the frame", () => {
  expect(frameRect({ x: 0, y: 0, width: 1536, height: 864 }, output)).toEqual({ zoom: 1, x: 0.5, y: 0.5 });
  const corner = frameRect({ x: 0, y: 0, width: 300, height: 150 }, output, { maxZoom: 3 });
  expect(corner.zoom).toBe(3);
  expect(corner.x).toBeCloseTo(1 / 6, 3); // pushed in so the crop does not leave the frame
  expect(corner.y).toBeCloseTo(1 / 6, 3);
});

test("following part of a window re-frames when it maximizes, and a zoom-hint takes over for its hold", () => {
  const { keys, shots, problems } = planCamera({ events, clipIn: 1.6, duration: 5, output, match: "App Center", within: { x: 0, y: 0, width: 1, height: 0.55 }, fit: "cover" });
  expect(problems).toEqual([]);
  expect(shots.map(s => [s.t, s.why])).toEqual([
    [0, 'window "App Center | singleton-org.appmage.AppCenter" (part)'],
    [2.23, 'window "App Center | singleton-org.appmage.AppCenter" (part)'],
    [3.4, 'zoom-hint "install"'],
    [4.4, 'window "App Center | singleton-org.appmage.AppCenter" (part)'],
  ]);
  // windowed (centred, 1042x722 at 247,95): its top 55% framed; maximized: the full width at the top
  expect(shots[0].x).toBe(0.5);
  for (const sh of shots) { // every crop stays inside the frame
    expect(sh.y).toBeGreaterThanOrEqual(0.5 / sh.zoom - 1e-3);
    expect(sh.x).toBeLessThanOrEqual(1 - 0.5 / sh.zoom + 1e-3);
  }
  expect(shots[0].y).toBeCloseTo((95 + 0.55 * 722 / 2) / 864, 2); // the top part of the windowed App Center
  expect(shots[1].zoom).toBeLessThan(shots[0].zoom);
  expect(shots[1].y).toBeLessThan(0.5);
  // keys hold each shot until the next and ease into it
  expect(keys[0]).toMatchObject({ t: 0, zoom: shots[0].zoom });
  expect(keys.some(k => k.t === 2.23 && k.zoom === shots[0].zoom)).toBe(true);
  expect(keys.some(k => k.t > 2.23 && k.t <= 3.23 && k.zoom === shots[1].zoom)).toBe(true); // moves take up to 1 s
  for (let i = 1; i < keys.length; i++) expect(keys[i].t).toBeGreaterThanOrEqual(keys[i - 1].t);
  expect(keys.at(-1).t).toBeLessThanOrEqual(5);
});

test("cover never cuts more than the crop budget off what it frames (v2: App Center lost its left edge at 1.6x)", () => {
  const top = { x: 0, y: 48, width: 1536, height: 449 };
  expect(frameRect(top, output).zoom).toBe(1);
  const cover = frameRect(top, output, { fit: "cover" });
  expect(cover.zoom).toBeLessThanOrEqual(1 / 0.92 + 1e-3);
  expect(cropOf(top, cover, output).max).toBeLessThanOrEqual(0.04 + 1e-3);
  // a region narrower than the screen still fills it when only a little is lost
  const panel = { x: 300, y: 100, width: 900, height: 420 };
  const fill = frameRect(panel, output, { fit: "cover" });
  expect(fill.zoom).toBeGreaterThan(1.5);
  expect(cropOf(panel, fill, output).max).toBeLessThanOrEqual(0.04 + 1e-3);
  expect(frameRect(top, output, { fit: "cover", maxCrop: 0.5 }).zoom).toBeGreaterThan(1.5); // deliberate, opt-in
});

test("review: a camera that cuts off the window being shown is found, except during zoom-hint close-ups", () => {
  const win = { id: 1, title: "Assistant", x: 0, y: 32, width: 1536, height: 832, activated: true };
  const ev = [{ type: "windows", v: 0, views: [win] }, { type: "director", kind: "zoom-hint", v: 6, label: "button", data: { rect: { x: 600, y: 400, width: 200, height: 80 }, hold: 2 } }];
  const camera = [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }, { t: 1, zoom: 1, x: 0.5, y: 0.5 }, { t: 2, zoom: 1.6, x: 0.65, y: 0.4 }];
  const found = croppedWindows({ events: ev, duration: 8, output, camera });
  expect(found.length).toBe(1);
  expect(found[0].window).toBe("Assistant");
  expect(found[0].side).toBe("left");
  expect(found[0].from).toBeGreaterThan(1);
  expect(found[0].to).toBe(6); // the zoom-hint from 6 s is a deliberate close-up
  expect(croppedWindows({ events: ev, duration: 8, output, camera: [{ t: 0, zoom: 1, x: 0.5, y: 0.5 }] })).toEqual([]);
});

test("an establishing shot starts wide; unknown windows and missing geometry are reported", () => {
  const est = planCamera({ events, clipIn: 1, duration: 2, output, match: "App Center", within: { x: 0, y: 0, width: 0.5, height: 0.5 }, establish: 0.8 });
  expect(est.keys[0]).toMatchObject({ t: 0, zoom: 1, x: 0.5, y: 0.5 });
  expect(est.keys[1]).toMatchObject({ t: 0.8, zoom: 1 }); // held wide while the viewer takes it in
  expect(est.keys[2].t).toBe(1.6);
  expect(est.keys[2].zoom).toBeGreaterThan(1);
  expect(planCamera({ events, clipIn: 1, duration: 2, output, match: "Terminal" }).problems[0]).toContain('no window matching "Terminal"');
  expect(planCamera({ events, clipIn: 1, duration: 2, output: null }).problems).toEqual(["the take has no output geometry"]);
});

test("pacing: zoom stops at 1.8x by default and nothing moves before the shot has settled", () => {
  expect(frameRect({ x: 0, y: 0, width: 100, height: 60 }, output).zoom).toBe(1.8);
  // the window maximizes 0.3 s into the clip: the camera holds until 0.8 s, then takes its time
  const { keys } = planCamera({ events, clipIn: 3.53, duration: 3, output, match: "App Center", within: { x: 0, y: 0, width: 1, height: 0.55 }, fit: "cover" });
  const firstMove = keys.findIndex((k, i) => i > 0 && (k.zoom !== keys[0].zoom || k.y !== keys[0].y));
  expect(keys[firstMove - 1].t).toBeGreaterThanOrEqual(0.8);
  expect(keys[firstMove].t - keys[firstMove - 1].t).toBeGreaterThanOrEqual(0.4 - 1e-9);
});

test("with no window open, within frames that part of the screen (a presenter on an empty desktop)", () => {
  const empty = [{ type: "windows", v: 0, views: [] }];
  const { shots } = planCamera({ events: empty, duration: 6, output, within: { x: 0.3, y: 0.3, width: 0.4, height: 0.6 } });
  expect(shots[0].why).toBe("screen (part)");
  expect(shots[0].zoom).toBeCloseTo(1 / 0.7, 2); // 0.6 of the height + padding
  expect(planCamera({ events: empty, duration: 6, output }).shots[0].zoom).toBe(1);
});
