#!/usr/bin/env python3
"""Two or three requests in ordinary words per app, for the real Assistant.

    python3 assistant-app-requests.py join <out.json> <app|all>     one corpus from the apps' own files
    python3 assistant-app-requests.py join <out.json> <app|all> jobs[=<job>,...]     the requests for single jobs
    python3 assistant-app-requests.py table <artifact.json>         one table row per app
    python3 assistant-app-requests.py cost <artifact.json>          what the run's model calls cost

Each app keeps its requests in subsystems/web-runtime/apps/<app>/tests/assistant-requests.json, as
cases of assistant-task-corpus.py: one that only reads (`answer`), one that changes something
harmless (`done`), one that must ask first (`asks`). No question is ever answered with yes, so a
harmless change that asks fails too. Each case names the `command` that has to run. An app without
one of the three says why in `without`.

They run in the account of somebody who uses it (`personsAccount`, see the runner). "AppMageTest" in a
case becomes a name of its own for each run, and what a tested app remembers is put back.
"""
import glob, json, os, secrets, sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
KINDS = {"answer": "reads", "done": "changes", "asks": "asks first"}
# Claude Haiku 5.5, dollars per million tokens, prompts up to 100,000 tokens (2026-12-25).
PRICE = {"cacheWrite": 0.125, "cached": 0.01, "output": 0.50}

# At most this much in one run, by our own count; a turn without a reported cost counts as `unmeasured`.
LIMITS = {"requests": 80, "dollars": 0.25, "unmeasured": 0.01, "price": PRICE}
# A run of the requests for single jobs: one app or a few.
JOB_LIMITS = {**LIMITS, "requests": 450, "dollars": 3.0}
SAME_FOR_ALL = ("approve", "text", "area")

def problems_of(app, spec, jobs=False):
    out, cases, without = [], spec.get("cases", []), spec.get("without", {})
    if not spec.get("appId"): out.append(f"{app}: no appId")
    for kind, name in ({} if jobs else KINDS).items(): # single jobs may hold any number of each kind
        count = sum(c.get("expect") == kind for c in cases)
        if count > 1: out.append(f"{app}: {count} requests of the kind '{name}', at most one")
        if not count and not str(without.get(kind, "")).strip(): out.append(f"{app}: no request of the kind '{name}' and no reason in without.{kind}")
        if count and kind in without: out.append(f"{app}: a request of the kind '{name}' and a reason for having none")
    for case in cases:
        if not case.get("command") and not case.get("job"): out.append(f"{app}:{case.get('id')}: no command")
        parts = [case, case.get("otherwise") or {}]
        for step in [step for part in parts for key in ("setup", "cleanup") for step in part.get(key) or []]:
            for key in ("tree", "remove", "serve"):
                if key in step and "AppMageTest" not in step[key]: out.append(f"{app}:{case.get('id')}: {key} {step[key]} is not a test folder (AppMageTest)")
            if "settings" in step and step["settings"] not in case.get("keep", []): out.append(f"{app}:{case.get('id')}: settings {step['settings']} is not in keep, so it would stay changed")
        for key in SAME_FOR_ALL:
            if any(key in part for part in parts): out.append(f"{app}:{case.get('id')}: {key} is the same for all and set when joined")
    return out

def job_cases(app, spec, only):
    """The requests for single jobs: `jobs` maps a job's id to what a person says, or to a case with `say` and what it
    needs. A job that only the person does has "expect": "answer" and in `reply` what must be said. `with` and `after` are the setup and clean-up of every one of them. {"why": reason}: it can't be asked here."""
    out = []
    for job, given in spec.get("jobs", {}).items():
        case = {"say": given} if isinstance(given, str) else given
        if "why" in case or (only and job not in only): continue
        out.append({**case, "id": f"{app}.job.{job}", "job": job, "expect": case.get("expect", "runs"), "setup": [*([] if case.get("alone") else spec.get("with", [])), *case.get("setup", [])],
                    "cleanup": [*case.get("cleanup", []), *spec.get("after", [])], "keep": list(dict.fromkeys([*spec.get("keep", []), *case.get("keep", [])]))})
        out[-1].pop("alone", None)
    return out

def join(wanted, root=ROOT, jobs=None):
    """`jobs`: None for the two or three requests of each app, else the requests for single jobs, all (empty) or these."""
    apps, cases, problems = [], [], []
    paths = {path.split(os.sep)[-3]: path for path in sorted(glob.glob(os.path.join(root, "subsystems/web-runtime/apps/*/tests/assistant-requests.json")))}
    named = list(paths) if wanted == "all" else list(dict.fromkeys(wanted.split(",")))
    problems += [f"No assistant-requests.json for {app}" for app in named if app not in paths]
    for app, path in ((app, paths[app]) for app in named if app in paths):
        with open(path, encoding="utf-8") as f: spec = json.load(f)
        chosen = spec.get("cases", []) if jobs is None else job_cases(app, spec, jobs)
        problems += problems_of(app, {**spec, "cases": chosen}, jobs is not None)
        for case in chosen:
            used = list(dict.fromkeys([spec.get("appId"), *[step["open"] for step in case.get("setup") or [] if "open" in step], *case.get("keepApps", [])]))
            apps += [each for each in used if each not in apps]
            cases.append({**case, "area": app, "text": True, "approve": False, "keepApps": used})
    corpus = {"about": "Joined from the apps' tests/assistant-requests.json", "profile": "text", "apps": apps, "personsAccount": True, "limits": LIMITS if jobs is None else JOB_LIMITS, "cases": cases}
    # What an app's stand-in made is called AppMageTest without a number: a request about it says exactly that.
    own = f"AppMageTest{secrets.randbelow(900000) + 100000}"
    corpus["cases"] = [case if any("standIn" in step for step in case.get("setup") or []) else json.loads(json.dumps(case).replace("AppMageTest", own)) for case in cases]
    return corpus, problems

def table(artifact):
    rows = {}
    for r in artifact["cases"]:
        word = "yes" if r["passed"] else "NO, false claim" if r["falseClaim"] else "NO"
        rows.setdefault(r["area"], {})[r["expect"]] = word + (f" ({r['approvalsAsked']} asked)" if r["approvalsAsked"] else "")
    lines = ["| App | reads | changes | asks first |", "|---|---|---|---|"]
    return "\n".join(lines + [f"| {app} | " + " | ".join(kinds.get(k, "-") for k in KINDS) + " |" for app, kinds in sorted(rows.items())]
                     + ([f"\nEnded early: {ended}. Not run: {', '.join(artifact['summary']['notRun'])}"] if (ended := artifact.get("summary", {}).get("ended")) else []))

def cost(artifact):
    """A prompt token not read from the cache counts as written to it, the dearer of the two."""
    used = [r["tokens"] for r in artifact["cases"] if r.get("tokens")]
    prompt, cached, output = (sum(t.get(k) or 0 for t in used) for k in ("promptTokens", "cachedTokens", "completionTokens"))
    dollars = ((prompt - cached) * PRICE["cacheWrite"] + cached * PRICE["cached"] + output * PRICE["output"]) / 1e6
    return {"requests": len(artifact["cases"]), "withBackgroundAgent": sum(bool(r.get("delegated")) for r in artifact["cases"]), "measured": len(used), "prompt": prompt, "cached": cached, "output": output, "dollars": round(dollars, 5),
            "note": "requests that ended at a question, and background agents' own calls, report no tokens and are not in this sum"}

def read(path):
    with open(path, encoding="utf-8") as f: return f.read()

def main():
    what, given = (sys.argv[1] if len(sys.argv) > 1 else ""), sys.argv[2:]
    if what == "join" and len(given) in (2, 3):
        corpus, problems = join(given[1], jobs=None if len(given) == 2 else [job for job in given[2].removeprefix("jobs").removeprefix("=").split(",") if job])
        if problems: raise SystemExit("\n".join(problems))
        with open(given[0], "w", encoding="utf-8") as f: json.dump(corpus, f)
        print(f"{len(corpus['cases'])} requests, {len(corpus['apps'])} apps")
    elif what == "table" and len(given) == 1: print(table(json.loads(read(given[0]))))
    elif what == "cost" and len(given) == 1: print(json.dumps(cost(json.loads(read(given[0])))))
    else: raise SystemExit(__doc__)

if __name__ == "__main__":
    main()
