#!/usr/bin/env python3
"""What root downloads and then installs, merges, mounts or boots is verified by the one verifier.

Reads every program and module in mkosi.extra/usr/lib/appmage. A function that fetches something or
activates an image must either call ``signed_artifacts.verify`` (an app package: ``verify_package``) itself or carry one of these comments:

    # verified-by: <where the hash or signature check happens>
    # unsigned-download: <why nothing fetched here is ever run, merged or installed by root>

A shell script carries the comment within the three lines above the command. Runs in the build, in
``just sync`` and in ``scripts/test-all.sh``. Rule: release-engineering.md, "What the client checks".
"""
import ast
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = ROOT / "mkosi.extra/usr/lib/appmage"
FETCH_CALLS = {"urlopen", "HTTPConnection", "HTTPSConnection", "download_resumable", "_download", "urlretrieve",
               "mount_fd", "publish_store_image"}  # activation of an app image or of desktop content
PROGRAMS = re.compile(r"^(?:/\S*/)?(curl|wget|desync|systemd-sysext|systemd-sysupdate)$")
SHELL_USE = re.compile(r"(?:^|[\s;|&(])(?:/\S*/)?(curl|wget|desync|systemd-sysext|systemd-sysupdate)\s")
REASON = re.compile(r"#\s*(?:verified-by|unsigned-download):\s*\S.{9,}")


def called(node):
    return node.func.attr if isinstance(node.func, ast.Attribute) else getattr(node.func, "id", "")


def is_verify(node):
    return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("verify", "verify_package")
            and isinstance(node.func.value, ast.Name) and node.func.value.id == "signed_artifacts")


def uses(node, constants):
    """The fetch or activation this node makes, or None. A program is named first in an argument list."""
    if isinstance(node, ast.Call) and called(node) in FETCH_CALLS:
        return called(node)
    if isinstance(node, (ast.List, ast.Tuple)) and node.elts:
        for item in node.elts[:1] + [e for e in node.elts[1:] if isinstance(e, ast.Constant)
                                     and str(e.value).startswith("/")]:
            value = constants.get(item.id) if isinstance(item, ast.Name) else getattr(item, "value", None)
            found = PROGRAMS.match(value) if isinstance(value, str) else None
            if found:
                return found.group(1)
    return None


def python_problems(text, name):
    tree, lines = ast.parse(text), text.splitlines()
    constants = {t.id: n.value.value for n in tree.body if isinstance(n, ast.Assign) and isinstance(n.value, ast.Constant)
                 for t in n.targets if isinstance(t, ast.Name)}
    functions = [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]
    problems = set()
    for node in ast.walk(tree):
        use = uses(node, constants)
        if not use:
            continue
        around = [f for f in functions if f.lineno <= node.lineno <= f.end_lineno]
        if any(is_verify(inner) for f in around for inner in ast.walk(f)):
            continue
        body = [line for f in around for line in lines[f.lineno - 1:f.end_lineno]] or lines[max(0, node.lineno - 4):node.lineno]
        if any(REASON.search(line) for line in body):
            continue
        where = max(around, key=lambda f: f.lineno).name if around else "the module"
        problems.add(f"{name}:{node.lineno}: {where} uses {use} without signed_artifacts.verify or a reason")
    return sorted(problems)


def shell_problems(text, name):
    lines = text.splitlines()
    return [f"{name}:{number}: {SHELL_USE.search(line).group(1)} without a reason in the three lines above"
            for number, line in enumerate(lines, 1)
            if not line.lstrip().startswith("#") and SHELL_USE.search(line)
            and not any(REASON.search(above) for above in lines[max(0, number - 4):number])]


def check(source=SOURCE):
    problems = []
    for path in sorted(p for p in source.rglob("*") if p.is_file() and "__pycache__" not in p.parts):
        try:
            text = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        first, name = text.split("\n", 1)[0], str(path.relative_to(source))
        if path.suffix == ".py" or "python" in first:
            problems += python_problems(text, name)
        elif first.startswith("#!") and "sh" in first:
            problems += shell_problems(text, name)
    return problems


if __name__ == "__main__":
    found = check()
    for problem in found:
        sys.stderr.write(f"{problem}\n")
    if found:
        sys.stderr.write("Root downloads: see release-engineering.md, \"What the client checks\".\n")
        sys.exit(1)
    sys.stdout.write("Root downloads: every one is verified or says why it need not be.\n")
