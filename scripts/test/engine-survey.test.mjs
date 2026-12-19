// What counts as a finding in the engine survey (owner's pass mark), and that every survey page is a whole page.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const perf = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../perf");
function python(code, input) {
  const run = spawnSync("python3", ["-B", "-c", `import importlib.util, json, sys
sys.path.insert(0, ${JSON.stringify(perf)})
import engine_survey_pages as pages
def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ${JSON.stringify(perf)} + "/" + file); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); return m
report, guest = load("report", "engine-survey-report.py"), load("guest", "engine-survey-guest.py")
rows = json.load(sys.stdin)
print(json.dumps(${code}))`], { input: JSON.stringify(input), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const row = (engine, over = {}) => ({ page: "blur", engine, limitMB: 4000, highestMB: 1000, longestStopMs: 20, peakMB: 100, restMB: 80, leftMB: 5, firstPictureMs: 100, running: { gpuPercent: 10 }, resting: { perSecond: 1 }, scrolling: { pageLongestGapMs: 17 }, ...over });
const found = (rows) => python("[[f[2], f[3]] for f in report.findings(rows)]", rows);

test("a stop over half a second is a blocker and over a quarter a finding, even in one run of three", () => {
  assert.deepEqual(found([row("installed"), row("installed", { longestStopMs: 900 }), row("installed")]), [["installed", "BLOCKER: screen and pointer stood still for 900 ms"]]);
  assert.deepEqual(found([row("installed", { longestStopMs: 300 })]), [["installed", "screen and pointer stood still for 300 ms"]]);
});
test("being worse than Chromium is no finding by itself", () => {
  assert.deepEqual(found([row("chromium"), row("installed", { peakMB: 900, restMB: 700, firstPictureMs: 800, running: { gpuPercent: 80 } })]), []);
});
test("memory that stays, full memory, late pictures and idle drawing are findings", () => {
  assert.match(found([row("installed", { leftMB: 400 })])[0][1], /did not come back/u);
  assert.match(found([row("installed", { highestMB: 3900 })])[0][1], /filled graphics memory/u);
  assert.match(found([row("installed", { firstPictureMs: 1500 })])[0][1], /first picture only after/u);
  assert.match(found([row("installed", { resting: { perSecond: 60 } })])[0][1], /while nothing moves/u);
  assert.deepEqual(found([row("installed", { page: "blur-large-moving", resting: { perSecond: 60 } })]), []);
});
test("a page the engine could not finish is a blocker and keeps its measured stop", () => {
  assert.deepEqual(found([row("installed", { error: "the browser ended by itself", longestStopMs: 3000 })]).map((f) => f[1].slice(0, 7)), ["BLOCKER", "BLOCKER"]);
});
test("stops are counted only while the pointer moves, and include the time up to the end", () => {
  assert.deepEqual(python("guest.stops(rows, [(0, 1), (5, 6)])", [0.1, 0.2, 0.9, 3, 5.1, 5.2]), { longestStopMs: 800, stopsOver250Ms: 2 });
});
test("every page is complete HTML with balanced braces in its style", () => {
  const all = python("{n: pages.document(n) for n in pages.PAGES}", []);
  assert.ok(Object.keys(all).length > 55 && all.control);
  for (const [name, html] of Object.entries(all)) {
    const css = html.match(/<style>([\s\S]*?)<\/style>/u)[1];
    assert.equal(css.split("{").length, css.split("}").length, name);
    assert.ok(html.startsWith("<!doctype html>") && html.includes(`<title>survey ${name}</title>`), name);
  }
});
test("the steepest growth is the most memory added within the span, also after memory was given back", () => {
  assert.equal(python("guest.steepest([tuple(r) for r in rows], 0.25)", [[0, 100], [0.1, 200], [0.2, 50], [0.3, 400], [0.9, 600]]), 350);
});
test("an engine name says which samples and whether hidden pages give memory back", () => {
  const env = (name) => python(`{k: v for k, v in guest.engine("${name}")[2].items() if k.startswith("WEBKIT_") and k != "WEBKIT_INSPECTOR_HTTP_SERVER"}`, []);
  assert.deepEqual(env("installed"), {});
  assert.deepEqual(env("installed-msaa0"), { WEBKIT_SKIA_MSAA_SAMPLE_COUNT: "0" });
  assert.deepEqual(env("installed-release"), { WEBKIT_RELEASE_HIDDEN_PAGE_MEMORY: "1" });
  assert.deepEqual(env("installed-msaa8-release"), { WEBKIT_SKIA_MSAA_SAMPLE_COUNT: "8", WEBKIT_RELEASE_HIDDEN_PAGE_MEMORY: "1" });
});
