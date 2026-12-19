#!/usr/bin/env python3
"""TASK-886: delete the Assistant probe conversations test runs left in an account.

Probe runs (assistant-voice-probe, assistant-task-corpus) now delete each conversation after
checking it. Before that they were kept: 14,531 voice-probe threads on the test laptop's test account
(2026-12-16), each with its own permission file. This removes every thread whose id starts with
a probe prefix through AiAgentRpc.deleteThread (the same path the Assistant's own Delete uses),
never anything else. Usage (in the guest, as root): assistant-probe-cleanup.py <uid> [--dry-run]
"""
import json, subprocess, sys

PREFIXES = ("voice-probe-", "text-probe-")


def rpc(method, params, uid):
    out = subprocess.run(["os-cfg", "rpc", "call", method, "--params-stdin", "--uid", str(uid), "--timeout", "120000"],
                         input=json.dumps(params), capture_output=True, text=True, timeout=180)
    marks = [i for i in (out.stdout.find("{"), out.stdout.find("[")) if i >= 0]
    start = min(marks) if marks else -1
    try:
        return json.loads(out.stdout[start:]) if start >= 0 else None
    except json.JSONDecodeError:
        return None


def main(argv):
    if len(argv) < 2 or not argv[1].isdecimal():
        sys.stderr.write("usage: assistant-probe-cleanup.py <uid> [--dry-run]\n")
        return 2
    uid, dry = int(argv[1]), "--dry-run" in argv
    listed = rpc("AiAgentRpc.listThreads", {}, uid)
    threads = listed if isinstance(listed, list) else (listed or {}).get("threads") or (listed or {}).get("result") or []
    ids = [t.get("threadId") or t.get("id") for t in threads if isinstance(t, dict)]
    probes = [i for i in ids if isinstance(i, str) and i.startswith(PREFIXES)]
    deleted = 0
    if not dry:
        for thread in probes:
            if rpc("AiAgentRpc.deleteThread", {"threadId": thread}, uid) is not None:
                deleted += 1
    sys.stdout.write(json.dumps({"threads": len(ids), "probes": len(probes), "deleted": deleted, "dryRun": dry}) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
