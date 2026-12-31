#!/usr/bin/env python3
"""Image-size cleanup and guard (TASK-214).

Spec: project/docs/architecture/specs/image-size-and-partition-layout.md.

  locale-gen --root R          write R/etc/locale.gen: every UTF-8 locale of
                               every UI language (run by mkosi.postinst)
  finalize --root R ...        prune /usr/share/doc and non-UI locales, then
                               fail when the tree is over its budget (run by
                               mkosi.finalize, before repart, no sudo)
  image <image.raw> ...        check the built partitions against the
                               supported-install floors (no sudo)
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

MIB = 1024 * 1024
I18N_DIR = "usr/share/appmage/web-runtime/apps/system-ui-server/src/client/i18n"
ROOT_TYPE = "4f68bce3-e8cd-4db1-96e7-fbcaf984b709"
VERITY_TYPE = "2c7357ed-ebd2-46d9-aec1-23d437ec2bf5"
SOURCE_LOCALE = re.compile(r"^([a-z]{2,3})_[A-Z]{2}")
SUPPORTED_UTF8 = re.compile(r"^([a-z]{2,3})_[A-Z]{2}(\.UTF-8)?(@[a-z]+)? UTF-8$")


def fail(message):
    print(f"image-size-guard: {message}", file=sys.stderr)
    sys.exit(1)


# --- UI languages: one source, the system-ui-server i18n directory ----------

def ui_languages(root):
    directory = Path(root) / I18N_DIR
    langs = sorted(p.stem for p in directory.glob("*.json") if re.fullmatch(r"[a-z]{2,3}", p.stem))
    if not langs:
        raise ValueError(f"no UI languages found in /{I18N_DIR}; refusing to prune locales")
    return langs


def language_of(name):
    return re.split(r"[_@.]", name, maxsplit=1)[0]


def locale_gen_lines(supported_text, langs):
    """Every UTF-8 entry of glibc's SUPPORTED list for the UI languages."""
    keep = set(langs)
    lines = []
    for line in supported_text.splitlines():
        line = line.strip()
        match = SUPPORTED_UTF8.match(line)
        if match and match.group(1) in keep:
            lines.append(line)
    return lines


# --- Prunes -----------------------------------------------------------------

def _remove(path):
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink()


def prune_docs(root):
    """R4: /usr/share/doc except appmage (the Assistant reads its agent guide)."""
    removed = []
    doc = Path(root) / "usr/share/doc"
    if doc.is_dir():
        for entry in sorted(doc.iterdir()):
            if entry.name != "appmage":
                _remove(entry)
                removed.append(entry.name)
    return removed


def prune_locales(root, langs):
    """§2: gettext catalogues and glibc locale sources of non-UI languages."""
    keep = set(langs)
    if not keep:
        raise ValueError("empty UI language list")
    removed = []
    gettext = Path(root) / "usr/share/locale"
    if gettext.is_dir():
        for entry in sorted(gettext.iterdir()):
            if entry.is_dir() and not entry.is_symlink() and language_of(entry.name) not in keep:
                _remove(entry)
                removed.append(f"locale/{entry.name}")
    sources = Path(root) / "usr/share/i18n/locales"
    if sources.is_dir():
        for entry in sorted(sources.iterdir()):
            match = SOURCE_LOCALE.match(entry.name)
            if match and match.group(1) not in keep:
                _remove(entry)
                removed.append(f"i18n/{entry.name}")
    return removed


# --- Measuring --------------------------------------------------------------

def measure(root, depth=3, big_file_bytes=20 * MIB):
    """Apparent size of every regular file (hard links once), /var excluded:
    it is not part of the root partition (ExcludeFiles=/var/*)."""
    root = Path(root)
    seen = set()
    dirs = {}
    big = []
    total = 0
    for current, subdirs, files in os.walk(root):
        rel = Path(current).relative_to(root)
        if rel == Path("."):
            subdirs[:] = [d for d in subdirs if d != "var"]
        for name in files:
            path = Path(current) / name
            try:
                st = path.lstat()
            except FileNotFoundError:
                continue
            if not path.is_file() or path.is_symlink() or (st.st_dev, st.st_ino) in seen:
                continue
            seen.add((st.st_dev, st.st_ino))
            total += st.st_size
            parts = (rel / name).parts
            for k in range(1, min(len(parts), depth + 1)):
                key = "/" + "/".join(parts[:k])
                dirs[key] = dirs.get(key, 0) + st.st_size
            if st.st_size >= big_file_bytes:
                big.append({"path": "/" + "/".join(parts), "bytes": st.st_size})
    return total, dirs, sorted(big, key=lambda b: -b["bytes"])


def directory_bytes(root, directory):
    """Apparent size of one budgeted tree (hard links once)."""
    seen, total = set(), 0
    for current, _, files in os.walk(Path(root) / directory.lstrip("/")):
        for name in files:
            path = Path(current) / name
            st = path.lstat()
            if path.is_symlink() or not path.is_file() or (st.st_dev, st.st_ino) in seen:
                continue
            seen.add((st.st_dev, st.st_ino))
            total += st.st_size
    return total


def budget_profile(image_id):
    return "release" if image_id == "appmageos-release" else "dev"


def evaluate_tree(root, profile_budget):
    total, dirs, big = measure(root)
    checks = [{"directory": "/", "bytes": total, "capBytes": int(profile_budget["totalMiB"] * MIB)}]
    for directory, cap in sorted(profile_budget.get("directoriesMiB", {}).items()):
        checks.append({"directory": directory, "bytes": directory_bytes(root, directory), "capBytes": int(cap * MIB)})
    over = sorted((c for c in checks if c["bytes"] > c["capBytes"]), key=lambda c: c["capBytes"] - c["bytes"])
    depth3 = {k: v for k, v in dirs.items() if k.count("/") == 3}
    largest = sorted(depth3.items(), key=lambda kv: -kv[1])[:40]
    return {
        "totalBytes": total,
        "checks": checks,
        "over": over,
        "largestDirectories": [{"directory": k, "bytes": v} for k, v in largest],
        "filesOver20MiB": big,
    }


def mib(n):
    return f"{n / MIB:,.1f} MiB"


def cmd_locale_gen(args):
    root = Path(args.root)
    supported = (root / "usr/share/i18n/SUPPORTED").read_text()
    lines = locale_gen_lines(supported, ui_languages(root))
    if "en_US.UTF-8 UTF-8" not in lines:
        fail("en_US.UTF-8 is missing from the generated locale list")
    (root / "etc").mkdir(exist_ok=True)
    (root / "etc/locale.gen").write_text(
        "# Generated by scripts/image-size-guard.py locale-gen: every UTF-8 locale of the\n"
        "# UI languages (image-size-and-partition-layout.md §2). C.UTF-8 ships with glibc.\n"
        + "\n".join(lines) + "\n")
    print(f"image-size-guard: {len(lines)} locales for {', '.join(ui_languages(root))}")


def cmd_finalize(args):
    image_id = args.image_id or ""
    if args.subimage or not image_id.startswith("appmageos"):
        print(f"image-size-guard: skipping '{image_id or args.subimage}' (not the main AppMageOS image)")
        return
    root = Path(args.root)
    budget = json.loads(Path(args.budget).read_text())
    profile = budget_profile(image_id)
    langs = ui_languages(root)
    docs = prune_docs(root)
    locales = prune_locales(root, langs)
    print(f"image-size-guard: pruned {len(docs)} doc directories and {len(locales)} non-UI locale entries "
          f"(UI languages: {', '.join(langs)})")
    report = evaluate_tree(root, budget["profiles"][profile])
    report.update({"imageId": image_id, "profile": profile, "uiLanguages": langs})
    if args.report_dir:
        target = Path(args.report_dir) / f"{image_id}.size-report.json"
        target.write_text(json.dumps(report, indent=2) + "\n")
        print(f"image-size-guard: report {target}")
    for check in report["checks"]:
        print(f"  {check['directory']:<40} {mib(check['bytes']):>14} of {mib(check['capBytes'])}")
    if report["over"]:
        print("image-size-guard: OVER BUDGET (mkosi.size-budget.json), largest overage first:", file=sys.stderr)
        for check in report["over"]:
            print(f"  {check['directory']}: {mib(check['bytes'])} > cap {mib(check['capBytes'])} "
                  f"(+{mib(check['bytes'] - check['capBytes'])})", file=sys.stderr)
        print("  largest directories:", file=sys.stderr)
        for entry in report["largestDirectories"][:15]:
            print(f"    {mib(entry['bytes']):>14}  {entry['directory']}", file=sys.stderr)
        sys.exit(1)


# --- Post-build check -------------------------------------------------------

def floors(budget):
    rows = budget["supportedInstallFloors"]
    return min(r["rootBytes"] for r in rows), min(r["verityBytes"] for r in rows)


def evaluate_release(table, budget, margin=None):
    """table: `sfdisk -J` output. Returns (ok, lines)."""
    margin = budget["rootMarginFraction"] if margin is None else margin
    parts = table["partitiontable"]["partitions"]
    sector = table["partitiontable"].get("sectorsize", 512)
    root = next((p for p in parts if p["type"].lower() == ROOT_TYPE and p.get("name") != "_empty"), None)
    verity = next((p for p in parts if p["type"].lower() == VERITY_TYPE and p.get("name") != "_empty"), None)
    if not root or not verity:
        return False, ["release image has no root or root-verity partition"]
    root_floor, verity_floor = floors(budget)
    root_limit = int(root_floor * margin)
    root_bytes, verity_bytes = root["size"] * sector, verity["size"] * sector
    lines = [f"root {root_bytes:,} bytes = {100 * root_bytes / root_floor:.1f}% of the smallest supported slot "
             f"({root_floor:,}); limit {root_limit:,} ({margin:.0%})",
             f"verity {verity_bytes:,} bytes; limit {verity_floor:,}"]
    ok = root_bytes <= root_limit and verity_bytes <= verity_floor
    return ok, lines


def ext4_size(image, offset):
    """(bytes, free bytes) of the ext4 file system at ``offset``, from its superblock (kernel: Documentation/filesystems/ext4/super.rst).
    Not with dumpe2fs: its 1.47.2 refuses -h together with an offset in the file name."""
    with open(image, "rb") as file:
        file.seek(offset + 1024)
        block = file.read(1024)
    if len(block) < 1024 or block[0x38:0x3A] != b"\x53\xef":
        fail("the root partition of the dev image is no ext4 file system")
    number = lambda at: int.from_bytes(block[at:at + 4], "little")
    high = 32 if number(0x60) & 0x80 else None   # more than 32 bits for block numbers
    blocks, free = (number(low) + (number(top) << high if high else 0) for low, top in ((0x4, 0x150), (0xC, 0x158)))
    unit = 1024 << number(0x18)
    return blocks * unit, free * unit


def cmd_image(args):
    budget = json.loads(Path(args.budget).read_text())
    image = Path(args.image)
    table = json.loads(subprocess.run(["sfdisk", "-J", str(image)], check=True, capture_output=True, text=True).stdout)
    margin = float(os.environ["BUDGET_FRACTION"]) if os.environ.get("BUDGET_FRACTION") else None
    parts = table["partitiontable"]["partitions"]
    if any(p["type"].lower() == VERITY_TYPE for p in parts):
        ok, lines = evaluate_release(table, budget, margin)
    else:
        sector = table["partitiontable"].get("sectorsize", 512)
        root = next((p for p in parts if p["type"].lower() == ROOT_TYPE and p.get("name") != "_empty"), None)
        if not root:
            fail("dev image has no root partition")
        size, free = ext4_size(image, root["start"] * sector)
        minimum = int(budget["devMinFreeBytes"])
        ok = free >= minimum
        lines = [f"dev root {100 * (size - free) / size:.1f}% used, {mib(free)} free; minimum {mib(minimum)}"]
    for line in lines:
        print(f"==> {line}")
    if not ok:
        fail(f"{image} is over the supported-install size limits (mkosi.size-budget.json)")
    print("==> Image size within the supported-install limits.")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("locale-gen")
    p.add_argument("--root", required=True)
    p.set_defaults(func=cmd_locale_gen)
    p = sub.add_parser("finalize")
    p.add_argument("--root", required=True)
    p.add_argument("--budget", required=True)
    p.add_argument("--image-id", default=os.environ.get("IMAGE_ID", ""))
    p.add_argument("--subimage", default=os.environ.get("SUBIMAGE", ""))
    p.add_argument("--report-dir", default=os.environ.get("OUTPUTDIR", ""))
    p.set_defaults(func=cmd_finalize)
    p = sub.add_parser("image")
    p.add_argument("image")
    p.add_argument("--budget", default=str(Path(__file__).resolve().parents[1] / "mkosi.size-budget.json"))
    p.set_defaults(func=cmd_image)
    args = parser.parse_args()
    try:
        args.func(args)
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        fail(str(error))


if __name__ == "__main__":
    main()
