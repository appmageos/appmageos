#!/usr/bin/env python3
"""Findings from engine-survey results, by what a person can feel (owner's pass mark, 2026-12-17).

First: no page may stop the desktop or the pointer (over 0.25 s without a new picture while the pointer moves is a finding,
over 0.5 s a blocker). Then: nothing draws while nothing moves, memory comes back. Then: pages open and scroll without a
visible wait. Chromium is in the table for comparison only; being slower than it is no finding."""
import json, re, statistics, sys
REFERENCE = "chromium"
MOVING = re.compile(r"moving|shimmer|pulsing|strong|canvas-2d|webgl|video|3d|hog|idle-loop")  # survey pages that draw on purpose
METRICS = {
    "stop": ("longestStopMs",), "first picture": ("firstPictureMs",), "stutter": ("scrolling", "pageLongestGapMs"), "peak": ("peakMB",), "rest": ("restMB",), "left": ("leftMB",),
    "GPU": ("running", "gpuPercent"), "GPU at rest": ("resting", "gpuPercent"), "CPU": ("running", "cpuPercent"), "pictures at rest": ("resting", "perSecond"), "full": ("fullPercent",),
}
# (order, metric, from which value on, wording)
RULES = [
    (0, "stop", 500, "BLOCKER: screen and pointer stood still for {:.0f} ms"), (1, "stop", 250, "screen and pointer stood still for {:.0f} ms"),
    (2, "full", 90, "filled graphics memory to {:.0f} %"), (3, "left", 150, "{:.0f} MB did not come back after leaving"),
    (4, "pictures at rest", 5, "draws {:.0f} pictures a second while nothing moves"), (5, "first picture", 1000, "first picture only after {:.0f} ms"), (6, "stutter", 120, "scrolling stuck for {:.0f} ms"),
]
def value(row, path):
    for k in path: row = row.get(k) if isinstance(row, dict) else None
    return row
def medians(rows):
    """(page, engine) -> metric -> middle value over the runs; stops use the worst run, since one stop is already felt"""
    seen = {}
    for r in rows:
        if r.get("limitMB") and r.get("highestMB"): r = {**r, "fullPercent": 100 * r["highestMB"] / r["limitMB"]}
        cell = seen.setdefault((r["page"], r["engine"]), {m: [] for m in METRICS})
        for m, path in METRICS.items():
            if (v := value(r, path)) is not None: cell[m].append(v)
    return {k: {m: (max if m in ("stop", "full") else statistics.median)(v) for m, v in c.items() if v} for k, c in seen.items()}
def findings(rows):
    """[(order, page, engine, text)], the most serious first; a page an engine could not finish is always one"""
    out = []
    for key in dict.fromkeys((r["page"], r["engine"]) for r in rows if "error" in r): out.append((0, 0, *key, "BLOCKER: not finished: " + next(r["error"] for r in rows if "error" in r and (r["page"], r["engine"]) == key)))
    for (page, engine), cell in medians(rows).items():
        for m in dict.fromkeys(r[1] for r in RULES):
            hit = next(((order, text) for order, name, limit, text in RULES if name == m and cell.get(m, 0) >= limit), None)
            if hit and not (m == "pictures at rest" and MOVING.search(page)): out.append((hit[0], -cell[m], page, engine, hit[1].format(cell[m])))
    return [(o, *rest) for o, _, *rest in sorted(out)]
def main():
    rows = []
    for p in sys.argv[1:]:
        with open(p) as f: rows += [json.loads(l) for l in f if l.startswith("{")]
    if not rows: sys.exit("engine-survey: no results in these files")
    table = medians(rows); engines = sorted({r["engine"] for r in rows}, key=lambda e: (e == REFERENCE, e)); late = max((r.get("pointerLateMs", 0) for r in rows), default=0)
    print(f"{len(rows)} measurements. Graphics memory in MB: peak / at rest / after leaving")
    if late > 100: print(f"CAUTION: our own pointer paused for up to {late} ms, so stops up to that length may be the tool's")
    for page in dict.fromkeys(r["page"] for r in rows):
        print(page)
        for e in engines:
            c = table.get((page, e), {}); g = lambda m: f"{c[m]:.0f}" if m in c else "-"
            print(f"  {e:<22} longest stop {g('stop'):>5} ms   {g('peak'):>5} /{g('rest'):>5} /{g('left'):>5} MB   first picture {g('first picture'):>5} ms   scroll stuck {g('stutter'):>4} ms   GPU {g('GPU'):>3}%, at rest {g('GPU at rest'):>3}%   CPU {g('CPU'):>3}%")
    found = findings(rows); print(f"\nFindings: {len(found)}")
    for _, page, e, text in found: print(f"  {page:<28} {e:<22} {text}")
if __name__ == "__main__": main()
