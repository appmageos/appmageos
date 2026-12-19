// Plays the proof plan from a cold cache in a fresh headless Chrome, samples the presented frame every 100 ms, and
// counts blank frames (the video area black) and missing overlays (a title that should be up is not drawn).
// Usage: PLAYWRIGHT_CORE=<playwright-core/index.mjs> SHARP=<sharp/lib/index.js> node run.mjs <old|new> <server url>
// (neither is an app dependency; any local install works). Chrome: CHROME=/usr/bin/google-chrome.
const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const sharp = (await import(process.env.SHARP ?? "sharp")).default;
const engine = process.argv[2] ?? "new";
const base = process.argv[3] ?? "http://127.0.0.1:47831";
const b = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
const ctx = await b.newContext({ viewport: { width: 960, height: 540 } }); // a fresh profile: cold cache
const page = await ctx.newPage();
const errs = [];
page.on("pageerror", e => errs.push(String(e)));
const t0 = Date.now();
await page.goto(`${base}/?engine=${engine}`);
await page.waitForFunction(() => window.loaded, null, { timeout: 120000 });
const loadMs = Date.now() - t0;
const playStart = Date.now();
await page.evaluate(() => { window.playPromise = window.engine.play(); });
await page.waitForFunction(() => window.engine.clock.playing, null, { timeout: 180000 });
const playMs = Date.now() - playStart;
const titles = [[3, 3], [12, 3], [20.5, 3], [29, 3]];
let samples = 0, blank = 0, missingOverlay = 0;
const blanks = [], missing = [];
const started = Date.now();
// jumps a person makes: forward into a part not loaded yet while playing, and back while paused
const jumps = [{ at: 7, to: 27.2 }, { at: 31, to: 10.4, paused: true }];
const done = new Set();
for (;;) {
  const now = await page.evaluate(() => window.engine.clock.time());
  for (const [k, j] of jumps.entries()) if (!done.has(k) && now >= j.at && (k === 0 || done.has(k - 1))) {
    done.add(k);
    if (j.paused) {
      await page.evaluate(to => { window.engine.pause(); window.engine.seek(to, { settle: false }); }, j.to);
      for (let n = 0; n < 15; n++) { await sample(true); await new Promise(r => setTimeout(r, 100)); }
      await page.evaluate(() => window.engine.play());
    } else await page.evaluate(to => window.engine.seek(to, { settle: false }), j.to);
  }
  const tick = Date.now();
  const end = await sample(false);
  if (end) break;
  const wait = 100 - (Date.now() - tick);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}
await b.close();

async function sample(pausedPhase) {
  const before = await page.evaluate(() => window.engine.t);
  const png = await page.screenshot({ type: "png" });
  const after = await page.evaluate(() => ({ t: window.engine.t, playing: window.engine.clock.playing, s: window.engine.state() }));
  const { data, info } = await sharp(png).resize(96, 54, { kernel: "nearest" }).raw().toBuffer({ resolveWithObject: true });
  let sum = 0, sum2 = 0, n = 0;
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    if (x > 70 && y < 10) continue; // the overlay's corner
    const i = (y * info.width + x) * info.channels;
    const l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    sum += l; sum2 += l * l; n++;
  }
  const mean = sum / n, sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
  samples++;
  if (mean < 12 && sd < 8) { blank++; blanks.push(Math.round(after.t * 100) / 100); }
  // the title box sits at (750..930, 20..80) in the 960x540 frame: sample its middle at 1/10 scale
  const i = (3 * info.width + 77) * info.channels;
  const magenta = data[i] > 150 && data[i + 2] > 150 && data[i + 1] < 80; // the title box, at any of its opacities
  const lo = Math.min(before, after.t), hi = Math.max(before, after.t);
  const should = titles.some(([at, d]) => lo >= at + 0.2 && hi <= at + d - 0.2);
  const shouldNot = titles.every(([at, d]) => hi < at - 0.2 || lo > at + d + 0.2);
  if (should && !magenta) { missingOverlay++; missing.push(Math.round(after.t * 100) / 100); }
  if (!pausedPhase && done.size === jumps.length && (!after.playing || after.t >= 35.9) || Date.now() - started > 150000) {
    const s = after.s;
    console.log(JSON.stringify({ engine, loadMs, playMs, samples, blank, blanks: blanks.slice(0, 30), missingOverlay, missing: missing.slice(0, 30), finalT: after.t, wallMs: Date.now() - started,
      stalls: s.stalls ?? null, stallLog: s.stallLog ?? null, waitMs: s.waitMs ?? null, blankLayers: s.blankLayers ?? null, preparing: s.preparing ?? null, dropped: s.droppedFrames, errs }));
    if (blank || missingOverlay) process.exitCode = 1; // the old engine is expected to fail here; the new one must not
    return true;
  }
  return false;
}
