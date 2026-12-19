#!/usr/bin/env python3
"""TASK-640: which corpus tasks to run, and the record of past results.

    assistant-corpus-select.py select <corpus.json> <pin> [--all]   -> prints "=id1,id2,..." (or "" for none)
    assistant-corpus-select.py record <corpus.json> <pin> <artifact.json>

A task runs again when it failed last time, or when its fingerprint changed: the task itself,
the model, the core Assistant files (a change there reruns everything), and the catalogue entries
it used last time with their source files. A task that passed and whose fingerprint is unchanged
is skipped once it has passed twice in a row (QUALIFY_STREAK): the cheap model is not
deterministic, so one pass can be luck. "restamp" marks the latest results as current after a change to the CORE list
itself (not to the files). Limit: code behind an RPC (its service) is not part of the fingerprint; after fixing a
service, run the affected tasks by id prefix.

The record lives in .runtime/test-artifacts/assistant-task-corpus-state.json (host only).
"""
import hashlib, json, os, re, sys, time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
STATE = os.path.join(ROOT, ".runtime/test-artifacts/assistant-task-corpus-state.json")
CATALOGUE = os.path.join(ROOT, "project/agent-contracts/generated/catalogue.json")
# A case's "machine" names a role ("laptop": the hardware test laptop). The git-ignored
# .runtime/corpus-machines.txt maps a role to this checkout's instance name, one "role=instance" a line.
MACHINES = os.path.join(ROOT, ".runtime/corpus-machines.txt")

def machine_instance(role):
    try:
        with open(MACHINES) as f:
            for line in f:
                key, _, value = line.split("#", 1)[0].strip().partition("=")
                if key.strip() == role and value.strip(): return value.strip()
    except OSError: pass
    return role
AI = "subsystems/web-runtime/apps/system-ui-server/src/server/ai"
CORE = [f"{AI}/tools/AgentToolLoop.js", f"{AI}/tools/AgentToolRegistry.js", f"{AI}/tools/ClaimCheck.js",
        f"{AI}/tools/AgentProfiles.js", f"{AI}/permissions/PermissionEngine.js", f"{AI}/permissions/PermissionProfiles.js",
        f"{AI}/catalogue/AgentCatalogue.js", "subsystems/web-runtime/apps/system-ui-server/src/server/services/AIAgentService.js",
        f"{AI}/catalogue/AppCommandTarget.js", f"{AI}/commands/CommandRegistry.js", f"{AI}/prompts"]
# The runner (assistant-task-corpus.py) is not in CORE: new check kinds don't change old tasks.
# When a change does alter how existing checks behave, rerun those tasks by id prefix.
PACKS = f"{AI}/commands/packs"
QUALIFY_STREAK = 2

def file_hash(rel):
    path = os.path.join(ROOT, rel)
    h = hashlib.sha256()
    if os.path.isdir(path):
        for base, _, names in sorted(os.walk(path)):
            for name in sorted(names):
                if name.endswith(".transpiled.mjs"): continue
                with open(os.path.join(base, name), "rb") as f: h.update(name.encode() + f.read())
    elif os.path.exists(path):
        with open(path, "rb") as f: h.update(f.read())
    else:
        h.update(b"missing")
    return h.hexdigest()

def load_catalogue():
    doc = json.load(open(CATALOGUE))
    entries = {e["id"]: e for e in doc["entries"]}
    files = {}
    for m in doc["sources"]["rpc"]["methods"]: files[f"rpc:{m['id']}"] = m.get("source")
    for app in doc["sources"]["apps"]["apps"]:
        for c in app.get("commands", []) + app.get("states", []): files[f"app:{app['id']}:{c['id']}"] = c.get("source")
    return entries, files

def used_entries(steps, entries):
    """Catalogue ids behind the recorded steps ("do rpc:X", "files find", "controls set media pause!")."""
    ids = set()
    commands = sorted((i[4:] for i in entries if i.startswith("cmd:")), key=len, reverse=True)
    for step in steps or []:
        step = step.rstrip("!")
        m = re.match(r"^do (\S+)", step)
        if m: ids.add(m.group(1)); continue
        hit = next((c for c in commands if step == c or step.startswith(c + " ")), None)
        if hit: ids.add(f"cmd:{hit}")
    return sorted(ids)

def fingerprint(case, pin, ids, entries, files, core):
    h = hashlib.sha256(json.dumps(case, sort_keys=True).encode())
    h.update(pin.encode()); h.update(core.encode())
    for i in ids:
        h.update(json.dumps(entries.get(i), sort_keys=True).encode())
        source = PACKS if i.startswith("cmd:") else files.get(i)
        # No known source file (settings, guides): the entry itself is the fingerprint. Never hash
        # "" -- that is the whole repository.
        if source: h.update(file_hash(source).encode())
    return h.hexdigest()

def main():
    action, corpus_path, pin = sys.argv[1], sys.argv[2], sys.argv[3]
    # The model, not which machine's account ran it: a VM pass and a hardware pass count the same.
    pin = re.sub(r":acc_[A-Za-z0-9_]+", "", pin)
    cases = {c["id"]: c for c in json.load(open(corpus_path))["cases"]}
    entries, files = load_catalogue()
    missing = [c for c in CORE if not os.path.exists(os.path.join(ROOT, c))]
    if missing: sys.exit(f"core file list is out of date (moved?): {missing}")
    core = hashlib.sha256("".join(file_hash(c) for c in CORE).encode()).hexdigest()
    state = json.load(open(STATE)) if os.path.exists(STATE) else {"cases": {}}
    if action == "select":
        run_all = "--all" in sys.argv
        chosen, reasons = [], {}
        machine = sys.argv[sys.argv.index("--machine") + 1] if "--machine" in sys.argv else None
        for cid, case in cases.items():
            # "machine": a task that needs one machine's hardware or data (the test laptop's Bluetooth,
            # its videos and test VM) runs only there.
            if machine and case.get("machine") is not None and machine_instance(case["machine"]) != machine: continue
            prev = state["cases"].get(cid)
            if run_all or not prev: reasons[cid] = "new" if not prev else "all"
            elif not prev["passed"]: reasons[cid] = "failed"
            elif prev.get("pin") != pin: reasons[cid] = "model"
            elif prev.get("core") != core: reasons[cid] = "core"
            elif prev["fingerprint"] != fingerprint(case, pin, prev.get("entries", []), entries, files, core): reasons[cid] = "changed"
            elif prev.get("streak", 1) < QUALIFY_STREAK: reasons[cid] = "confirm"
            else: continue
            chosen.append(cid)
        counts = {}
        for r in reasons.values(): counts[r] = counts.get(r, 0) + 1
        print(f"selected {len(chosen)} of {len(cases)}: {counts or 'nothing to run'}", file=sys.stderr)
        print(("=" + ",".join(chosen)) if chosen else "")
    elif action == "restamp":
        for cid, prev in state["cases"].items():
            if cid in cases and prev.get("pin") == pin:
                prev["core"] = core; prev["fingerprint"] = fingerprint(cases[cid], pin, prev.get("entries", []), entries, files, core)
        json.dump(state, open(STATE, "w"), indent=1)
    elif action == "record":
        rows = json.load(open(sys.argv[4]))["cases"]
        for row in rows:
            case = cases.get(row["id"])
            if not case: continue
            ids = used_entries(row.get("steps"), entries)
            old = state["cases"].get(row["id"]) or {}
            # Passes in a row on the same model; a fail, a new model or new core code starts again.
            same = old.get("passed") and old.get("pin") == pin and old.get("core") == core
            # The same result recorded again (the recipe records every run; a merged file holds
            # rows already recorded) is not a second pass.
            row_hash = hashlib.sha256(json.dumps(row, sort_keys=True).encode()).hexdigest()[:16]
            if old.get("row") == row_hash: continue
            streak = (old.get("streak", 1) + 1 if same else 1) if row["passed"] else 0
            state["cases"][row["id"]] = {"passed": row["passed"], "falseClaim": row.get("falseClaim", False), "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                        "pin": pin, "core": core, "entries": ids, "streak": streak, "row": row_hash, "fingerprint": fingerprint(case, pin, ids, entries, files, core),
                                        "steps": row.get("steps"), "reply": row.get("reply", "")[:160], "doneMs": row.get("doneMs")}
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        tmp = STATE + ".tmp"
        json.dump(state, open(tmp, "w"), indent=1); os.replace(tmp, STATE)
        total = len(state["cases"]); passed = sum(1 for c in state["cases"].values() if c["passed"])
        qualified = sum(1 for c in state["cases"].values() if c["passed"] and c.get("streak", 1) >= QUALIFY_STREAK)
        print(f"record: {passed}/{total} tasks passing (latest result per task), {qualified} qualified (passed {QUALIFY_STREAK}x in a row)", file=sys.stderr)

if __name__ == "__main__":
    main()
