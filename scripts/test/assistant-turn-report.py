#!/usr/bin/env python3
"""TASK-636: report on the Assistant's real turns from its turn trace (AgentTurnTrace).

Runs on the instance:
    python3 assistant-turn-report.py <uid> [--since 2h] [--profile voice|text|background|phone]
                                     [--slow-ms 4000] [--thread <prefix>] [--probes] [--json]

Lists the turns worth fixing: failed steps (refused, invalid args, unknown commands), slow turns
(over --slow-ms), many model calls, unused hints, and errors; then a summary per profile. Probe
threads (voice-probe-*, text-probe-*) are left out unless --probes is given.
"""
import argparse, datetime, json, os, pwd, re, subprocess, sys

def since_cutoff(text):
    if not text: return None
    m = re.fullmatch(r"(\d+)([mhd])", text)
    if not m: raise SystemExit("--since takes e.g. 30m, 2h or 3d")
    delta = {"m": "minutes", "h": "hours", "d": "days"}[m.group(2)]
    return datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(**{delta: int(m.group(1))})

def config_home(uid):
    """The account's XDG_CONFIG_HOME from the one resolver (appmage-user-dirs; user-home-persistence.md
    section 1b): inside the person's home since 0.3, /var/lib/appmage/users/<uid> for others. Off
    AppMageOS (no resolver) the XDG default."""
    try:
        out = subprocess.run(["/usr/lib/appmage/appmage-user-dirs", str(uid), "--get", "config"],
                             capture_output=True, text=True, timeout=10, check=True).stdout.strip()
        if out: return out
    except (OSError, subprocess.SubprocessError):
        pass
    return os.path.join(pwd.getpwuid(uid).pw_dir, ".config")

def load(uid):
    candidates = [os.path.join(config_home(uid), "desktop-config", "agent", "turn-trace.jsonl")]
    base = next((c for c in candidates if os.path.exists(c) or os.path.exists(c + ".1")), candidates[0])
    rows = []
    for path in (base + ".1", base):
        if not os.path.exists(path): continue
        with open(path, encoding="utf-8") as f:
            for line in f:
                try: rows.append(json.loads(line))
                except ValueError: pass
    return rows, base

def pct(values, p):
    values = sorted(v for v in values if v is not None)
    return values[min(len(values) - 1, int(len(values) * p))] if values else None

def problems(t, slow_ms):
    out = []
    for s in t.get("steps", []):
        if s.get("code") or s.get("outcome") == "refused":
            out.append(f"{s.get('cmd') or s.get('tool')}: {s.get('code') or 'refused'}")
    if t.get("error"): out.append(f"error: {t['error'][:120]}")
    if slow_ms and (t.get("ms") or 0) > slow_ms: out.append(f"slow {t['ms']} ms")
    if len(t.get("modelCalls", [])) >= 4: out.append(f"{len(t['modelCalls'])} model calls")
    used = {s.get("cmd", "").split(" --")[0] for s in t.get("steps", []) if s.get("cmd")}
    if t.get("hints") and used and not any(any(u.startswith(h) for u in used) for h in t["hints"]):
        out.append(f"hints unused ({', '.join(t['hints'])})")
    return out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("uid", type=int)
    ap.add_argument("--since", default="24h")
    ap.add_argument("--profile")
    ap.add_argument("--slow-ms", type=int, default=4000)
    ap.add_argument("--thread")
    ap.add_argument("--probes", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    rows, path = load(a.uid)
    if not rows:
        print(f"No turn trace at {path}. It records when the setting turnTrace is on, or auto on a development image.")
        return
    cutoff = since_cutoff(a.since)
    def keep(t):
        if cutoff and datetime.datetime.fromisoformat(t["at"].replace("Z", "+00:00")) < cutoff: return False
        if a.profile and t.get("profile") != a.profile: return False
        if a.thread and not str(t.get("threadId", "")).startswith(a.thread): return False
        if not a.probes and re.match(r"^(voice|text)-probe-", str(t.get("threadId", ""))): return False
        return True
    turns = [t for t in rows if keep(t)]
    flagged = [(t, problems(t, a.slow_ms)) for t in turns]
    flagged = [(t, p) for t, p in flagged if p]
    summary = {}
    for t in turns:
        s = summary.setdefault(t.get("profile") or "?", {"turns": 0, "ms": [], "first": [], "calls": [], "failedSteps": 0, "delegated": 0, "lookupMs": [], "recallMs": [], "preMs": [], "oneCall": 0, "prompt": [0, 0], "firstPrompt": [0, 0]})
        s["turns"] += 1; s["ms"].append(t.get("ms")); s["first"].append(t.get("firstCallMs")); s["calls"].append(len(t.get("modelCalls", [])))
        s["failedSteps"] += t.get("failedSteps", 0); s["delegated"] += 1 if t.get("delegated") else 0
        s["lookupMs"].append(t.get("lookupMs")); s["recallMs"].append(t.get("recallMs"))
        # TASK-640 speed: setup before the first model call, turns finished from their one change,
        # and how much of each prompt the provider served from its cache (all calls, first calls).
        s["preMs"].append(t.get("preMs")); s["oneCall"] += 1 if t.get("oneCallFinish") else 0
        for i, c in enumerate(t.get("modelCalls", [])):
            if not c.get("prompt"): continue
            for key in (("prompt", "firstPrompt") if i == 0 else ("prompt",)):
                s[key][0] += c["prompt"]; s[key][1] += c.get("cached") or 0
    table = {k: {"turns": v["turns"], "msP50": pct(v["ms"], .5), "msP90": pct(v["ms"], .9), "firstCallMsP50": pct(v["first"], .5),
                 "modelCallsAvg": round(sum(v["calls"]) / max(1, v["turns"]), 2), "failedSteps": v["failedSteps"], "delegated": v["delegated"],
                 "hintLookupMsP90": pct(v["lookupMs"], .9), "recallMsP90": pct(v["recallMs"], .9),
                 "preMsP50": pct(v["preMs"], .5), "oneCallFinish": v["oneCall"],
                 "cachedShare": round(v["prompt"][1] / v["prompt"][0], 3) if v["prompt"][0] else None,
                 "firstCallCachedShare": round(v["firstPrompt"][1] / v["firstPrompt"][0], 3) if v["firstPrompt"][0] else None} for k, v in summary.items()}
    if a.json:
        print(json.dumps({"summary": table, "flagged": [{"turn": t, "problems": p} for t, p in flagged]}, indent=2))
        return
    print(f"{len(turns)} turns since {a.since} ({len(flagged)} worth a look)\n")
    for t, p in flagged:
        steps = " > ".join(f"{s.get('cmd') or s.get('tool')}{'!' + s['code'] if s.get('code') else ''}" for s in t.get("steps", [])) or "no steps"
        print(f"{t['at'][:19]}  {t.get('profile') or '?':10} {t.get('ms', 0):>6} ms  {len(t.get('modelCalls', []))} calls  {t.get('threadId')}")
        print(f"  said:   {t.get('said', '')[:140]}")
        if t.get("hints"): print(f"  hints:  {', '.join(t['hints'])}")
        print(f"  steps:  {steps}")
        print(f"  reply:  {t.get('reply', '')[:140]}")
        print(f"  why:    {'; '.join(p)}\n")
    print(json.dumps(table, indent=2))

if __name__ == "__main__":
    main()
