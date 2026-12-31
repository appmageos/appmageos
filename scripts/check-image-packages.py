#!/usr/bin/env python3
"""Every package of an image comes from the snapshot mkosi.conf names (Mirror=), or is one of our own approved builds.

    check-image-packages.py config <dev|release>   before the build: mkosi itself uses the snapshot and checks signatures
    check-image-packages.py not-older <dev|release> before the build: no package would be older than in the last release
    check-image-packages.py prepare <image-folder> before the build: get the snapshot's own package list, mark the image as unfinished
    check-image-packages.py list <image-folder>    after it: compare the image with the snapshot, write <image>.packages.tsv
    check-image-packages.py releasable <image>     before an image becomes a release: it has that list
    check-image-packages.py released <list.tsv>    after a release: remember its versions, for "not-older"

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
sys.path.insert(0, str(ROOT / "scripts/lib"))
from arch_version import compare  # noqa: E402

CACHE = ROOT / ".runtime/cache/arch-package-lists"
REPOSITORIES = ("core", "extra")
LAST_RELEASE = ROOT / "scripts/last-release-packages.tsv"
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


def may_be_ours(root=ROOT):
    return {entry["name"] for entry in json.loads((root / "mkosi.custom-packages/image-allowlist.json").read_text())["packages"]}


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
            # unsigned-download: only names and versions are read, to compare; pacman checks the signature of every package
            subprocess.run(["curl", "-fsSL", "--retry", "5", "--retry-delay", "10", "-o", str(part),
                            f"{mirror}/{repository}/os/x86_64/{repository}.db"], check=True)
            part.rename(target)
    return folder


def gone_back(released, known, ours, may_be_ours=()):
    """Packages the image would have in an older version than the last release. An update must not bring back repaired
    faults, and a program may not open the data its newer version wrote. A package the snapshot no longer has is not compared.
    ``may_be_ours``: a development image may take Arch's package where our own build is missing. Then only the upstream
    version counts, if the last release had our build (its package release has our suffix, as in 2.54.5-1.4)."""
    found = []
    for name, before in released.items():
        now = (ours.get(name) or known.get(name) or (None,))[0]
        arch_instead = name in may_be_ours and name not in ours and "." in before.rpartition("-")[2]
        if now and compare(now, before.rpartition("-")[0] if arch_instead else before) < 0:
            found.append(f"{name} {now}: the last release has {before}")
    return found


def last_release(path=LAST_RELEASE, root=ROOT):
    """{package: version}. The file must be of the newest release the changelog names before the version being built."""
    text = path.read_text()
    lines = [line.split("\t") for line in text.splitlines() if line and not line.startswith("#")]
    named = re.match(r"# Package versions of the last release \(\S+ (\S+)\)", text)
    if not named or not lines or any(len(line) != 2 for line in lines):
        raise SystemExit(f"{path} does not hold the package versions of the last release")
    building = (root / "mkosi.version").read_text().strip()
    released = re.findall(r"(?m)^## \[(\d+\.\d+\.\d+)\]", (root / "CHANGELOG.md").read_text())
    before = next((version for version in released if version != building), None)
    if named[1] not in (building, before):
        raise SystemExit(f"{path.name} is of {named[1]}, but the last release is {before}: run "
                         f"scripts/check-image-packages.py released <image>.packages.tsv with the list of {before}")
    return dict(lines)


def remember_release(listed, path=LAST_RELEASE):
    head, _, rest = listed.read_text().partition("\n")
    lines = [line.split("\t") for line in rest.splitlines() if line and not line.startswith("#")]
    count = re.fullmatch(r"# (.+): every package in the image \((\d+) packages\)", head)
    if not count or int(count[2]) != len(lines) or any(len(line) != 6 for line in lines):
        raise SystemExit(f"{listed} is no complete package list of an image")
    path.write_text(f"# Package versions of the last release ({count[1]}). Written by scripts/check-image-packages.py released\n"
                    + "".join(f"{line[0]}\t{line[1]}\n" for line in lines))


def begin(images, version):
    """The image about to be built is not releasable until ``list`` says so. Lists of other versions stay: they are needed later."""
    images.mkdir(parents=True, exist_ok=True)
    (images / "initrd.packages").unlink(missing_ok=True)
    name = f"appmageos-{images.resolve().name}_{version}"
    for note in (f"{name}.manifest", f"{name}.packages.tsv"):
        (images / note).unlink(missing_ok=True)
    (images / f"{name}.not-releasable.txt").write_text("The build of this image, or the comparison of its packages with the snapshot, did not finish.\n")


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
    elif argv[:1] == ["not-older"] and argv[1:] in (["dev"], ["release"]):
        released, known, ours = last_release(), read_snapshot(fetch(mirror)), own_builds()
        # Our build of a package carries a number of its own (2.54.5-1.4); one that Arch doesn't have at all is ours too.
        missing = sorted(name for name in may_be_ours() if name in released and name not in ours
                         and (name not in known or "." in released[name].rpartition("-")[2]))
        if missing and argv[1] == "release":
            raise SystemExit("A release needs our own builds of these packages, as the last one had: " + ", ".join(missing)
                             + "\nGet them with just build-webkit --admit, or just build-custom-package <name>.")
        older = gone_back(released, known, ours, may_be_ours() if argv[1] == "dev" else ())
        if older:
            raise SystemExit("These packages would be older than in the last release:\n  " + "\n  ".join(older)
                             + "\nMove the snapshot forward (just bump-archlinux-pin), never back.")
    elif argv[:1] == ["prepare"] and len(argv) == 2:
        fetch(mirror)
        begin(pathlib.Path(argv[1]), (ROOT / "mkosi.version").read_text().strip())
    elif argv[:1] == ["releasable"] and len(argv) == 2:
        releasable(pathlib.Path(argv[1]))
    elif argv[:1] == ["released"] and len(argv) == 2:
        remember_release(pathlib.Path(argv[1]))
    elif argv[:1] == ["list"] and len(argv) == 2:
        sys.stdout.write(f"==> Package list: {write_list(pathlib.Path(argv[1]), mirror)}\n")
    else:
        raise SystemExit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
