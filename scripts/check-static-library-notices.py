#!/usr/bin/env python3
"""The licence notices of libraries built into our speech programs match the version that is built in.

Two Rust programs contain sherpa-onnx's static package, which holds a dozen other projects, among them eSpeak NG
(GPL-3.0-or-later). The image has to carry their licence texts and say where their source is. Both are in
mkosi.extra/usr/share/licenses/appmage-speech, and provenance.json there lists every part. This check reads only files
of the repository (no network, no build) and fails when

  - a program is built with another version of the package than provenance.json describes,
  - a program uses the package and provenance.json doesn't name it, or the other way round,
  - a part has no licence text, no source address or no SHA-256, or a text is not declared to Git (the image takes
    declared files only),
  - publish-gpl-source.sh doesn't keep the source archive that provenance.json names, or its SHA-256 there was taken
    before provenance.json (which is in the archive) changed,
  - the ready-built package has no SHA-256, or cargo could download it itself: each program's .cargo/config.toml has
    to name the folder that scripts/fetch-sherpa-onnx.sh fills with the checked package,
  - a build script builds one of the programs without --locked, so with other versions than the checked ones.

After an update of the package: read its cmake/ folder and build.rs at the new version, correct provenance.json, the
texts and the version in both .cargo/config.toml, then make the source archive with
scripts/gpl-source/pack-static-library-sources.py and put its SHA-256 and that of provenance.json into
publish-gpl-source.sh.

Run: python3 scripts/check-static-library-notices.py   (image build, `just sync`, scripts/test-all.sh)
"""
import hashlib
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FOLDER = "mkosi.extra/usr/share/licenses/appmage-speech"
PUBLISHER = "scripts/publish-gpl-source.sh"  # not in the public source tree
FETCHER = "scripts/fetch-sherpa-onnx.sh"
IMAGE_BUILD = "scripts/build-os.sh"
BUILDERS = (IMAGE_BUILD, "scripts/sync-all.sh", "scripts/native-build.sh")


def problems(record, locks, declared, publisher=None, record_sha256=""):
    """locks: {program folder: parsed Cargo.lock}; declared: names of the Git-declared files in FOLDER."""
    found, crate, version = [], record["crate"], record["version"]
    used = {folder: {p["version"] for p in lock.get("package", []) if p["name"] == crate} for folder, lock in locks.items()}
    used = {folder: versions for folder, versions in used.items() if versions}
    for folder, versions in sorted(used.items()):
        if folder not in record["builtFrom"]:
            found.append(f"{folder} contains {crate}, but provenance.json doesn't name it in builtFrom")
        if versions != {version}:
            found.append(f"{folder} is built with {crate} {', '.join(sorted(versions))}, the notices are for {version}")
    found += [f"{folder} no longer uses {crate}: take it out of builtFrom" for folder in record["builtFrom"] if folder not in used]
    named = {"README.md", "provenance.json"}
    for part in record["parts"] + record["models"]:
        named.update(part["texts"])
        if not part["texts"] or not part["license"]:
            found.append(f"{part['name']} has no licence text")
        if not part["source"].startswith("https://"):
            found.append(f"{part['name']} has no source address")
    for part in record["parts"]:
        if not re.fullmatch(r"[0-9a-f]{64}", part["sha256"]):
            found.append(f"{part['name']} has no SHA-256 for its source")
    found += [f"{name} is named but not declared to Git" for name in sorted(named - declared)]
    found += [f"{name} belongs to no part in provenance.json" for name in sorted(declared - named)]
    if publisher is not None and record["sourceArchive"] not in publisher:
        found.append(f"{PUBLISHER} doesn't keep {record['sourceArchive']}")
    if publisher is not None and f"speech_record_sha256={record_sha256}" not in publisher:
        found.append(f"{PUBLISHER} has the SHA-256 of an archive made before provenance.json changed: pack it again")
    return found


def build_problems(record, configs, scripts):
    """configs: {program folder: its parsed .cargo/config.toml or None}; scripts: {name: text} of the build scripts."""
    found, prebuilt = [], record.get("prebuilt", {})
    if not re.fullmatch(r"[0-9a-f]{64}", prebuilt.get("sha256", "")) or f"v{record['version']}/" not in prebuilt.get("url", ""):
        found.append("the ready-built package of this version has no address or no SHA-256 in provenance.json")
    for folder, config in sorted(configs.items()):
        setting = (config or {}).get("env", {}).get("SHERPA_ONNX_LIB_DIR", {})
        if not isinstance(setting, dict) or setting.get("force") is not True or not setting.get("relative") \
                or not setting.get("value", "").endswith(f"/.runtime/sherpa-onnx/{record['version']}/lib"):
            found.append(f"{folder}/.cargo/config.toml doesn't point cargo at the checked package, so cargo would download one itself")
        for name, text in sorted(scripts.items()):
            for line in text.splitlines():
                if f"{folder} " in line and "cargo build" in line and "--locked" not in line:
                    found.append(f"{name} builds {folder} without --locked")
    for name, text in sorted(scripts.items()):
        lines = [line for line in text.splitlines() if not line.lstrip().startswith("#")]
        fetch = next((i for i, line in enumerate(lines) if FETCHER in line), len(lines))
        # verified-by: nothing is built here, the line only looks for the command in our scripts
        # The image build is long: it fetches before it compiles anything. The others fetch before they need it.
        first = next((i for i, line in enumerate(lines) if "cargo build" in line and (name == IMAGE_BUILD or any(f"{folder} " in line for folder in configs))), len(lines))
        if fetch > first:
            found.append(f"{name} compiles before it has run {FETCHER}")
    return found


def git_files(*patterns):
    return subprocess.run(["git", "ls-files", "-z", "--", *patterns], cwd=ROOT, check=True, capture_output=True, text=True).stdout.split("\0")[:-1]


def main():
    content = (ROOT / FOLDER / "provenance.json").read_bytes()
    record = json.loads(content)
    locks = {str(Path(name).parent): tomllib.loads((ROOT / name).read_text()) for name in git_files("*Cargo.lock")}
    declared = {name[len(FOLDER) + 1:] for name in git_files(FOLDER)}
    publisher = ROOT / PUBLISHER
    found = problems(record, locks, declared, publisher.read_text() if publisher.is_file() else None, hashlib.sha256(content).hexdigest())
    configs = {folder: ROOT / folder / ".cargo/config.toml" for folder in record["builtFrom"]}
    found += build_problems(record, {folder: tomllib.loads(path.read_text()) if path.is_file() else None for folder, path in configs.items()},
                            {name: (ROOT / name).read_text() for name in BUILDERS if (ROOT / name).is_file()})
    for line in found:
        print(f"static library notices: {line}", file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
