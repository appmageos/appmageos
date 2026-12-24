#!/usr/bin/env python3
"""Every package of an image comes from the snapshot mkosi.conf names (Mirror=), or is one of our own approved builds.

    check-image-packages.py config <dev|release>   before the build: mkosi itself uses the snapshot and checks signatures
    check-image-packages.py prepare <image-folder> before the build: get the snapshot's own package list, forget old notes
    check-image-packages.py list <image-folder>    after it: compare the image with the snapshot, write <image>.packages.tsv
    check-image-packages.py releasable <image>     before an image becomes a release: it has that list

A pin that mkosi doesn't read once passed every check of our files, while the images took the newest packages of the day.
So ``config`` reads what mkosi makes of the configuration, and ``list`` reads what is really in the image. The list is the
one the source code of a release is published from (scripts/publish-gpl-source.sh). scripts/build-os.sh runs the first three.
An image that fails the comparison stays, with the reasons in <image>.not-releasable.txt and without a list, and no script
makes a release of it. After a repair of the cause ``list`` can be run again.
"""
import json
import pathlib
import re
import subprocess
import sys
import tarfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
CACHE = ROOT / ".runtime/cache/arch-package-lists"
REPOSITORIES = ("core", "extra")
HEADER = """# {title}: every package in the image ({count} packages)
# They come from the Arch Linux Archive snapshot of {day}: {snapshot}/
# Source of an Arch Linux package: https://gitlab.archlinux.org/archlinux/packaging/packages/<source package>
#   at the tag named by its version (an epoch '1:' is written '1-' in the tag).
# Packages marked 'AppMageOS' in the last column are our own builds: see https://os.appmage.online/source
# where: system = the system image, boot = the boot image (initrd), both = both
#
# name\tversion\tsource package\twhere\tlicence\tbuilt by
"""


def snapshot(root=ROOT):
    found = re.findall(r"(?m)^Mirror=(https://archive\.archlinux\.org/repos/\d{4}/\d{2}/\d{2})$", (root / "mkosi.conf").read_text())
    if len(found) != 1:
        raise SystemExit("mkosi.conf needs exactly one Mirror= line with a dated Arch Linux Archive snapshot")
    return found[0]


def config_problems(summary, wanted_mirror):
    """What is wrong in ``mkosi summary`` as JSON. The tools tree has a pin of its own (check-build-provenance.sh)."""
    wanted = {"Mirror": wanted_mirror, "LocalMirror": None, "Snapshot": None, "RepositoryKeyCheck": True, "SandboxTrees": []}
    found = [f"{image['Image']}: {key} is {image.get(key, 'not named')}, not {value}"
             for image in summary["Images"] for key, value in wanted.items() if image.get(key, "not named") != value]
    return found or ([] if any(image["Image"] == "main" for image in summary["Images"]) else ["mkosi names no main image"])


def read_snapshot(folder):
    """{package: (version, source package, licence)} from the snapshot's own lists; the first repository wins, as in pacman."""
    known = {}
    for repository in REPOSITORIES:
        with tarfile.open(folder / f"{repository}.db") as archive:
            for member in archive:
                if not member.name.endswith("/desc"):
                    continue
                fields = dict(re.findall(r"%([A-Z0-9]+)%\n(.*?)(?:\n\n|\n?\Z)", archive.extractfile(member).read().decode(), re.S))
                known.setdefault(fields["NAME"], (fields["VERSION"], fields.get("BASE", fields["NAME"]), fields.get("LICENSE", "").replace("\n", "; ")))
    return known


def own_builds(root=ROOT):
    """{package: (version, source package, licence)} of the approved package files (check-custom-package-allowlist.py)."""
    ours = {}
    for entry in json.loads((root / "mkosi.custom-packages/image-allowlist.json").read_text())["packages"]:
        path = root / ".runtime/custom-packages" / entry["file"]
        if path.is_file():
            text = subprocess.run(["tar", "--zstd", "-xOf", str(path), ".PKGINFO"], check=True, capture_output=True, text=True).stdout
            base = re.search(r"(?m)^pkgbase = (.*)$", text)
            ours[entry["name"]] = (entry["version"], base[1] if base else entry["name"], "; ".join(re.findall(r"(?m)^license = (.*)$", text)))
    return ours


def rows(system, boot, known, ours):
    """(lines of the list, packages that come from neither place)."""
    lines, wrong = [], []
    for name in sorted({**system, **boot}):
        versions = {part[name] for part in (system, boot) if name in part}
        where = "both" if name in system and name in boot else "system" if name in system else "boot"
        for source, built_by in ((ours, "AppMageOS"), (known, "Arch Linux")):
            if name in source and versions == {source[name][0]}:
                version, base, licence = source[name]
                lines.append("\t".join((name, version, base, where, licence, built_by)))
                break
        else:
            wrong.append(f"{name} {' and '.join(sorted(versions))}: the snapshot has {known.get(name, ('no such package',))[0]}")
    return lines, wrong


def manifest(path):
    return {p["name"]: p["version"] for p in json.loads(path.read_text())["packages"]}


def boot_packages(path):
    """From the folder names of pacman's own records, one a line (scripts/record-boot-packages.sh)."""
    names = [line.rstrip("/").rsplit("-", 2) for line in path.read_text().splitlines()]
    return {name: f"{version}-{release}" for name, version, release in names if name}


def fetch(mirror):
    folder = CACHE / "-".join(mirror.split("/")[-3:])
    folder.mkdir(parents=True, exist_ok=True)
    for repository in REPOSITORIES:
        target = folder / f"{repository}.db"
        if not target.is_file():
            part = target.with_suffix(".part")
            subprocess.run(["curl", "-fsSL", "--retry", "5", "--retry-delay", "10", "-o", str(part),
                            f"{mirror}/{repository}/os/x86_64/{repository}.db"], check=True)
            part.rename(target)
    return folder


def forget_notes(images):
    """What an earlier build noted about its image says nothing about the next one."""
    for note in (images / "initrd.packages", *images.glob("*.manifest"), *images.glob("*.packages.tsv"), *images.glob("*.not-releasable.txt")):
        note.unlink(missing_ok=True)


def releasable(image):
    listed = image.with_suffix(".packages.tsv")
    if not listed.is_file() or image.with_suffix(".not-releasable.txt").exists():
        raise SystemExit(f"{image.name} is not releasable: its packages were not compared with the snapshot, or did not match "
                         f"(scripts/check-image-packages.py list {image.parent})")


def write_list(images, mirror):
    mains = sorted(images.glob("*.manifest"), key=lambda p: p.stat().st_mtime)
    boot_list = images / "initrd.packages"
    if not mains or not boot_list.is_file():
        raise SystemExit(f"{images} has no package list of the image and its boot image (ManifestFormat= in mkosi.conf, the script in mkosi.initrd.conf)")
    target, refusal = mains[-1].with_suffix(".packages.tsv"), mains[-1].with_suffix(".not-releasable.txt")
    target.unlink(missing_ok=True)
    system, boot = manifest(mains[-1]), boot_packages(boot_list)
    lines, wrong = rows(system, boot, read_snapshot(fetch(mirror)), own_builds())
    if not system or not boot:
        wrong = ["mkosi recorded no packages"]
    if wrong:
        refusal.write_text("Not from the snapshot and not an approved build of ours:\n  " + "\n  ".join(wrong) + "\n")
        raise SystemExit(f"{refusal.read_text()}The image stays, marked as not releasable: {refusal}")
    refusal.unlink(missing_ok=True)
    title = mains[-1].name.removesuffix(".manifest").replace("_", " ")
    target.write_text(HEADER.format(title=title, count=len(lines), day="-".join(mirror.split("/")[-3:]), snapshot=mirror) + "\n".join(lines) + "\n")
    return target


def main(argv):
    mirror = snapshot()
    if argv[:1] == ["config"] and len(argv) == 2:
        done = subprocess.run(["mkosi", "--profile", argv[1], "--json", "summary"], cwd=ROOT, capture_output=True, text=True, timeout=120, check=False)
        wrong = [done.stderr.strip() or "mkosi summary failed"] if done.returncode else config_problems(json.loads(done.stdout), mirror)
        if wrong:
            raise SystemExit("\n".join(wrong))
    elif argv[:1] == ["prepare"] and len(argv) == 2:
        fetch(mirror)
        forget_notes(pathlib.Path(argv[1]))
    elif argv[:1] == ["releasable"] and len(argv) == 2:
        releasable(pathlib.Path(argv[1]))
    elif argv[:1] == ["list"] and len(argv) == 2:
        sys.stdout.write(f"==> Package list: {write_list(pathlib.Path(argv[1]), mirror)}\n")
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
