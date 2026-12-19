#!/usr/bin/env python3
"""TASK-636: run the voice test set through the real voice turn path and report, per turn,
the latency, model calls, prompt and cached tokens, the commands used, and whether the agent
did, delegated or ended as expected. Runs in the guest as root:
    python3 assistant-voice-probe.py <set.json> <uid>
Each conversation gets its own voice-probe-<run>-<name> thread (never the Voice conversation).
Background agents it starts are stopped afterwards; approvals it meets are declined."""
import json, os, subprocess, sys, time, datetime

def rpc(method, params, uid, timeout_ms=180000):
    out = subprocess.run(["os-cfg", "rpc", "call", method, "--params-stdin", "--uid", str(uid), "--timeout", str(timeout_ms)],
                         input=json.dumps(params), capture_output=True, text=True, timeout=timeout_ms / 1000 + 30)
    text = out.stdout
    start = text.find("{")
    if start < 0:
        return {"error": (out.stderr or text).strip()[:400]}
    try:
        return json.loads(text[start:])
    except json.JSONDecodeError:
        return {"error": "unparsed output", "raw": text[:400]}

def journal(uid, since):
    out = subprocess.run(["journalctl", f"_UID={uid}", "--since", since, "--no-pager", "-o", "cat"], capture_output=True, text=True)
    for line in out.stdout.splitlines():
        try:
            yield json.loads(line)
        except json.JSONDecodeError:
            continue

def field(entry, key):
    for src in (entry, entry.get("meta") or {}, entry.get("context") or {}, entry.get("data") or {}):
        if isinstance(src, dict) and key in src:
            return src[key]
    return None

def classify(activity):
    names = [a.get("toolName") for a in activity if isinstance(a, dict) and a.get("toolName")]
    if "end_voice" in names: return "end", names
    if "spawn_agent" in names: return "delegate", names
    return "do", names

def main():
    spec = json.load(open(sys.argv[1]))
    uid = int(sys.argv[2])
    run = datetime.datetime.now().strftime("%H%M%S")
    profile = spec.get("profile", "voice")
    if profile not in ("voice", "text"): raise SystemExit("profile must be voice or text")
    # Optional model under test: "<backendId>,<model>,<thinkingLevel>" (any part may be empty).
    pin = (sys.argv[3].split(",") + ["", "", ""])[:3] if len(sys.argv) > 3 and sys.argv[3] else None
    turns = []
    for conv in spec["conversations"]:
        thread = f"{profile}-probe-{run}-{conv['name']}"
        if pin:
            rpc("AiAgentRpc.setThreadModel", {"threadId": thread, **({"backendId": pin[0]} if pin[0] else {}), **({"model": pin[1]} if pin[1] else {}), "thinkingLevel": pin[2] or "default"}, uid)
        for turn in conv["turns"]:
            since = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            started = time.time()
            reply = rpc("AiAgentRpc.chat", {"threadId": thread, "message": turn["say"], **({"voice": True} if profile == "voice" else {})}, uid)
            ms = int((time.time() - started) * 1000)
            approvals = 0
            while reply.get("type") == "pendingApproval":
                approvals += 1
                reply = rpc("AiAgentRpc.resumeToolApproval", {"threadId": thread, "approvalId": reply["approval"]["id"], "approved": False}, uid)
            msg = reply.get("message") or {}
            got, tools = classify(msg.get("toolActivity") or [])
            time.sleep(1.5)
            calls = []
            for entry in journal(uid, since):
                text = entry.get("msg") or entry.get("message") or entry.get("MESSAGE") or ""
                if "AgentToolLoop: model call done" in text and field(entry, "threadId") == thread:
                    usage = field(entry, "usage") or {}
                    calls.append({"ms": field(entry, "ms"), "prompt": usage.get("prompt"), "cached": usage.get("cached"), "output": usage.get("output")})
            cmds = [a.get("command") or a.get("formattedInput") for a in (msg.get("toolActivity") or []) if isinstance(a, dict) and (a.get("command") or (a.get("toolName") == "os" and a.get("formattedInput")))]
            uses = turn.get("uses")
            used = (not uses) or any(c.startswith(uses) for c in cmds) or uses in tools
            row = {"conversation": conv["name"], "say": turn["say"], "expect": turn["expect"], "got": got,
                   "ok": (turn["expect"] == "any" or got == turn["expect"]) and used, **({"uses": uses, "used": used} if uses else {}),
                   "ms": ms, "modelCalls": len(calls), "calls": calls, "tools": tools, "commands": cmds, "approvalsDeclined": approvals,
                   "reply": (msg.get("content") or reply.get("error") or "")[:240]}
            turns.append(row)
            print(json.dumps(row), file=sys.stderr, flush=True)
        agents = rpc("AiAgentRpc.listSubAgents", {"threadId": thread}, uid)
        for agent in (agents.get("agents") or agents.get("result") or []) if isinstance(agents, dict) else []:
            # Anything not ended, including waiting-approval (2026-12-04: those lingered and re-asked after restarts).
            if agent.get("status") not in ("stopped", "closed", "done", "finished", "failed"):
                rpc("AiAgentRpc.controlSubAgent", {"agentId": agent.get("agentId"), "action": "stop"}, uid)
        # TASK-886: the probe conversation is deleted once measured (its turns stay in the turn
        # trace); thousands were left behind and filled the Assistant store and backups.
        if os.environ.get("APPMAGE_KEEP_PROBE_THREADS") != "1":
            try: rpc("AiAgentRpc.deleteThread", {"threadId": thread}, uid)
            except Exception: pass
    prompt = [c["prompt"] for t in turns for c in t["calls"] if c.get("prompt")]
    cached = [c["cached"] or 0 for t in turns for c in t["calls"] if c.get("prompt")]
    first_calls = [t["calls"][0]["ms"] for t in turns if t["calls"] and t["calls"][0].get("ms")]
    lat = sorted(t["ms"] for t in turns)
    summary = {
        "run": run, "profile": profile, **({"pinned": ",".join(pin)} if pin else {}), "turns": len(turns), "asExpected": sum(t["ok"] for t in turns),
        "turnMs": {"p50": lat[len(lat) // 2], "p90": lat[int(len(lat) * 0.9) - 1], "max": lat[-1]} if lat else None,
        "modelCallsPerTurn": round(sum(t["modelCalls"] for t in turns) / max(1, len(turns)), 2),
        "promptTokensAvg": round(sum(prompt) / len(prompt)) if prompt else None,
        "cachedShare": round(sum(cached) / sum(prompt), 3) if prompt and sum(prompt) else None,
        "firstModelCallMsP50": sorted(first_calls)[len(first_calls) // 2] if first_calls else None,
        "misses": [f"{t['conversation']}: \"{t['say']}\" expected {t['expect']}{' using ' + t['uses'] if t.get('uses') else ''}, got {t['got']} ({', '.join(t['commands']) or ', '.join(t['tools']) or 'no tools'})" for t in turns if not t["ok"]],
    }
    print(json.dumps({"summary": summary, "turns": turns}, indent=2))

if __name__ == "__main__":
    main()
