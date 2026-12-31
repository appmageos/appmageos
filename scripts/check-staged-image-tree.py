#!/usr/bin/env python3
"""Refuse a staged image tree that would not work once sealed.

Run by build-os.sh on the staged extra tree right before mkosi seals it. It
fails on:

* a symlink that resolves outside the image: a relative link that climbs out
  of the tree, or an absolute link to a workstation path (/home, /mnt, /tmp,
  the build root, ...). Found 2026-12-16: a worktree build shipped
  user-session-server/node_modules as a link into the developer's checkout and
  the gateway died with "Cannot find package 'zod'";
* any node_modules that is itself a symlink (dependencies are installed from
  the committed lockfiles inside the tree, never linked in);
* a group- or world-writable file or directory. Found 2026-12-16: a build under
  umask 0002 sealed /etc/subuid as 0664 and account setup refused it as unsafe;
* a file with a setuid or setgid bit or a file capability: the system's own files carry none (the packages'
  files aren't in this tree);
* a file under /etc or /var named like a secret that every account can read.
"""
import os
import re
import stat
import sys

# Absolute link targets that name a path of the installed system itself.
IMAGE_PREFIXES = ("/usr/", "/etc/", "/var/", "/run/", "/opt/", "/dev/", "/proc/", "/sys/", "/bin/", "/sbin/", "/lib/", "/lib64/")
IMAGE_ROOTS = {"/", "/usr", "/etc", "/var", "/run", "/opt", "/dev", "/proc", "/sys", "/bin", "/sbin", "/lib", "/lib64", "/dev/null"}

# Names of files that hold a secret. A public file with such a name goes in PUBLIC with its reason.
SECRET = re.compile(r"secret|token|password|credential|private|\.env$|\.key$|_key$", re.I)
PUBLIC = {"/etc/appmage/endpoints.env": "the portal's address, which every account uses"}


def inside(path, root):
    return path == root or path.startswith(root + os.sep)


def check(tree):
    tree = os.path.realpath(tree)
    problems = []
    for directory, dirnames, filenames in os.walk(tree):
        for name in dirnames + filenames:
            path = os.path.join(directory, name)
            relative = "/" + os.path.relpath(path, tree)
            info = os.lstat(path)
            if stat.S_ISLNK(info.st_mode):
                target = os.readlink(path)
                if name == "node_modules":
                    problems.append(f"{relative}: node_modules is a symlink (-> {target}); install it from the lockfile instead")
                    continue
                if os.path.isabs(target):
                    if not (target in IMAGE_ROOTS or target.startswith(IMAGE_PREFIXES)):
                        problems.append(f"{relative}: absolute link outside the image (-> {target})")
                else:
                    resolved = os.path.normpath(os.path.join(directory, target))
                    if not inside(resolved, tree):
                        problems.append(f"{relative}: relative link escapes the image (-> {target})")
                continue
            if stat.S_ISREG(info.st_mode) and (info.st_mode & 0o6000 or "security.capability" in os.listxattr(path)):
                problems.append(f"{relative}: runs with the rights of its owner, its group or a capability; use Root1 or a unit instead")
            if info.st_mode & 0o022 and not (stat.S_ISDIR(info.st_mode) and info.st_mode & stat.S_ISVTX):
                problems.append(f"{relative}: group/world-writable mode {stat.S_IMODE(info.st_mode):04o}")
            if (stat.S_ISREG(info.st_mode) and info.st_mode & 0o004 and SECRET.search(name)
                    and relative.startswith(("/etc/", "/var/", "/usr/share/factory/etc/")) and relative not in PUBLIC):
                problems.append(f"{relative}: named like a secret and readable by every account ({stat.S_IMODE(info.st_mode):04o}); "
                                "use 0600 or 0640, or name it in PUBLIC with its reason")
    return problems


def main(argv):
    if len(argv) != 2:
        print("Usage: check-staged-image-tree.py <staged-tree>", file=sys.stderr)
        return 2
    problems = check(argv[1])
    if problems:
        print("Build refused: the staged image tree is not self-contained or safe:", file=sys.stderr)
        for problem in problems[:50]:
            print(f"  {problem}", file=sys.stderr)
        if len(problems) > 50:
            print(f"  ... and {len(problems) - 50} more", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
