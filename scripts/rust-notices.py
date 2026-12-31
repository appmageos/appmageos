#!/usr/bin/env python3
"""Licence notices for the Rust crates in our own programs, for /usr/share/licenses/appmage-rust-crates.

    rust-notices.py <output file>     run in the builder container, after the programs are built

The programs are the ones scripts/build-os.sh builds with cargo, so a new one can't be forgotten. Their crates and licence
files come from the sources cargo just built, by the lock file. Fails on a crate without a licence, with one that isn't on
the list below, or without a text: whoever adds such a crate decides first whether we may ship it.
"""
import collections
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
ALLOWED = {"MIT", "MIT-0", "Apache-2.0", "Apache-2.0 WITH LLVM-exception", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "Zlib",
           "BSL-1.0", "Unlicense", "CC0-1.0", "Unicode-3.0"}
TEXT_FILE = re.compile(r"^(licen[sc]e|copying|copyright|notice|unlicense)", re.I)
APACHE = pathlib.Path("/usr/share/licenses/spdx/Apache-2.0.txt")
MIT = """MIT License

Copyright (c) {holders}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation
files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
"""


def programs(build_script):
    return re.findall(r"-w /workspace/(\S+) appmage-shell-builder cargo +build\b", build_script)


def allowed(expression):
    """Whether we may ship under this SPDX expression: one side of an OR is enough, an AND needs both."""
    words = re.findall(r"\(|\)|[^\s()]+", re.sub(r"\s*/\s*", " OR ", expression or ""))
    position = 0

    def either():
        nonlocal position
        value = both()
        while position < len(words) and words[position] == "OR":
            position += 1
            value = both() or value
        return value

    def both():
        nonlocal position
        value = single()
        while position < len(words) and words[position] == "AND":
            position += 1
            value = single() and value
        return value

    def single():
        nonlocal position
        if position >= len(words):
            return False
        word = words[position]
        position += 1
        if word == "(":
            value = either()
            position += 1
            return value
        if words[position:position + 1] == ["WITH"]:
            word = " ".join([word, *words[position:position + 2]])
            position += 2
        return word in ALLOWED

    return either() and position >= len(words)


def linked(metadata):
    """The crates that end up in the program: normal dependencies, not those of its build or tests."""
    crates = {package["id"]: package for package in metadata["packages"]}
    nodes = {node["id"]: node for node in metadata["resolve"]["nodes"]}
    open_ids, seen = [metadata["resolve"]["root"] or metadata["workspace_members"][0]], set()
    while open_ids:
        current = open_ids.pop()
        if current not in seen:
            seen.add(current)
            open_ids += [dep["pkg"] for dep in nodes[current]["deps"] if any(kind["kind"] is None for kind in dep["dep_kinds"])]
    return [crates[each] for each in seen if crates[each]["source"]]


def texts(crate):
    folder = pathlib.Path(crate["manifest_path"]).parent
    files = {path for path in folder.iterdir() if path.is_file() and TEXT_FILE.match(path.name)}
    if crate.get("license_file"):
        files.add(folder / crate["license_file"])
    found = [path.read_text(errors="replace").strip() for path in sorted(files) if path.is_file()]
    if any(found):
        return [text for text in found if text]
    # A few crates name their licence but forgot its text.
    if re.search(r"\bMIT\b", crate["license"] or ""):
        return [MIT.format(holders=", ".join(crate["authors"]) or f"the authors of {crate['name']}").strip()]
    if "Apache-2.0" in (crate["license"] or ""):
        return [APACHE.read_text().strip()]
    return []


def notices(used):
    """(text, problems) from {(name, version): (crate, [programs])}"""
    problems, table, users = [], [], collections.OrderedDict()
    for (name, version), (crate, where) in sorted(used.items()):
        label = f"{name} {version}"
        if not allowed(crate["license"]):
            problems.append(f"{label}: licence {crate['license'] or 'not named'} is not on the list of scripts/rust-notices.py")
        found = texts(crate)
        if not found:
            problems.append(f"{label}: no licence text")
        table.append(f"{label} ({crate['license']}) in {', '.join(sorted(where))}\n    {crate.get('repository') or 'https://crates.io/crates/' + name}")
        for text in found:
            users.setdefault(text, []).append(label)
    line = "-" * 80
    parts = [f"Rust crates in the programs of AppMageOS\n\n{len(used)} crates. Their licence texts follow the list.\n", "\n".join(table)]
    parts += [f"{line}\n{', '.join(labels)}\n{line}\n\n{text}" for text, labels in users.items()]
    return "\n\n".join(parts) + "\n", problems


def main(output):
    used = {}
    folders = programs((ROOT / "scripts/build-os.sh").read_text())
    if len(folders) < 5:
        raise SystemExit("rust-notices: scripts/build-os.sh no longer names its cargo builds the way this script reads them")
    for folder in folders:
        done = subprocess.run(["cargo", "metadata", "--locked", "--offline", "--format-version", "1", "--filter-platform", "x86_64-unknown-linux-gnu",
                               "--manifest-path", str(ROOT / folder / "Cargo.toml")], capture_output=True, text=True, check=False)
        if done.returncode:
            raise SystemExit(f"rust-notices: {folder}: {done.stderr.strip()}")
        for crate in linked(json.loads(done.stdout)):
            used.setdefault((crate["name"], crate["version"]), (crate, []))[1].append(folder.rsplit("/", 1)[-1])
    text, problems = notices(used)
    if problems:
        raise SystemExit("\n".join(problems))
    pathlib.Path(output).write_text(text)
    sys.stdout.write(f"rust-notices: {len(used)} crates of {len(folders)} programs\n")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    main(sys.argv[1])
