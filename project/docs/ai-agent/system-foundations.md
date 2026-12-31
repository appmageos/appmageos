---
title: System Foundations and Session Model
description: Immutable root, systemd, Wayland, users, privilege, storage, and service boundaries agents must respect.
guide: developer
version: 0.2.0
last_updated: 2026-12-24
maturity: preview
topic_id: agent.system
token_budget: 1100
---

# System foundations and session model

Start with `os-cfg system facts --json`. It reports observed `/etc/os-release`
identity, the current root mount's filesystem/read-only status, provisioning
marker and authenticated-user data root. `immutable-erofs` means a read-only
EROFS root; `writable-development` means an ext4 development root; any other
combination is `not-detected`, not permission to assume mutability. These are
observations, not a grant. AppMageOS is Wayland-only and systemd-managed;
`systemd-sysext` supplies optional immutable extensions. Do not use a host
package manager (`apt`/`pacman`), X11 tools, init scripts, `sudo`, or edits
under `/usr` as a persistent OS-management path, even on a dev root.

Mutable user data belongs to the authenticated user's home/XDG directories.
Machine configuration is mediated by supported services. Never select another
UID/home because a command accepts JSON. Use `os-cfg user`, `autologin`, and
`projects context` to discover identity and scope.

Encryption is the computer's, not each home's: on a computer installed with
encryption (a security chip, not a portable USB install) the whole drive, every
home folder included, is encrypted and unlocks by itself at startup. `disk
status` says whether it is. This computer's recovery
key is a machine secret: only an administrator sees or replaces it, in
Settings › Security. No command shows it; never ask for it.

Malware scans run on request and on a backup's restored files. Nothing watches
files as they arrive and no scan is scheduled. Asked whether protection is on,
say that and how old the signatures are, never a plain "yes".
What a scan's result means: `docs show guide:user/apps/settings/panels/security`.

A USB stick, card or external disk opens by itself (FAT, exFAT) or with
`disk open`, never while the screen is locked, and may be pulled out only
after an eject whose answer has `safeToRemove: true`. `state: "writing"` is not
done: read the disk's state again, or tell the person a notification follows.
What a person sees: `docs show guide:user/files-and-storage/removable-storage`.

Privileged work goes through `org.appmage.Root1` using `appmage-rootctl` and
polkit. Do not shell to `sudo`. RPC convenience authorization does not replace
the root daemon's sender identity, validation, and polkit checks.

The graphical session is Wayfire plus a native Rust/GTK4/WebKitGTK shell.
Desktop, panel, launcher, overlays, and applications are web-native surfaces.
Use `os-cfg ui surfaces` before UI work because surfaces reconnect and acquire
new instance/readiness identities. Prefer typed domain commands for state.
When controlling a logged-out development instance, inspect `loginctl
list-sessions` through its `just run --instance <name>` transport and resolve
`id -u greeter`; never assume a fixed greeter UID. Enumerate that UID's UI
surfaces before using `login`. Require the native greeter authentication bridge,
keep credentials out of logs/arguments/handoffs, then resolve the active user's
UID and fresh ready surfaces after authentication. No login surface means this
control path is unavailable, not permission to bypass PAM or enable autologin.

A person's shell has standard tools: one SSH agent (`ssh-add -l`), rootless
Podman that also answers for `docker`, and `tmux`. Use full image names. What
runs in a container has the person's rights over the files it is given. Your
own sandbox reaches neither the agent nor the container socket.

Core per-user services run under systemd and expose registered service/RPC
contracts. Inspect `os-cfg commands --json`, category help, and RPC metadata;
source is supporting evidence, not proof that a feature is installed.
When a job depends on hardware, subsystem or machine availability, use the
`operationalAvailability` discovery route in system facts:
`os-cfg rpc call PlatformRpc.getState '{}'`. This returns the existing
bounded platform state with a generation and operational observations;
failure or absence means availability is unknown, not “supported” because
source/help mentions it. Do not refresh platform/disk state merely to browse
capabilities; ask for a current observation only when the task requires it.
`os-cfg reload <desktop|login|lock|all>` (a terminal tool, not in the Assistant's `os`) only sends a web-shell reload signal;
it can disrupt active UI targets. Use it only for a scoped user-requested
recovery, then re-resolve surfaces and verify readiness rather than treating
signal delivery as recovery success.

## Failure rules

- Treat immutable-path writes, missing capabilities, stale revisions/surfaces,
  authorization failures, and typed `*_UNAVAILABLE` errors as hard stops.
- Use structured logs and bounded diagnostics; never collect secrets or whole
  unrelated user documents.
- Re-query state after mutations. Process/RPC success is not a postcondition.
- Prefer event subscriptions to tight polling and async APIs to blocking I/O.

## Research placeholders

Deeper recovery, update/rollback, measured resource budgets, and every boot
failure mode require dedicated installed-version guides. Until published,
inspect the relevant `system:` documentation and shipped service source.
