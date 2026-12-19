#!/usr/bin/env python3
"""The table of `just desktop-latency`: per action the median and the slowest round, what misses our targets, and where the time went."""
import json, statistics, sys
from desktop_latency import TARGETS, summary


def stations(rows, marks):
    """for panels: input -> request at the server -> page heard of it -> painted -> on the screen, medians in ms"""
    parts = []
    for r in rows:
        near = [m for m in marks if r["at"] - 20 <= m["requestedAt"] <= r["at"] + 2500]
        if near and r.get("reactionMs") is not None: m = near[0]; parts.append((m["requestedAt"] - r["at"], m["receivedAt"] - m["requestedAt"], m["paintedAt"] - m["receivedAt"]))
    return "key→server %d · →page %d · →painted %d" % tuple(round(statistics.median(x)) for x in zip(*parts)) if parts else ""


def main(files):
    for path in files:
        with open(path) as f: rows = [json.loads(line) for line in f if line.strip()]
        print("with an ordinary page in the Browser and a download running" if any(r.get("load") for r in rows) else "with an otherwise empty desktop")
        groups, marks, frames = {}, [r["station"] for r in rows if "station" in r], {}
        for r in rows:
            if "kind" in r: groups.setdefault(r["action"] + (" (app says ready)" if r.get("appReady") else ""), []).append(r)
            if "pageFrames" in r: frames.setdefault(r["action"], []).append(r["pageFrames"]["gap"])
            if "idle20s" in r: print(f"idle: {r['idle20s']['pictures']} pictures in 20 s; processor ms {r['idle20s']['busyMs']}")
        for r in rows:
            a = r.get("animations")
            if a and a["endless"]: print(f"  {r['surface']}: page {'hidden' if a['hidden'] else 'counts as visible'}, {a['endless']} endless animations running ({a['seen']} to be seen, {a['outside']} outside the window, {a['transparent']} transparent): {a['names']}")
            elif "animations" in r and not a: print(f"  {r['surface']}: not readable ({r['why']})")
        print("ms: median / slowest. * misses a target (our proposal: " + "; ".join(f"{k} {v}" for k, v in TARGETS.items()) + ")\n")
        print(f"{'action':44} {'reaction':>13} {'finished':>13} {'longest gap':>13}  where the time went")
        for name, g in groups.items():
            s = summary(g); cell = lambda f: (f"{s[f][0]}/{s[f][1]}" + ("*" if f in s["misses"] else "")) if f in s else "-"; used = {}
            for r in g:
                for k, v in r.get("busyMs", {}).items(): used[k] = used.get(k, 0) + v / len(g)
            extra = "; ".join(x for x in (stations(g, marks) if "open" in name and s["kind"] == "panel" else "", f"page's own gap {round(statistics.median(frames[name]))}/{max(frames[name])}" if name in frames else "", ", ".join(f"{k} {round(v)}" for k, v in sorted(used.items(), key=lambda x: -x[1])[:3]), f"NO REACTION {s['noReaction']}/{s['rounds']}" if s["noReaction"] else "", "screen never rests" if any(r.get("screenNeverRests") for r in g) else "") if x)
            print(f"{name:44} {cell('reactionMs'):>13} {cell('doneMs'):>13} {cell('longestGapMs'):>13}  {extra}")
        for r in rows:
            if "error" in r: print("not measured:", r["action"], "-", r["error"])
if __name__ == "__main__": main(sys.argv[1:])
