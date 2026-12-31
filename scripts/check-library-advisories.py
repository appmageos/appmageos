#!/usr/bin/env python3
"""Known security faults in the libraries of our own programs, by OSV (osv.dev): every Cargo.lock, bun.lock and
package-lock.json that is declared to Git.

    check-library-advisories.py [--answers <saved.json>] [--save <file>]

Only names and versions of published libraries are sent, never one of our own packages. Every fault that is not withdrawn
needs a decision in scripts/library-advisory-decisions.json, or this fails: update the library, or record why the fault
doesn't concern us, with a source. A decision names the library, its versions and the lock files it was made for, so
another version or another program that starts to use the library asks again; one that is no longer needed fails too.
Without a usable answer it fails; it never says "nothing found" then.
The packages of the image have their own check, scripts/check-package-advisories.py.
"""
import argparse
import json
import pathlib
import re
import subprocess
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parents[1]
DECISIONS = ROOT / "scripts/library-advisory-decisions.json"
API = "https://api.osv.dev/v1"
BATCH = 500


def cargo_libraries(text):
    return {("crates.io", p["name"], p["version"]) for p in tomllib.loads(text).get("package", []) if p.get("source", "").startswith("registry+")}


def bun_libraries(text):
    """bun.lock is JSON with trailing commas; each package is ["name@version", registry, ...]."""
    packages = json.loads(re.sub(r",(\s*[}\]])", r"\1", text))["packages"]
    found = set()
    for entry in packages.values():
        name, _, version = entry[0].rpartition("@")
        if re.match(r"\d", version):
            found.add(("npm", name, version))
    return found


def npm_libraries(text):
    found = set()
    for place, entry in json.loads(text)["packages"].items():
        if "node_modules/" in place and not entry.get("link") and entry.get("version") and entry.get("resolved", "https://").startswith("https://"):
            found.add(("npm", entry.get("name") or place.rpartition("node_modules/")[2], entry["version"]))
    return found


READERS = {"Cargo.lock": cargo_libraries, "bun.lock": bun_libraries, "package-lock.json": npm_libraries}


def lock_files():
    names = subprocess.run(["git", "ls-files", "-z", "--", *(f"*{name}" for name in READERS)], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    return [name for name in names.split("\0") if pathlib.PurePath(name).name in READERS]


def libraries(names, read):
    """{(ecosystem, name, version): [lock files]}"""
    found = {}
    for lock in sorted(names):
        for library in READERS[pathlib.PurePath(lock).name](read(lock)):
            found.setdefault(library, []).append(lock)
    if not found:
        raise SystemExit("No lock file names a library: this is not a checkout.")
    return found


def ask(path, body=None):
    command = ["curl", "-fsS", "--retry", "3", "-m", "120", f"{API}/{path}"]
    if body is not None:
        command += ["-H", "Content-Type: application/json", "--data-binary", "@-"]
    answer = subprocess.run(command, input=json.dumps(body) if body is not None else None, capture_output=True, text=True, check=False)
    try:
        return json.loads(answer.stdout)
    except ValueError:
        raise SystemExit("The advisories could not be read, so nothing is known about the libraries.") from None


def answers_of(found):
    """{"ecosystem name version": [advisory]}, asked of OSV."""
    order, ids = sorted(found), {}
    for start in range(0, len(order), BATCH):
        part = [{"package": {"ecosystem": e, "name": n}, "version": v} for e, n, v in order[start:start + BATCH]]
        while part:
            results = ask("querybatch", {"queries": part}).get("results", [])
            if len(results) != len(part):
                raise SystemExit("The advisories could not be read, so nothing is known about the libraries.")
            more = []
            for query, result in zip(part, results):
                key = f"{query['package']['ecosystem']} {query['package']['name']} {query['version']}"
                ids.setdefault(key, []).extend(vuln["id"] for vuln in result.get("vulns", []))
                if result.get("next_page_token"):
                    more.append({**query, "page_token": result["next_page_token"]})
            part = more
    details = {name: ask(f"vulns/{name}") for name in sorted({name for names in ids.values() for name in names})}
    return {key: [details[name] for name in names] for key, names in ids.items()}


def faults(found, answers):
    """[(library, advisory id, other ids, severity, summary, lock files)], one line for the same fault under several ids."""
    lines = []
    for library, locks in sorted(found.items()):
        if (key := " ".join(library)) not in answers:
            raise SystemExit(f"There is no answer for {key}, so nothing is known about it.")
        seen = set()
        for entry in sorted(answers[key], key=lambda entry: (not entry["id"].startswith("GHSA-"), entry["id"])):
            names = {entry["id"], *entry.get("aliases", [])}
            if entry.get("withdrawn") or names & seen:
                continue
            seen |= names
            severity = str(entry.get("database_specific", {}).get("severity") or entry.get("database_specific", {}).get("informational") or "unrated").lower()
            summary = entry.get("summary") or entry.get("details", "").split("\n")[0]
            lines.append((library, entry["id"], names, severity, summary, locks))
    return lines


def report(lines, decisions):
    """(text lines, number of problems)"""
    text, problems, used = [], 0, set()
    for (ecosystem, name, version), advisory, names, severity, summary, locks in lines:
        decision = next((d for d in decisions if d.get("why") and d.get("source") and names & set(d["advisories"]) and d["library"] == f"{ecosystem} {name}"
                         and version in d["versions"] and set(locks) <= set(d["locks"])), None)
        if decision:
            used |= {(id(decision), name) for name in names}
        else:
            problems += 1
        text.append(f"{'decided' if decision else 'DECISION NEEDED'}: {ecosystem} {name} {version}, {severity}, {advisory}: {summary} [{', '.join(locks)}]"
                    + (f": {decision['why']}" if decision else ""))
    for decision in decisions:
        for advisory in decision["advisories"]:
            if (id(decision), advisory) not in used:
                problems += 1
                text.append(f"NO LONGER NEEDED: the decision about {decision['library']} {advisory}: take it out")
    return text, problems


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--answers", type=pathlib.Path, help="saved answers instead of asking")
    parser.add_argument("--save", type=pathlib.Path, help="keep the answers")
    args = parser.parse_args()
    locks = lock_files()
    found = libraries(locks, lambda name: (ROOT / name).read_text())
    answers = json.loads(args.answers.read_text()) if args.answers else answers_of(found)
    if args.save:
        args.save.write_text(json.dumps(answers))
    text, problems = report(faults(found, answers), json.loads(DECISIONS.read_text()))
    sys.stdout.write("\n".join([*text, f"{len(found)} libraries in {len(locks)} lock files, {len(text)} lines, {problems} without a needed decision"]) + "\n")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
