#!/usr/bin/env python3
"""Scores an `appmage-wakeword-server --eval` run (TASK-614).

Usage: scripts/wake-eval-score.py <manifest.json> <eval-output.json>

Per wake phrase: positive clips, correct detections, false rejects (nothing or the
wrong phrase detected). Over all negative clips: false accepts, by text.
"""
import collections
import json
import sys


def main(manifest_path, output_path):
    manifest = json.load(open(manifest_path))
    by_file = {s["file"]: s for s in manifest["samples"]}
    results = json.loads(open(output_path).read().strip().splitlines()[-1])["results"]
    per = collections.defaultdict(lambda: {"clips": 0, "hit": 0, "miss": 0, "wrong": 0})
    false_accepts = collections.Counter()
    negatives = 0
    for r in results:
        sample = by_file[r["file"]]
        expect, detected = r["expect"], r["detected"]
        if expect:
            row = per[expect]
            row["clips"] += 1
            if expect in detected:
                row["hit"] += 1
            elif detected:
                row["wrong"] += 1
            else:
                row["miss"] += 1
        else:
            negatives += 1
            if detected:
                false_accepts[f'{sample.get("text")} -> {",".join(detected)}'] += 1
    print("phrase           clips  detected  false-reject  (wrong phrase)")
    for phrase, row in sorted(per.items()):
        reject = row["miss"] + row["wrong"]
        print(f'{phrase:16} {row["clips"]:5}  {row["hit"]:4} ({row["hit"] / row["clips"]:4.0%})  {reject:4} ({reject / row["clips"]:4.0%})  ({row["wrong"]})')
    total_fa = sum(false_accepts.values())
    print(f"negatives: {negatives} clips, false accepts: {total_fa} ({total_fa / max(negatives, 1):.1%})")
    for text, count in false_accepts.most_common():
        print(f"  {count:3}  {text}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
