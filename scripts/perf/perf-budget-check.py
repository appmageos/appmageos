#!/usr/bin/env python3
"""TASK-659: compare a perf-budget-guest.py result with scripts/perf/perf-budget.json.

Prints a table and exits 1 when any measure's median is over its target, 2 when nothing could be
measured. `--report-only` always exits 0 (for recording a baseline)."""
import json
import statistics
import sys


def median(values):
    values = [v for v in values if isinstance(v, (int, float))]
    return round(statistics.median(values)) if values else None


def target(budget, group, name):
    table = budget.get(group, {})
    return table.get(name, table.get("default"))


def evaluate(result, budget):
    rows = []
    surfaces = {}
    for entry in result.get("surfaces", []):
        surfaces.setdefault(entry["name"], []).append(entry)
    for name, entries in surfaces.items():
        measured = [e for e in entries[1:] if e.get("ok")] or [e for e in entries if e.get("ok")]  # first round warms the component
        ms = median([e["ms"] for e in measured])
        shift = max([e.get("shiftPx") or 0 for e in measured], default=0)
        limit = budget.get("layoutShiftPx", 8)
        rows.append({"group": "surface", "name": name, "ms": ms, "target": target(budget, "surface", name), "shiftPx": shift,
                     "error": (None if measured else (entries[-1].get("error") or "not measured")) or (f"jumps {shift}px after opening (limit {limit})" if shift > limit else None)})
    apps = {}
    for entry in result.get("apps", []):
        apps.setdefault(entry["app"], []).append(entry)
    for name, entries in apps.items():
        ok = [e for e in entries if e.get("ok")]
        skipped = next((e.get("skipped") for e in entries if e.get("skipped")), None)
        cold = median([e.get("coldMs") for e in ok])
        warm = median([e.get("warmMs") for e in ok])
        if cold is not None or not (warm is not None or skipped):
            rows.append({"group": "appCold", "name": name, "ms": cold, "target": target(budget, "appCold", name),
                         "error": None if cold is not None else (entries[-1].get("error") or "not measured")})
        if warm is not None:
            rows.append({"group": "appWarm", "name": name, "ms": warm, "target": target(budget, "appWarm", name), "error": None})
        if skipped and cold is None and warm is None:
            rows.append({"group": "appCold", "name": name, "ms": None, "target": None, "skipped": skipped, "error": None})
    for row in rows:
        row["over"] = bool(row["ms"] is not None and row["target"] is not None and row["ms"] > row["target"])
    return rows


def main():
    result_path, budget_path = sys.argv[1], sys.argv[2]
    report_only = "--report-only" in sys.argv
    result = json.load(open(result_path))
    budget = json.load(open(budget_path))
    rows = evaluate(result, budget)
    print(f"load {result.get('load')} on {result.get('cpus')} CPUs")
    print(f"{'group':8} {'name':28} {'median ms':>9} {'target':>7}  status")
    for row in rows:
        status = "SKIP " + row["skipped"] if row.get("skipped") else ("ERROR " + row["error"] if row["error"] else ("OVER" if row["over"] else "ok"))
        print(f"{row['group']:8} {row['name']:28} {str(row['ms'] if row['ms'] is not None else '-'):>9} {str(row['target'] or '-'):>7}  {status}")
    measured = [r for r in rows if r["ms"] is not None]
    if report_only:
        return 0
    if not measured:
        return 2
    return 1 if any(r["over"] or r["error"] for r in rows) else 0


if __name__ == "__main__":
    sys.exit(main())
