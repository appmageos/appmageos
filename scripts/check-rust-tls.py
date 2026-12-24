#!/usr/bin/env python3
"""Every Rust program that opens a web address can open a secure one.

HTTP and WebSocket client libraries leave TLS out unless a feature asks for it. Such a program builds, passes
its tests against a plain local server, and then fails on every https:// or wss:// address. This check reads each
Cargo.toml and fails when a client library is built without a TLS feature. A library that is used only to answer
connections, or that is handed a connection somebody else secured, turns its client part off (no "connect") or
calls no client function.

Run: python3 scripts/check-rust-tls.py   (image build, `just sync`, scripts/test-all.sh)
"""
import re
import subprocess
import sys
import tomllib
from pathlib import Path

TLS = re.compile(r"(?:^|[-_])(?:tls|rustls|ssl)(?:$|[-_])")
WEBSOCKET_CLIENT = re.compile(r"\b(?:connect_async\w*|client_async\w*|tungstenite::connect|client::connect\w*)\b")

# library -> client: the feature that makes it a client (None: it always is one); default: features it has by
# default; calls: how code uses it as a client, for a library that is also a server.
LIBRARIES = {
    "tokio-tungstenite": {"client": "connect", "default": {"connect", "handshake"}, "calls": WEBSOCKET_CLIENT},
    "async-tungstenite": {"client": None, "default": set(), "calls": WEBSOCKET_CLIENT},
    "tungstenite": {"client": None, "default": {"handshake"}, "calls": re.compile(r"\btungstenite::(?:client::)?connect\w*\s*\(")},
    "reqwest": {"client": None, "default": {"default-tls"}},
    "ureq": {"client": None, "default": {"rustls"}},
    "isahc": {"client": None, "default": {"default-tls"}},
    "attohttpc": {"client": None, "default": {"tls-native"}},
    "minreq": {"client": None, "default": set()},
    "awc": {"client": None, "default": set()},
    "tonic": {"client": "channel", "default": {"channel"}},
}
# hyper has no TLS feature: a client needs one of these beside it.
HYPER_TLS = {"hyper-rustls", "hyper-tls", "tokio-rustls", "tokio-native-tls"}


def dependencies(manifest, workspace):
    """(library, features, uses its default features) of every dependency a build of the program contains."""
    tables = [manifest.get("dependencies", {})]
    tables += [target.get("dependencies", {}) for target in manifest.get("target", {}).values()]
    for table in tables:
        for name, spec in table.items():
            spec = {"version": spec} if isinstance(spec, str) else dict(spec)
            features = set(spec.get("features", []))
            if spec.get("workspace"):
                shared = workspace.get(name, {})
                shared = {"version": shared} if isinstance(shared, str) else shared
                features |= set(shared.get("features", []))
                spec = {**shared, **{key: value for key, value in spec.items() if key != "features"}}
            yield spec.get("package", name), features, spec.get("default-features", True) is not False


def problems_in(manifest, source, workspace=None):
    """What is wrong with one program: its parsed Cargo.toml and its Rust code as one text."""
    found = list(dependencies(manifest, workspace or {}))
    names = {name for name, _, _ in found}
    problems = []
    for name, features, defaults in found:
        if name == "hyper" and features & {"client", "full"} and not names & HYPER_TLS:
            problems.append(f"hyper is built as a client without TLS: add one of {', '.join(sorted(HYPER_TLS))}")
        rule = LIBRARIES.get(name)
        if not rule:
            continue
        on = features | (rule["default"] if defaults else set())
        client = rule["client"] is None or rule["client"] in on
        if client and "calls" in rule:
            client = bool(rule["calls"].search(source))
        if client and not any(TLS.search(feature) for feature in on):
            problems.append(f"{name} opens addresses but is built without TLS: enable its TLS feature")
    return problems


def workspace_of(path, root):
    """The [workspace.dependencies] that a manifest inherits from."""
    for folder in [path.parent, *path.parent.parents]:
        candidate = folder / "Cargo.toml"
        if candidate.is_file():
            shared = tomllib.loads(candidate.read_text()).get("workspace")
            if shared is not None:
                return shared.get("dependencies", {})
        if folder == root:
            break
    return {}


def main():
    root = Path(__file__).resolve().parent.parent
    listed = subprocess.run(["git", "ls-files", "-z", "--", "*Cargo.toml"], cwd=root, check=True, capture_output=True, text=True).stdout
    paths = [root / name for name in listed.split("\0") if name]
    problems, programs = [], 0
    for path in paths:
        manifest = tomllib.loads(path.read_text())
        if "package" not in manifest:
            continue
        programs += 1
        source = "\n".join(file.read_text() for file in sorted((path.parent / "src").rglob("*.rs")))
        problems += [f"  {path.relative_to(root)}: {problem}" for problem in problems_in(manifest, source, workspace_of(path, root))]
    if not programs:
        problems.append("  no Rust program was found")
    if problems:
        print(f"check-rust-tls: {len(problems)} problem(s)", *problems, sep="\n", file=sys.stderr)
        return 1
    print(f"check-rust-tls: ok ({programs} programs)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
