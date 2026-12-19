// parity-capture.py grabs the screen only after the settled page has been presented: grim reads the compositor's
// last presented frame, and grabbed straight after the page's own animation frames every capture showed the previous
// sample (test VM 2026-12-11). GTK and WebKit are stood in for, so this runs without a display.
import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const script = path.join(import.meta.dir, "../src/server/render/parity-capture.py");
const driver = path.join(import.meta.dir, "fixtures/parity-capture-frames.py");

test("the screen is grabbed after three newly presented frames, not when the page says it settled", () => {
  const r = spawnSync("python3", [driver, script], { encoding: "utf8" });
  expect(r.status).toBe(0);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  expect(out.afterSeek).toBe(0);         // not straight away (the old capture grabbed here)
  expect(out.afterOneFrame).toBe(0);     // a repeated frame counter is one frame, not two
  expect(out.afterTwoFrames).toBe(0);
  expect(out.afterThreeFrames).toBe(1);  // grim, once
  expect(out.frames).toBe(1);
  expect(out.draws).toBeGreaterThanOrEqual(3); // the clock is kept ticking
});
