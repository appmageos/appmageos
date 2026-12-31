#!/usr/bin/env python3
"""Prints detection per held-out set and false accepts per hour at each cutoff.
usage: report.py <clips.json> <fa.json>"""
import collections
import json
import sys

clips, long = json.load(open(sys.argv[1])), json.load(open(sys.argv[2]))
cuts = [float(c) for c in long[0]["detections"]]
sets = sorted({r["set"] for r in clips})
print("cutoff " + " ".join(f"{s[-18:]:>18}" for s in sets) + "   confusable%  | FA/h " +
      " ".join(f"{r['file'].split('/')[-1][:-4]:>12}" for r in long) + "        all")
for c in [c for c in cuts if round(c * 100) % 5 == 0 or c > 0.96]:
    row = [f"{c:6.2f}"]
    for s in sets:
        pos = [r for r in clips if r["set"] == s and r["expect"]]
        row.append(f"{100 * sum(r['p'] > c for r in pos) / max(1, len(pos)):11.1f} ({len(pos):4})")
    neg = [r for r in clips if not r["expect"]]
    row.append(f"{100 * sum(r['p'] > c for r in neg) / max(1, len(neg)):9.1f}    |     ")
    for r in long:
        row.append(f"{r['detections'][str(c)] / r['hours']:12.2f}")
    row.append(f"{sum(r['detections'][str(c)] for r in long) / sum(r['hours'] for r in long):10.2f}")
    print(" ".join(row))
print("clips per set:", dict(collections.Counter(r["set"] for r in clips)),
      "| hours:", {r["file"].split("/")[-1]: round(r["hours"], 2) for r in long})
worst = collections.Counter(r["text"] for r in clips if not r["expect"] and r["p"] > 0.7)
print("confusables over 0.7:", dict(worst.most_common(10)))
