---
title: Privilege Elevation and Root Execution
description: The authenticated per-user path from a desktop elevation prompt to narrowly typed root operations.
guide: architecture
version: 0.3.2
last_updated: 2026-12-17
maturity: preview
---

# Privilege Elevation and Root Execution

## Dev images: answering the desktop administrator prompt (2026-12-09)

On dev images only, `just instance auth-prompt` answers the
desktop's administrator password dialog for demo recordings and tests: the
shell types the developer's stored password into the dialog's own field and clicks
its own button, so the attempt takes the normal path below (OSElevationService
→ `appmage-pam-auth` → PAM `polkit-1`). It adds no polkit rule, no token and
no RPC; see [Dev Instance Tooling](dev-instance-tooling.md).

## Administrator-gated Root1 actions from the desktop (2026-12-07)

`user-session-server@<uid>` is a system-manager service, outside any logind
session, and no polkit authentication agent is registered for it. A direct
polkit check from it (`appmage-rootctl …` or a D-Bus call without the session
agent) for an `auth_admin*` action therefore has no session and no agent: it
can never prompt and always fails. This was found live: Settings › Portal
connection was refused for an unlocked administrator because `SetPortalUrl`
checked `org.appmage.system.portal.policy` that way; `SetUpdatePreferences`
had the same fault.

Every administrator-gated Root1 method reached from the desktop now uses
`RootService.authorize_admin(sender, action)`:

- from the trusted session agent: polkit with the `appmage.session-agent`
  detail (`35-appmage-session-agent.rules`) **and** that UID's mirrored
  elevation window (`SessionElevationNotify`), so the desktop's own
  administrator prompt (OSElevationService + PAM) is what authorizes it;
- from any other caller (root, a real polkit agent): an ordinary interactive
  polkit check for the same action.

**One-time approvals (`RootService.authorize_one_time(sender, action, scope)`).**
A few machine secrets need a fresh approval for each action, never the
administrator window (which the Assistant's `agent.run-privileged` also opens).
Today that is the scope `disk.recovery-key`: showing or replacing this
computer's recovery key and turning automatic unlock back on
([Disk Encryption and Home Storage](disk-encryption-and-home-storage.md) §13).
An elevation token for such a scope never opens the window
(`OSElevationService.syncSessionAgentGrant` ignores it); the RPC spends it
with `armOneTimeGrant`, which sends the session agent a `one-time-grant`
request. The agent forwards it to Root1 (`SessionOneTimeGrantNotify(scope,
expires_at)`, known scopes only, at most 2 minutes ahead) and runs the
matching verb only by spending its own copy; Root1 spends its copy before the
polkit check. Any other caller gets an ordinary interactive polkit check.

The session server reaches these methods only through `Root1ClientService`
(session-agent verbs `system-portal-set`, `system-update-set-preferences`,
`machine-account-authorize`, `remote-agent-enroll`, `remote-agent-clear`; none
is user-first, so the agent also requires its grant). The RPC layer checks the
elevation token first (`settings.system` for portal/update policy,
`account.machine` for account changes). `tests/root1/test_admin_authorization.py`
fails if any Root1 `authorize()` call checks an action whose polkit default is
not `allow_any=yes` without the session agent, other than the machine agent's
own `org.appmage.remote-session.control`.

`SetAiDevicePolicy(name, json)` (2026-12-16) writes the Assistant's device policy
(`settings` or `permission-policy`, a JSON object of at most 64 KiB) into the
root-owned `/var/lib/appmage/ai-agent/`, gated by `authorize_admin` on
`org.appmage.system.configure`; session-agent verb `ai-device-policy-set`, not
user-first. Before this, the folder was mode 1777 and shared by every account.

### Machine-level AppMage Account changes

Joining this computer to an AppMage Account (sign-in with "join", the joining
key), releasing it, leaving the account on sign-out and changing who may
remote-login to it are decided by an administrator of this computer, like
realmd's `org.freedesktop.realmd.configure-realm` (`auth_admin_keep`). The
polkit action is `org.appmage.account.manage-machine` (`allow_active`
`auth_admin_keep`). The chain:

1. `AppMageAccountRpc` / `SupernetRpc` require an elevation token with the
   `account.machine` scope (`helpers/machine-account-admin.js`). The check
   never records an elevation need, so the Assistant never asks for this
   password: its commands say an administrator must approve it in Settings.
2. Root1 `MachineAccountAuthorize` (session agent → `authorize_admin`) is
   called before the portal is asked to release the computer or change a
   remote login, and `RemoteAgentEnroll`/`RemoteAgentClear` check the same
   action when the desktop joins or leaves.

In Settings the controls are behind the Settings lock, like the other
administrator settings (portal URL and update preferences too): the unlock's
token carries `settings.system` and `account.machine`; there is no per-click
prompt. Personal sign-in (relation `personal`: the person's own store, sync and AI)
needs no administrator. A sign-in that joins expires with the administrator's
approval, so joining is never applied after the approval has lapsed.

**Known limit:** the desktop's administrator prompt authenticates the signed-in
person only. A person who is not an administrator is told that an
administrator must do it, signed in as themselves; there is no prompt for
another administrator's password yet (that needs a root-side authentication
helper or a real polkit agent, since an unprivileged process cannot verify
another user's password).

## Identity-bound decisions

Root1 interaction responses retain the real sender UID, session-agent and polkit
checks. After authorization, the owning store re-reads the request and validates
owner, pending state, exact generation and its allowed action **before** invoking
the security effect. The existing reentrant store lock serializes validation,
effect and resolution within the daemon; a concurrent or replayed response is
rejected without a second effect. See Python's
[reentrant lock contract](https://docs.python.org/3/library/threading.html#rlock-objects).
Failed effects do not resolve the request or emit a success event. Authorization
is not held under that lock, so a human approval cannot block store updates.

This is not a cross-file transactional guarantee: if an effect succeeds but the
daemon crashes or its resolution write fails, the effect owner must remain
idempotent on retry. Desktop verification reads the owning interaction state;
opening an approval prompt or dispatching a response is not semantic success.

## The person's own secrets: no elevation, their password again (2026-12-16)

Reading a secret that belongs to the signed-in person and already sits in their
own home is not a privileged operation and never goes through Root1 or polkit:
their session server reads it as them. It is still gated on the person typing
their **login password again** (`helpers/own-password.js` `verifyOwnPassword`:
the PAM helper with the password on stdin, never argv), and refused for any
agent actor before the password is checked. The RPC is `agent: false`,
`sensitive: true`, and its client control is `data-human-only`. Current user:
the sync recovery code (`AccountSyncRpc.syncCode`). There is no per-home
recovery key any more.

## The sign-in screen's display scale: no password, only at this computer

`SignInScaleSet(json)` remembers the scale a person kept in Settings › Display for the sign-in screen. Session-agent
verb `sign-in-scale-set`, user-first; polkit `org.appmage.display.sign-in-scale` is closed to every caller but the
agent, and Root1 also asks logind whether that account has an active, local, graphical session on a seat. Input is
connector names and the scales Settings offers; Root1 reads the screen's identity itself. See
[Sign-in screen display scale](sign-in-screen-scale.md).

## The machine recovery key: Root1 + polkit, administrators only

On a protected install (encrypted `var`, [Disk Encryption and Home Storage](disk-encryption-and-home-storage.md))
the one machine recovery key is a machine secret, stored root-only (0600) at
`/var/lib/appmage/security/disk/recovery-key`. Only Root1
(`appmage_dbus_server/disk_protection.py`) reads or changes it, each method
behind its own polkit action and an `authorize()` call:

| Root1 method | polkit action | Notes |
|---|---|---|
| `DiskProtectionStatus()` | none (status only) | encrypted, reason, TPM-bound, lost, key stored, home-limit mode |
| `DiskRecoveryKeyShow()` | `org.appmage.disk.recovery-key.show` (`auth_admin`, never `_keep`) | rate-limited; the key goes only to the session server's in-memory vault, the page gets a `revealId` |
| `DiskRecoveryKeyRotate()` | `org.appmage.disk.recovery-key.rotate` (`auth_admin`) | add new slot, token, atomic stored copy, then wipe the old slot |
| `DiskTpmReseal()` | `org.appmage.disk.tpm.reseal` (`auth_admin`) | after a lost boot or failed re-seal |
| `UsersSetHomeLimit(user, bytes\|null)` | `org.appmage.users.home-limit` (`auth_admin`) | refused with `HOME_LIMITS_UNAVAILABLE` in full-qgroup mode |
| `DiskRecoveryPasswordReset(username, payload)` (login-screen reset) | greeter caller only, no polkit | an administrator who forgot their password proves this computer's recovery key (`cryptsetup --test-passphrase` with the key on stdin), rate-limited and audited; only administrator accounts can be reset this way |

The session RPCs (`DiskProtectionRpc.showRecoveryKey`, `makeNewRecoveryKey`,
`turnAutomaticUnlockBackOn`) are `agent: false`, `sensitive: true` and
human-only; os-cfg and the Assistant's `os` tool have no recovery-key command
on either side. The key never appears in argv, logs, the clipboard or the
Assistant. Exact method names and the login-reset contract follow the
disk-encryption spec §5.8 and §7.

## Identity-bound process control

Task Manager forwards the sampler's `pid:starttime` key with every signal.
Current-user signalling runs an asynchronous, bounded helper as that user;
all-user signalling retains the elevation/polkit chain and uses the additive
`KillProcessVerified(pid, signal, expectedKey)` method. Both use the same
root-owned Python helper: open a kernel pidfd, compare the observed `/proc`
starttime to the expected key, and signal through that pidfd. A stale key or
missing pidfd support fails closed; there is no numeric-PID fallback for a
verified request. The legacy Root1 method is unchanged for existing callers.
The helper grants no privilege and the kernel still enforces signal permission.
See Python's [pidfd API](https://docs.python.org/3/library/os.html#os.pidfd_open)
and [pidfd signalling](https://docs.python.org/3/library/signal.html#signal.pidfd_send_signal).

AppMageOS does not grant the desktop shell general root access and does not use
`sudo` as an application privilege transport. Privileged product features use
narrow D-Bus methods implemented by the root-owned `org.appmage.Root1` service.
Subsystem changes additionally pass through a per-user session broker, allowing
a successful desktop password prompt to authorize a typed operation without
pretending that a root daemon belongs to the user's graphical session.

The 0.3 [Boxes](linux-boxes.md) providers have separate runtime boundaries.
Wine runs in a rootless container. Android uses the typed Root1 AndroidBox
method, session-agent identity checks and the org.appmage.android.use action.
Generic extension operations refuse the retired android and windows IDs.
Downloads require a unique registry entry with the build's canonical artifact
names. Root1 verifies payload ownership, the image digest and compression
before replacing either archive file. The two renames are separate operations.
This check does not authenticate the publisher or ensure atomic crash recovery.

## Supported guarantee

This design guarantees elevation only for operations explicitly implemented
through this chain. It does not turn an elevation token into an arbitrary-command
capability, and it does not automatically repair features that still use an
older privileged path.

The session broker accepts subsystem install, update, uninstall, enable,
disable, and reset, plus Task Manager's narrowly typed process-control request.
Read-only status and explicitly self-service
operations may continue to use the unprivileged `appmage-rootctl` D-Bus client
directly. Every new privileged feature needs its own typed request, validation,
`appmage-dbus-server` method, polkit action, tests, and build integration.

## End-to-end chain

```text
desktop WebView
  -> privileged RPC carrying a signed, scoped elevation token
  -> OSElevationService verifies the current user with appmage-pam-auth
  -> user-session-server sends the short-lived grant to
     /run/user/<uid>/appmage/session-agent.sock
  -> appmage-session-agent holds the grant only in memory
  -> SubsystemService sends a typed subsystem request over that socket
  -> appmage-session-agent calls org.appmage.Root1 on the system bus
  -> appmage-dbus-server verifies the D-Bus caller executable and systemd cgroup
  -> polkit evaluates the declared action and appmage-dbus-server performs it
```

There are two complementary gates:

1. The RPC token is HMAC-signed, scoped, bound to the authenticated OS user,
   and time limited. It provides an early, user-facing rejection.
2. `appmage-dbus-server` is the enforcement boundary. Protected subsystem methods accept only
   `/usr/bin/appmage-session-agent` running in
   `appmage-session-agent.service`, then make a non-interactive polkit check
   with the server-supplied `appmage.session-agent=true` detail.

An arbitrary caller cannot supply that trusted detail. The server adds it only after
resolving the caller's kernel-backed D-Bus process ID and checking both
`/proc/<pid>/exe` and its cgroup. A direct `appmage-rootctl install ...` call
is denied.

## Authentication and grant lifetime

`OSElevationService.requestElevation()` obtains the username from the trusted
session identity; the browser cannot select another account. The password is
sent on standard input to `/usr/bin/appmage-pam-auth`, a non-setuid Rust helper
that authenticates through the dedicated `polkit-1` PAM service. It is not
written to disk, placed in argv, or forwarded to the D-Bus server.

After PAM succeeds, the backend issues its signed elevation token and notifies
the session agent of the expiry. The agent stores only that expiry in memory.
If the agent is unavailable, token issuance is revoked and the request fails
closed. Restarting the agent or logging out discards the agent-side grant.

The socket is user-owned with mode `0600`. The agent also checks the connecting
process using `SO_PEERCRED` and accepts only the same UID's session server
**main process**: the peer must be in the `user-session-server@<uid>.service`
cgroup *and* its PID must equal that unit's `MainPID` (read from systemd over
the system bus for every connection). The cgroup alone is not enough: Terminal
tabs and unsandboxed Assistant commands are child processes in that same cgroup,
and a `grant` request opens the administrator window on the agent's word, so a
child that could reach the socket could open the window without a password
(found and fixed 2026-12-03; a probe from a Terminal tab was accepted
before and is refused now). It validates subsystem identifiers and exposes
neither a shell nor a free-form command interface. Each connection is served on
its own thread (the grant expiry is shared), so a long operation never blocks
the others.

## Local, shadow, and private sessions

The broker is a systemd user service rather than a root service or WebView
process. This gives remote desktop the same identity boundary as the local UI:

- A local desktop uses the logged-in user's agent and runtime directory.
- A shadow connection controls the already-running desktop and therefore uses
  its user-session server, prompt, socket, and grant. The viewer receives no
  independent elevation authority.
- A private desktop first authenticates through its own PAM/logind session and
  starts the user's normal AppMage services. Portal identity and remote
  transport credentials cannot manufacture an OS elevation grant.

Graphical sessions for the same UID share the systemd user manager and
`/run/user/<uid>`, so the current grant is per UID/user-manager, not per Wayland
compositor. This matches today's policy, which prevents competing private
desktops for the same active username. Concurrent same-UID private sessions
would require a session-ID-scoped socket and grant before they could be enabled.

## D-Bus server structure and rules

The systemd unit is `appmage-dbus-server.service`; its executable is
`/usr/lib/appmage/appmage-dbus-server.py`. The service owns the stable
`org.appmage.Root1` bus name and `/org/appmage/Root1` object path. There are no
compatibility aliases. Development sync installs and restarts only the
canonical service.

The executable is a thin D-Bus facade. Implementations are split under
`/usr/lib/appmage/appmage_dbus_server/` into `subsystems.py`,
`system_control.py`, `machine_agent.py`, `remote_sessions.py`, `users.py`,
`network.py`, and `system_config.py`. D-Bus
decorators, signatures, authorization entry points, helper execution, and
startup restoration remain in the facade so the public wire contract has one
auditable definition. Each domain module receives the facade as its service
context and cannot register a second bus object.

The server validates every untrusted input before doing work:

- privileged subprocesses receive argv arrays and never use `shell=True`;
- subsystem IDs, package IDs, URLs, and remote-session IDs use allowlists;
- extension downloads are SHA-256 checked and integrity tested before use;
- privileged working directories are root-owned and created by tmpfiles;
- self-service methods derive the caller UID from D-Bus and remain limited to
  that caller's resources.

### Ownership boundary

Root1 owns AppMage-specific privileged mutations that do not already have an
upstream policy-aware system D-Bus API. Its modules now include typed user and
group administration (`users.py`), static systemd-networkd configuration
(`network.py`), and AppMage-owned machine configuration such as autologin
(`system_config.py`). These methods are reachable only through the verified
session agent after an administrator elevation grant.

Root1 deliberately does not replace upstream system services:

- iwd remains the Wi-Fi scan, connection, known-network, radio-power, and
  credential-agent owner;
- logind remains the login-session, shutdown, reboot, suspend, capability, and
  inhibitor owner;
- systemd-timedated and systemd-hostnamed remain the timezone and hostname
  owners. The time zone is system-wide; whoever is at the computer (a local and
  active session) may set it without a password (`21-appmage-local-timezone.rules`,
  `org.freedesktop.timedate1.set-timezone` only). A remote or
  inactive session still needs an administrator, and setting the clock, network
  time and the RTC mode keep `20-datetime.rules` (the live user and `wheel`). Settings
  › Date & Time and the installer's region page use the same unprivileged call,
  `OSConfigurationRpc.saveSettings("locale")` → `SystemBusSettingsService.setTimezone`
  (timedated, non-interactive), with no Root1 method, elevation token or sudo, and
  read the zone back. The session server follows the new zone at once
  (`helpers/system-time-zone.js`, timedated's `PropertiesChanged`). Language,
  formats and keyboard are per user (the user's settings and `wayfire.ini`); the
  system locale and keymap are only the greeter's and new users' defaults, written
  at install time, never at runtime. A per-user time zone for remote sessions is
  planned for 0.4;
- greetd and PAM remain the greeter and authentication owners;
- `org.appmage.Installer1` remains a separate installation failure domain;
- root-owned boot preparation remains declarative systemd units.

The Bun services call those native APIs directly over D-Bus. In particular,
power actions first query logind's `Can*` methods and then call `PowerOff`,
`Reboot`, or `Suspend`, preserving polkit and inhibitor semantics. Airplane
mode changes only the iwd and Bluetooth radio state; it must never force wired
interfaces down or restart systemd-networkd.

User administration is systemd-homed-only. The former NOPASSWD
`appmage-userctl` path and the classic `useradd`/`usermod` remote-sync service
are not product privilege transports. Boot and Installer1 may still invoke the
root-only provisioning helper internally while their own trusted root
lifecycle is active, but no user-session caller can execute it through sudo.

Polkit authentication agents belong to user sessions. A root daemon cannot
register itself as the desktop user's agent; that attempt failed with
`Cannot determine session the caller is in`. AppMageOS therefore keeps the
password interaction in the user session and makes the server recognize only the
narrow session broker. See polkit's upstream
[authentication-agent API](https://www.freedesktop.org/software/polkit/docs/latest/PolkitAgentListener.html)
and [authorization API](https://www.freedesktop.org/software/polkit/docs/latest/PolkitAuthority.html).

Elevation grants are never session-wide authentication caches. Each token is
bound to its issuing app, optional window, explicit scopes, user, and expiry;
clients retain it only in the owning component's memory and attach it only to
the privileged RPC being invoked. A still-valid grant cannot make a later
request from another app passwordless. Relocking an app revokes its server
record and recomputes the narrow session-agent grant; locking the desktop
revokes every elevation for the current user. This is stricter than polkit's
`*_KEEP` temporary-authorization behavior and prevents same-origin web apps
from treating browser storage as a privilege vault.

## Rebuild contract

A rebuild is complete only when all components land together:

- `scripts/build-os.sh` compiles `subsystems/web-runtime/session-agent` in the
  standard builder and installs `/usr/bin/appmage-session-agent`;
- `scripts/install-user-session-server.sh` installs its user unit, and the
  desktop shell wants that unit;
- the image includes `35-appmage-session-agent.rules` and the updated D-Bus server;
- `scripts/sync-all.sh` deploys the same binary, unit, and rule to development
  VMs, removes obsolete rootctl sudoers fragments, and reapplies the
  `root:polkitd` rules-directory ownership after factory `/etc` convergence;
- subsystem and system-ui tests reject missing wiring or privileged `sudo`.

The service sandbox denies home access, exposes only its runtime socket path,
permits only Unix sockets, and sets `NoNewPrivileges=yes`.

## Assistant privileged commands

The one deliberate exception to "never expose arbitrary argv": the Assistant's
`run_privileged` tool runs a user-approved command or bash script as root, as a
job in the Assistant's own terminal (the Terminal app's "Assistant" session):
interactive, backgroundable, Ctrl-C works. Every layer narrows it.

1. **Profile** (`PermissionProfiles.js`, `PermissionEngine.js`): only command rules
   with scope `privileged` match `run_privileged`; deny rules of any scope also
   apply. Deny or locked mode refuses at once. Only the built-in kernel log
   rules allow a command; any other allow rule, such as `pacman -S *` or a script saved
   before, has no effect, and a yes holds for one time (2026-12-17). A deny or
   ask pattern applies to any line of a script.
2. **Hard exclusions** (`ai/privileged/PrivilegedCommand.js`, mirrored by
   `appmage_dbus_server/agent_commands.py` and checked case-by-case for parity in
   `tests/agent-privileged.test.js`): for argv, shells and wrappers that would hide
   the real command (`bash`, `env`, `sudo`, `systemd-run`, `xargs`, ...) and inline
   interpreter code (`python3 -c`); for scripts, `sudo`/`su`/`pkexec`/`run0`/
   `systemd-run`/`nsenter`/boot tooling anywhere in the text; for both, raw block
   devices, `/boot`, `/efi`, `/dev/mem`, `/proc/sysrq-trigger`, polkit, sudoers, PAM,
   and AppMage's own privilege chain.
3. **Password**: an approval without an active grant carries
   `elevation: "agent.run-privileged"`. The Assistant opens the OS password dialog
   (`requestElevationForApp`) and passes the token in the RPC context;
   `AIAgentService._acceptElevation` verifies it for app `org.appmage.Agent` and
   that scope, else `ELEVATION_REQUIRED`. The grant lasts 5 minutes
   (`OSElevationService` `SCOPE_TTL_MS`) or one command when "ask every time" is on.
4. **Terminal** (`AgentTerminal.runRoot`): the thread's `root` terminal session (an
   unsandboxed bash; the root process is not sandboxed anyway) runs
   `/usr/lib/appmage/appmage-agent-root-wait <id> <timeout> <description>` as the
   foreground command. The session server resolves that session's `/dev/pts/N`
   (`PtySessionService.ttyPath`: the PTY helper's child shell's stdin).
5. **Session agent** (`session-agent/src/main.rs`):
   - `agent-terminal <json>`: `{id (16-32 hex), tty (/dev/pts/N), cwd (absolute),
     timeout (1-21600 s), argv | script + sha256}`, unknown fields refused; script
     at most 32 KiB. Needs the grant. Calls `Root1.RunAgentTerminal(s)`.
   - `agent-terminal-signal <id> INT|TERM|KILL`: needs no grant (the job was
     authorized when it started and may outlive the 5-minute window). Calls
     `Root1.SignalAgentTerminal(ss)`.
6. **Root1** (`agent_commands.py`):
   - `RunAgentTerminal` authorizes `org.appmage.agent.run-privileged` for the
     verified session agent only (`35-appmage-session-agent.rules`; a direct call
     from the user is refused), re-validates, re-applies the exclusions, checks the
     tty is a character device owned by the caller's UID, and for a script checks
     the SHA-256 of the normalized text against the approved one and stores it as
     `/run/appmage/agent-root/scripts/<id>.sh` (directory root 0700, removed after
     the job). It starts `systemd-run --wait --collect --service-type=exec
     --unit=appmage-agent-root-<id> -p RuntimeMaxSec=N -p StandardInput=file:<tty>
     -p StandardOutput=file:<tty> -p StandardError=file:<tty>` and returns at once.
     The terminal is opened as a plain file, so it never becomes the job's
     controlling terminal and the user's shell keeps its own. A thread waits for
     the unit and writes `/run/appmage/agent-root/status/<uid>/<id>.json` (0644,
     exit code, timed out, duration); statuses older than a day are pruned.
   - `SignalAgentTerminal` needs only the verified session agent and signals
     (`systemctl kill --kill-whom=all`) a running job of the caller's own UID.
   - The journal records `agent.privileged.start`, `.finish`, `.signal` and
     `.refused` with the caller UID, the tty and the argv or the script's SHA-256.
7. **Back in the terminal**: the waiter exits with the job's exit code, so the job
   ends like any command. Ctrl-C reaches the waiter (the foreground process
   group), which prints an OSC 633 `R;INT;<id>` marker; the session server
   forwards it through `agent-terminal-signal`. When the Assistant kills a root
   job it escalates INT, TERM, KILL and never closes the terminal under a running
   root job. If Root1 refuses to start a job, the session server writes
   `$XDG_RUNTIME_DIR/appmage/agent-root/<id>.abandon` and the waiter exits 126.

The exclusions are defence in depth against a misled agent, not a sandbox: a
root command can do anything, which is why each one needs the user's password
and shows the exact argv or the whole script.

## Checklist for a new privileged operation

1. Add a scoped elevation-token check at the RPC boundary.
2. Add a typed session-agent request; never expose arbitrary argv or a shell.
3. Validate every parameter in both the Rust agent and D-Bus server.
4. Add an `org.appmage.Root1` D-Bus method and named polkit action.
5. Require the verified session-agent sender for administrator operations.
6. Install all components through image-build and development-sync paths.
7. Test direct-call rejection, missing/expired grants, successful desktop
   authentication, failure notification, reboot/rebuild presence, and relevant
   local, shadow, and private-session behavior.

Do not add a `NOPASSWD` sudoers shortcut. Migrate an older helper deliberately
to a typed Root1 method instead of treating this broker as general root access.

Remote login (SSH) is a boolean, not a unit name: Settings → Firewall calls
`FirewallRpc.setRemoteLogin` (`firewall.manage` grant), the session agent
forwards only `remote-login-set on|off`, and Root1 `RemoteLoginSet(b)` checks
`org.appmage.remote-login.manage` before `systemctl enable|disable --now
sshd.service`. Reading the state (`RemoteLoginGet`) is unprivileged. Release
images ship it off; development images enable it by preset.

Isolated-egress networks for untrusted guests (cloud-try-compute-pool.md §9.4) are Incus admin
work, which is root-equivalent:

1. `MachinesNetworkRpc.isolate` checks the `machines.network` grant for `org.appmage.Machines`.
2. The session agent forwards only `machines-network-isolate <json>` (typed keys and network name).
3. Root1 `MachinesNetworkIsolate` calls `authorize_admin` for `org.appmage.machines.network`,
   validates every field, and runs one fixed helper with the request on stdin.

The machine agent (`appmage-agent` in `incus-admin`) is the documented trusted exception for pool
hosts. Its job surface is the reviewed `JOB_OPERATIONS` allow-list, with a `job.audit` line per
change.

Task Manager is the first non-subsystem consumer. Viewing all-user process and
system-service inventory requires the signed `system.monitor.all` RPC grant.
Signalling another user's process additionally crosses the session agent to
`KillProcess(pid,signal)`, whose daemon implementation rejects PID 1, invalid
PIDs, and every signal outside the documented allowlist before polkit approval.
