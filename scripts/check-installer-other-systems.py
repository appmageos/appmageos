#!/usr/bin/env python3
"""No program of ours forces a change on a file system, or agrees to its repair, without a stated reason.

A forced resize once made a hibernated Windows smaller (installer-other-systems.md). Reads the
programs in mkosi.extra/usr/lib/appmage, Python and shell, and refuses in a command:

- an option that forces (-f, --force, mkfs -F) for a tool that makes, resizes, tunes or wipes a file system;
- a file system check that may repair: one without -n, --no-action or --readonly;
- a mount option that drops a hibernated Windows or forces a mount (remove_hiberfile, recover, force);
- a "yes" typed into one of these tools.

It sees only commands written out as fixed lists (Python) or lines (shell) in that folder. A command
built from variables, or a program in another folder, needs a reader.

Where it is right (a partition the same program has just made), the line or the one above says why:

    # foreign-fs: <why this can't harm another system>

Runs in the build, in ``just sync`` and in ``scripts/test-all.sh``.
"""
import ast
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = ROOT / "mkosi.extra/usr/lib/appmage"
REASON = re.compile(r"#\s*foreign-fs:\s*\S.{14,}")
CHECKS = {"e2fsck", "fsck", "fsck.ext4", "fsck.ext3", "fsck.ext2", "fsck.vfat", "fsck.fat", "dosfsck", "fsck.exfat", "fsck.f2fs",
          "xfs_repair", "ntfsfix", "chkdsk"}
CHANGES = {"ntfsresize", "resize2fs", "tune2fs", "ntfsclone", "btrfs", "btrfstune", "resize.f2fs", "xfs_growfs", "xfs_admin", "wipefs",
           "blkdiscard", "mkntfs", "cryptsetup", "mkfs", "mkfs.ext4", "mkfs.ext3", "mkfs.ext2", "mkfs.btrfs", "mkfs.xfs", "mkfs.ntfs", "mkfs.f2fs"}
MOUNTS = {"mount", "ntfs-3g", "mount.ntfs-3g", "lowntfs-3g"}
READS_ONLY = {"-n", "--no-action", "--readonly", "-fn", "-nf"}
FORCES = re.compile(r"--force|-[a-zA-Z]*f[a-zA-Z]*|-F")
MOUNT_FORCES = re.compile(r"remove_hiberfile|(?:^|[,\s])(?:recover|force)(?:$|[,\s])")


def problem(words):
    """Why the command WORDS (its constant parts, in order) is refused, or None."""
    tool, rest = pathlib.PurePosixPath(words[0]).name, words[1:]
    if tool in CHECKS or (tool == "btrfs" and "check" in rest[:1]):
        return None if READS_ONLY & set(rest) else f"{tool} may repair files of another system; use its read-only option"
    if tool in CHANGES and any(FORCES.fullmatch(word) for word in rest):
        return f"{tool} is forced"
    if tool in MOUNTS and any(MOUNT_FORCES.search(word) for word in rest):
        return f"{tool} drops a hibernated system or forces the mount"
    return None


def constants(node):
    return [part.value for item in node.elts for part in ast.walk(item) if isinstance(part, ast.Constant) and isinstance(part.value, str)]


def is_tool(words):
    return bool(words) and pathlib.PurePosixPath(words[0]).name in CHECKS | CHANGES | MOUNTS


def python_problems(text):
    lines, found = text.splitlines(), []

    def note(node, why):
        if not REASON.search("\n".join(lines[max(0, node.lineno - 2):node.end_lineno])):
            found.append((node.lineno, why))
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, (ast.List, ast.Tuple)) and node.elts and isinstance(node.elts[0], ast.Constant):
            words = constants(node)
            if is_tool(words) and problem(words):
                note(node, problem(words))
        if isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.List):
            typed = next((k.value for k in node.keywords if k.arg == "input"), None)
            if isinstance(typed, ast.Constant) and str(typed.value).lower().lstrip("b'").startswith("y") and is_tool(constants(node.args[0])):
                note(node, "a yes is typed into " + constants(node.args[0])[0])
    return found


def shell_problems(text):
    lines, found = text.splitlines(), []
    for number, line in enumerate(lines, 1):
        if line.lstrip().startswith("#") or REASON.search("\n".join(lines[max(0, number - 2):number])):
            continue
        for command in re.split(r"[;|&()`]+", line):
            words = [word.strip("\"'") for word in command.split()]
            start = next((i for i, word in enumerate(words) if is_tool([word])), None)
            if start is not None and not any(word in ("command", "echo", "which") for word in words[:start]) and problem(words[start:]):
                found.append((number, problem(words[start:])))
    return found


def problems_in(text, name=""):
    first = text.partition("\n")[0]
    if name.endswith(".py") or "python" in first:
        return python_problems(text)
    return shell_problems(text) if re.match(r"#!.*\b(?:ba)?sh\b", first) or name.endswith(".sh") else []


def main():
    failed = 0
    for path in sorted(SOURCE.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        try:
            text = path.read_text()
        except UnicodeDecodeError:
            continue
        for line, why in problems_in(text, path.name):
            failed += 1
            print(f"{path.relative_to(ROOT)}:{line}: {why} (or say why it is right: # foreign-fs: <why>)", file=sys.stderr)
    if failed:
        return 1
    print("other systems: nothing is forced on a file system without a reason")
    return 0


if __name__ == "__main__":
    sys.exit(main())
