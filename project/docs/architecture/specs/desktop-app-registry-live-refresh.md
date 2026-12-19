---
title: Desktop App Registry Live Refresh
description: Why a subsystem install/uninstall can't make new .desktop files appear via a live filesystem scan, what was tried and reverted, and the actual fix.
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: preview
---

# Desktop App Registry Live Refresh

## The problem

Installing or uninstalling a system extension runs
`systemd-sysext refresh`, which remounts `/usr`. A subsystem can ship
`.desktop` launcher entries under `/usr/share/applications`.

[Boxes](linux-boxes.md) publish installed applications and available desktops through the per-user registry. Keep runtime launchers out of the system application list.

A provider refresh reuses cached host entries. The Flatpak provider resolves the
current account's export directory from its override or XDG data home. Match
desktop metadata only to visible installed records so stale files cannot
restore a hidden or removed app. Watch those exports for provider refreshes.
System Flatpak exports remain host entries.

`DesktopAppRegistryService.refresh()` without a provider re-scans its
`applicationDirs` on every call. That didn't matter: the **backend
process's own mount namespace is a snapshot taken when it started**. A
`systemd-sysext` remount changes what `/usr` resolves to in the *root*
mount namespace; an already-running process doesn't pick that up by
re-reading the same path — the kernel resolves it through the mount table
that process's namespace pinned at start time, which for a remounted
overlay is a genuinely different mount instance, not just a stale cache. No
amount of re-scanning from inside that process ever sees the new file.

## What was tried and reverted

**Restarting the backend** (`systemctl restart
user-session-server@<uid>.service`) after every subsystem
install/enable/disable/uninstall. This does give the freshly-started
process a fresh mount namespace, and was confirmed live to fix the missing
launcher icon. It was reverted anyway: this service also owns window/session
state, so restarting it silently closed App Center and any other open app
windows out from under the user mid-install — a worse problem than the one
it fixed. (It also surfaced a real, separately-fixed bug: the desktop
shell's overlay-socket re-registration depended on a socket.io `"reconnect"`
event that doesn't exist at the Socket level — see the fix in
`OsSystemOverlay.js` — but that fix alone doesn't change the decision here;
restarting session-owning state to solve a file-visibility problem is the
wrong tool regardless.)

**`nsenter -t 1 -m` from the backend process** to read `/usr` through PID
1's live mount namespace was also considered. Rejected: entering another
process's mount namespace requires privilege
(`CAP_SYS_ADMIN`/ptrace-equivalent) that `user-session-server@<uid>.service`
deliberately doesn't have (`User=%i`, the desktop user, not root).

## The actual fix

Only two of `applicationDirs`' entries live under `/usr` at all
(`/usr/share/applications`, `/usr/local/share/applications`) — everything
else (`$HOME/.local/share/applications`, Flatpak exports, etc.) lives under
`/var` or `$HOME`, neither touched by a sysext remount, and continues to be
scanned live with no problem.

`appmage-subsystemctl`'s `refresh_extensions()` — the one place
install/enable/disable/uninstall already converge, already running as root,
already executing right after the `systemd-sysext refresh` that changed
`/usr` — writes a fresh listing of just those two directories'
`.desktop` file contents to `/var/lib/appmage/desktop-files-manifest.json`.
That path is plain writable state, outside the sysext overlay, so
it's unaffected by the mount-namespace problem: the unprivileged backend can
read it with an ordinary `fs.readFile` and see the truth, no matter how
stale its own view of `/usr` is.

`DesktopAppRegistryService.refresh()` reads from this manifest for those two
directories specifically (`MANIFEST_COVERED_DIRS`), falling back to a live
scan if the manifest is missing or doesn't have an entry for a given
directory (first boot before any subsystem operation has run, or the
manifest write failing for some reason) — the live-scan path continues to
work exactly as it always did, so this degrades gracefully rather than
introducing a hard dependency.

No service restart, no elevated privilege at runtime, no window/session
disruption. See `mkosi.extra/usr/lib/appmage/appmage-subsystemctl`'s
`write_desktop_files_manifest()` and
`DesktopAppRegistryService.loadDesktopFilesManifest()` /
`MANIFEST_COVERED_DIRS`. Tests:
`subsystems/web-runtime/apps/system-ui-server/tests/desktop-app-registry-manifest.test.js`.

## If this needs to be extended

Any future subsystem that ships files under a third `/usr`-rooted
`applicationDirs` entry, or under any other path affected by a
`systemd-sysext` merge, needs the same treatment: add the
directory to both `write_desktop_files_manifest()`'s `dirs` list and
`DesktopAppRegistryService.MANIFEST_COVERED_DIRS`. Anything living under
`/etc`, `/var`, or `$HOME` is not affected by a subsystem refresh.
