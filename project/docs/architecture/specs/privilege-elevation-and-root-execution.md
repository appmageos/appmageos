---
title: Privilege Elevation and Root Execution
description: The authenticated per-user path from a desktop elevation prompt to narrowly typed root operations.
guide: architecture
version: 0.3.5
last_updated: 2026-12-29
maturity: preview
---

# Privilege Elevation and Root Execution

Root decides. Every `org.appmage.Root1` method declares one authorization class in the Root1
authorization table, and Root1 enforces it: the caller's kernel UID, its administrator role, and a
password that a root-owned verifier checked. A process that runs as the person (session server,
session agent, shell, app) may filter and shape a request; it is never the party that states that a
person approved it or that an account is an administrator. A new method without a class fails
`just sync` and the build.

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

### Modes of folders and files that others reach

Root1, its job workers and the installer run with `UMask=0077`. A mode given to
`mkdir()` or `open()` loses there what it grants to others, and a folder made
on the way to another gets no mode of its own. So:

- A folder or file that other accounts reach is made with
  `appmage_modes.folder()` or `appmage_modes.create()`, which set the mode
  whatever the umask is.
- Everything else is made with a mode for root alone (`0o700`, `0o600`).
  Every folder states its mode.
- Every system unit of ours states its umask: `UMask=0077`, or `UMask=0022`
  with a `# umask: <why>` comment on the line above.
- A folder below `/var` or `/run` that others reach also has a line in
  `tmpfiles.d`, so every boot repairs it.

`scripts/check-shared-modes.py` refuses the rest in the build, in `just sync`
and in `scripts/test-all.sh`. A program with a umask of its own says so in a
`# shared-mode:` comment.

### Root1's authorization table

Root decides. Every `org.appmage.Root1` method has exactly one entry in
`TABLE` (`appmage_dbus_server/authorization.py`), and the `enforce` class
decorator on `RootService` applies it before the method body runs. A method
without an entry is refused.

| Class | Root1 checks |
|---|---|
| `PUBLIC_READ` | nothing: a read that names no person's data; the entry gives the reason |
| `OWN_RESOURCE` | the caller's kernel UID; the method resolves the record and checks its owner |
| `USER_FIRST` | the caller is the session agent, for that account's own things; the entry gives the reason it reaches nobody else |
| `EVERYONE` | the caller is the person at this computer's own screen and nobody else is signed in, there or remotely; otherwise as administrator |
| `ADMINISTRATOR` | the session agent, an account that is an administrator (root or `wheel`), an open approval for that account, and polkit |
| `ONE_TIME` | as administrator, with its own approval that is used once |
| `SERVICE` | a named system account or root |
| `GREETER` | the login screen's account |

- A `USER_FIRST` method is written as if any account could call it: the session
  agent runs as the person, so it shapes a request and proves nothing more than
  the account. Whatever changes the computer for everybody (a restart, a
  subsystem) is `EVERYONE` or `ADMINISTRATOR`.
  `scripts/check-root1-authorization.py` follows each method into its code and
  fails when a method without a password reaches such a change.
- Where polkit asks for the password itself, the action's own default must ask
  too. The same check fails on a default of yes.
- A polkit action that lets anyone in without a password, in any session, is
  listed in `OPEN_ACTIONS` with its reason. The same check fails on one that is not.
- The administrator role is read by Root1 from the account database for the
  caller's kernel UID on every request. An approval alone is not enough.
- The session agent is recognised by a process handle the bus pinned when the
  connection was made (`ProcessFD`), its executable and the exact cgroup path of
  its unit for that UID.
- Some administrator methods also accept a caller that is not the desktop (a
  root service, an administrator's terminal). Polkit then asks in its own way.
- Changing one's own name needs no approval. Changing one's own password needs
  the current password, which systemd-homed or PAM checks as root. Either
  change to another account is an administrator's.
- An approval covers the scopes the person was asked for and nothing else. Each
  administrator entry names the scopes that cover it (`firewall.manage` for the
  firewall, `disk.manage` for formatting).
- Only Root1 opens an approval, and only in the call in which it checked the
  password (`elevation.py`). Every account can close its own.

**System updates and subsystems.** Everybody on a computer runs the same system, so:

| Request | Who |
|---|---|
| look for an update, read its state and history | anyone |
| start or cancel an update, start or stop a subsystem | an administrator |
| restart into an update that is prepared and verified | the person at the screen while nobody else is signed in, otherwise an administrator (`EVERYONE`) |
| add, remove or pause a printer, change someone else's print job | an administrator |
| printing, one's own print jobs, one's own default printer | nobody is asked: CUPS knows whose they are |
| automatic updates | nobody is asked: root's own timer does what an administrator chose in Settings |

**Root1 never waits on its main loop.** One thread answers every request, so one
slow request would hold up everybody's. An authorization question is asked without
waiting for its answer. A method that starts a program or uses the network has a
lane in `authorization.LANES` (`lanes.py`): one worker for each area, so two
changes to one area still follow each other while other areas go on. Code in a lane
reaches the bus only through `on_main`. `BRIEF` lists, each with its reason, the methods
that only have a short word with systemd: signal a unit, start one with `--no-block`, or
start a worker whose unit answers at once (`Type=exec`, and it doesn't wait for the
network). `scripts/check-root1-authorization.py` follows every method into its code. It
fails when one can wait without a lane, and when a `BRIEF` method does anything else that
waits: another program, a pause, or a `systemctl` call without a limit of 15 seconds.

**Every request ends.** polkit's answer is one value, `(authorized, challenge, details)`; an
answer that can't be read, an error or no answer at all is a refusal and an error in the
log, never a yes. A result that can't be sent back ends the request as
`Error.OperationFailed`. In the tests, a stand-in for polkit, homed, logind or the bus takes
the shape of its answers from their interface descriptions (`tests/root1/real_dbus.py`), so
code that expects another shape fails there.

**Every job ends.** The unit of a job runs `appmage-job-ended` when it stops: a record that
still says the job is at work becomes cancelled, paused or failed (`interrupted`). Root1 does
the same for a job without a unit when it is cancelled, and when it starts for jobs that a power cut
ended, also those still queued. Root1, the worker and `appmage-job-ended` change a record under its lock, and
a job that has ended keeps its end. Whoever started a job can cancel it without an administrator (`job-cancel`).

**One-time approvals (`ONE_TIME` entries).**
A few machine secrets need a fresh approval for each action, never the
administrator window (which the Assistant's `agent.run-privileged` also opens).
Today that is the scope `disk.recovery-key`: showing or replacing this
computer's recovery key and turning automatic unlock back on
([Disk Encryption and Home Storage](disk-encryption-and-home-storage.md) §13).
Root1 opens that approval with the password, for at most 2 minutes, and uses it
up with the next matching action, before the polkit check. The RPC spends its
token with `armOneTimeGrant`, and the session agent spends its own copy, so one
password covers one action at every level. Any other caller gets an ordinary
interactive polkit check.

The session server reaches these methods only through `Root1ClientService`
(session-agent verbs `system-portal-set`, `system-update-set-preferences`,
`machine-account-authorize`, `remote-agent-enroll`, `remote-agent-clear`; none
is user-first, so the agent also requires its grant). The RPC layer checks the
elevation token first (`settings.system` for portal/update policy,
`account.machine` for account changes). `tests/root1/test_admin_authorization.py`
runs every administrator entry of the table as a standard account, without an
approval and with both.

`SetAiDevicePolicy(name, json)` (2026-12-16) writes the Assistant's device policy
(`settings` or `permission-policy`, a JSON object of at most 64 KiB) into the
root-owned `/var/lib/appmage/ai-agent/`, an administrator entry covered by
`settings.system`, with `org.appmage.system.configure`; session-agent verb `ai-device-policy-set`, not
user-first. Before this, the folder was mode 1777 and shared by every account.

Root1 and the installer ask polkit by its name on the bus, so a polkit that restarts is asked again without a
restart of Root1. While polkit is away the answer is no. The same goes for every service whose proxy a root
service keeps longer than one request (`tests/root1/test_dbus_answers.py`).

`SetClock(milliseconds)` sets the clock by hand, an administrator entry covered by `settings.system`, with
`org.appmage.system.configure`; session-agent verb `clock-set`, not user-first. It is refused while automatic
time is on. The session agent and the pages know only the time of day at which an approval ends, so Root1 closes
every open approval, everybody's, once the change was asked for, and `SystemRpc.setClock` closes the
session's. Both do so after a failure or a timeout too, because the clock may have changed all the same. For
the same reason `20-datetime.rules` lets no program set the time without a password, an administrator's
neither, nor change `set-local-rtc`, which can set the clock from the hardware clock.

`SetAutomaticTime(on)` turns network time on or off, with the same rule and approval; session-agent verb
`automatic-time-set`, RPC `SystemRpc.setAutomaticTime`. It sets no time itself, so approvals stay open. The answer is
what systemd-timedated has afterwards. Network time belongs to the computer, not to a person's `locale` settings: a
save of that group that would change it is refused (`NETWORK_TIME_NEEDS_ADMINISTRATOR`).

#### The last administrator

This computer always keeps an administrator who can sign in. Root1 refuses a change that would take the last one
away, whoever asks: making them a standard user, taking them out of `wheel`, or removing the account
(`administrators.py`, error `LastAdministrator`).

- **Who counts:** an account in `wheel` that is not locked or expired, has a usable password, a login shell and its
  home on this computer. An account that is just being made or removed doesn't count. When homed doesn't answer,
  the change is refused.
- **One at a time:** every change of an account holds the account lock from reading the record until homed
  shows the new one, also a new name, password or home folder limit. Two requests at the same moment are decided one after the other.
- **One way in:** Settings, the Assistant, `os-cfg` and `appmage-userctl` all run the code in `users.py`. homed's
  calls that make, update or remove an account, a person's own too, and all of AccountsService's are for root only
  (`37-appmage-accounts.rules`). Changing one's own password through homed stays possible.
- **Gate:** `scripts/check-account-groups.py` (build, `just sync`, `scripts/test-all.sh`) fails when other code in the
  image changes, locks or removes an account.

**Automatic login** can start the computer without a desktop when it names an account that can't be signed in. So
`allow_autologin` (`system_config.py`) refuses a homed account (`AutologinNeedsPassword`: its home opens only with the
password) and any other that is missing, locked, expired, without a usable password or without a login shell
(`AutologinNotAllowed`). When homed doesn't answer, nothing is changed. Turning it off always works. `os-cfg autologin`
runs the same code.

A limit that a window shows is a help for the person; the check is Root1's. So Root1 also refuses a home folder limit
below what the person already uses, formatting a drive that belongs to a storage pool, and deleting a group of the
system (a number below 1000).

#### Drives: what is erased, and what never is

Only **Format** erases a drive, and only a whole one, never a single partition: what else is on the drive would go unseen.
A drive joins the storage pool only when it is blank, which means that no known content was found on it; joining never erases one. On an
encrypted computer a drive without encryption can't join. The pool only ever grows to the size of its drives, never shrinks.

Root1 decides (`why_not_erase` in `disks.py`) when the work starts, and the worker decides again with the same code right
before the first write (`_free_to_write`). The worker keeps the drive open from before that check to the end, so its name can't
go to another drive, notes its sequence number before it looks (another card in the same reader keeps the name, not the
number), and gives the programs `/dev/disk/by-diskseq/<number>`, a number no later drive gets (`Disks` in
`removable_media.py`, the same code that opens and closes plugged-in disks). Then it asks the kernel for the drive for
itself alone, which fails when anything uses it. Never erased:

- a drive or partition that is mounted, at any depth, among them the one the system runs or started from;
- one with active swap, an opened encrypted volume, or LVM or RAID at work on it;
- a member of a storage pool or of any group of drives (LVM, RAID, ZFS, Stratis, Ceph, a dynamic volume of Windows and every
  type whose name ends in `_member`), also when that is not in use. A Btrfs or ext file system is asked itself, from its header,
  whether it has a partner: one that isn't connected is seen nowhere else. No answer within five seconds counts as a partner;
- a drive whose WWN another drive has too: it may be one drive over two paths;
- a read-only drive, one that can't be read or tells no size, and a disk without hardware of its own (a volume of a pool,
  a file, a drive of another computer over iSCSI, Fibre Channel, NVMe or USB over the network);
- a drive that is not the one shown, or no longer holds what it held then: the page sends back the `content` value the
  inventory gave with it (identity, size, partitions, file systems and their names);
- a **built-in** drive with another operating system or BitLocker on it. Replacing a system is the installer's work. This is
  judged by marks: the partition a computer starts from (EFI, BIOS boot, extended boot, the boot flag), the types of a Linux root
  or `/usr`, swap next to a Linux file system, the recovery partition of Windows, APFS. A Linux or NTFS file system without
  such a mark is not refused; the question then says that the drive may hold another operating system.

Each drive and each partition has an identity of its own in the inventory (`_distinct`): `lsblk` gives a partition the WWN and
serial number of its drive, and cheap drives share serial numbers.

The worker runs in `appmage-disk-job@.service`. `ProtectClock=` there adds a device rule, and with one rule systemd closes every
device that has none, so the unit names what it opens with `DeviceAllow=`: block devices and `/dev/btrfs-control`.

On a **plugged-in** drive (USB, memory card) another system may be erased; the question then names it. The question always
gives maker, model, size and what is on the drive, and needs a ticked box that is never ticked beforehand, then an
administrator's password. Only a person can start it or answer it. A force option of a `mkfs` program is used only after
these checks. When the work ends early the page says the drive was not formatted, and nothing is opened by the page.

#### How long an approval lasts

An approval, a time-limited permission and a wait after wrong passwords last their time whatever happens to the
clock: network time, the hardware clock or a person can move it. So their end is measured from the computer's
start, sleep included, and never only by the time of day.

- **Root1:** an approval keeps both ends, and is closed when the first one has passed (`since_start_ms()`).
- **Session server:** `endsIn(ms)` gives both ends, `hasEnded()` and `timeLeft()` compare them, `sinceStart()` is
  the time itself (runtime kit, `TimeSinceStart.js`). `expiresAt` is for showing. This covers elevation tokens,
  the wait on the lock screen (`own-password.js`), the Assistant's administrator window, "Allow for 15 minutes",
  approved root and `os-cfg` commands, plans approved until a named time, shown passwords and recovery keys,
  launch tickets, device challenges and the pause after a refused device or camera. A permission without both
  ends counts as over. The session token uses the time of day, because it stays valid across a restart.
- A clock set back never makes any of them longer. One set forward may end an approval early, never a wait after
  wrong passwords.
- The time since the start is not saved, sent to another computer or shown: it begins again at every start.

#### Whose an approval is

An approval belongs to who asked for it. What the person approves for their own work covers their own work. One
given to a request of the Assistant's covers the conversation that asked, one given to an automation covers that
run; each other conversation or run asks for its own. `OSElevationService.coversCaller()` decides it and
`helpers/root-approvals.js` applies it to every request that goes on to root. `helpers/root-requests.js` names
those requests; `tests/root1/test_root_approvals.py` compares it with Root1's own table.
- `scripts/check-time-since-start.mjs` (build, `just sync`) fails when server code that keeps a permission compares
  its end with `Date.now()`.

The session agent still compares with the time of day. Root1 decides after it, so it can only refuse too early.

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
2. Root1 `MachineAccountAuthorize` (session agent, administrator entry) is
   called before the portal is asked to release the computer or change a
   remote login, and `RemoteAgentEnroll`/`RemoteAgentClear` check the same
   action when the desktop joins or leaves.

When the account itself removes this computer, nobody at the computer is asked:
the machine agent calls `MachineRemoved`, whose own action
`org.appmage.machine-removed.clear` only the `appmage-agent` service user has
([Agent Connection Protocol](../design/subsystems/core/supernet/agent-connection-protocol.md)).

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
`sensitive: true`, and its client control is `data-human-only`. Current users:
the sync recovery code (`AccountSyncRpc.syncCode`), a password shown or copied in Wallet, the password
change and the lock screen. There is no per-home
recovery key any more.

### A person's own password

PAM is the only place a password is checked: `appmage-pam-auth`, run as the person asking, for their
own account. No program compares a password with a stored hash, and the gateway checks no password.
The sign-in screen's check is greetd's own.

Wrong answers are counted for the account over every place that asks, one check at a time. After five in
a row the next check waits 15 seconds, doubling, at most 5 minutes; a right answer, or 15 minutes without
a wrong one, clears the count. The wait always ends by itself. A check that could not run is an error of
its own: it never says that the password is wrong and is not counted.

## What a started program gets

The session server is started with values that are its own business, client secrets among them. A program it
starts gets an environment built for it, never the server's:

- `childEnvironment(extra)` (`runtime-kit/ChildEnvironment.js`, also exported by `@appmage/app-sdk/server`)
  builds it from a list of names and families: the person, the desktop, language, network proxy, drivers and
  our own paths. A variable that is not listed does not pass. A new one is added to that list, or given by the
  caller in `extra`. `NODE_ENV` and the values between the server and its gateway are on no list.
- `personEnvironment(extra)` is the same without our own `APPMAGE_*` names, for a shell a person types in
  ([A person's shell](ssh-keys-and-container-interface.md)).
- A name that says secret, token, password, credential or key never passes from the server, listed or not.
  One that a program needs (an elevation token) is given in `extra` by the code that hands it over.
- The server's secrets leave its environment before any other module of it is loaded
  (`session/take-secrets.js`). Code reads one with `serverSecret(name)`.
- On a release image no other program of the account can use `/proc/<pid>` of the session server for its open files,
  working folder, environment or memory (`session/undumpable.js`). That holds for the programs it starts too, already
  for the working folder they start in. They get open folders handed over: `forChild()`, or `cwd` of `confinedTool()`.
  Development images keep `/proc` open, so a mistake doesn't show there: a feature that hands on open folders has a
  test in `user-session-server/tests/unit/closed-server.test.js`, which runs in a closed process.
- A command line, a log line, a unit and a stored file hold no value of the environment. `systemd-run` gets
  `--setenv=NAME`, without the value. Run a command of the person with
  `OSProcessService.runUserCommand` or `launchUserCommand`.
- A start-at-login entry (`desktop/StartupEntries.js`) has one plain `Exec` line: the program and its
  arguments. At sign-in, entries that AppMageOS 0.3.0 or older wrote with an environment in that line are
  rewritten; their other lines, and entries written by anybody else, stay as they are.

`scripts/check-child-environment.mjs` fails the build and `just sync` on a program started with
`process.env` or without `env` (only the programs in its `INHERITS` table may be, each kind with its reason), on a value in `--setenv=`, on `Bun.spawn` without `env` (it passes the environment the server
was started with, deleted variables included), on a secret read from `process.env` and on a path through the server's own `/proc/<pid>`.

## Writing to a started program

A program can end, or close its input, before it has read what it is given. The failed write is an event on the input
stream. One that nobody listens to is an uncaught error: the session server logs it and goes on, but whoever asked for the
work never hears of it and may wait for ever. A program without such a safety net ends.

- Server code reaches the input of a program only through `childInput(child, onError)` (`runtime-kit/ChildInput.js`,
  also exported by `@appmage/app-sdk/server`). It listens before anything is written.
- The caller still gets a clear failure: from the program's exit, or from `onError` where a program could end well
  without having read its input (the keyring's `systemd-creds`).
- A program that is missing, or whose folder is, never runs and so never exits. Code that waits for the end of a program
  also listens to its `error` event and ends the wait there.

`scripts/check-child-input.mjs` fails the build and `just sync` on any other use of a program's `stdin`.

## No shell between a value and a program

A program is started with its arguments as a list. `OSProcessService` refuses a command given as one line. A shell
gets a fixed script only, and values as its arguments. The `Exec` line of a desktop entry is read by
`helpers/desktop-exec.js`, so a file name or an address is always one argument. `scripts/check-shell-commands.mjs`
fails the build and `just sync` on anything else in the server code; its `ALLOWED` table names the exceptions, such
as the Assistant's shell tool, with their reasons.

An identifier becomes a file name only through `idPath()` (`runtime-kit/PlainId.js`), which takes plain names only.

Folders that every account can write, such as `/tmp`, hold no known names: a program makes a new random folder there
or uses its account's `XDG_RUNTIME_DIR`. No program, library or plugin is loaded from there.
`scripts/check-security-denylist.mjs` checks both.

## What root reads to decide

A root program takes its decisions only from files that root alone can write. State it shares with an
account lives in a folder of root's: the account's group may read it and the sticky bit keeps each file
with its maker. Root opens such a file by descriptor without following links and checks its owner, and
replaces it by renaming a new file over it; it never changes the owner of a path inside a folder an
account can write. An identifier from a caller is a plain name: letters, digits, `.`, `_` and `-`,
starting with a letter or a digit. Remote sessions do this in `appmage_dbus_server/remote_state.py`.

## The sign-in screen's display scale: no password, only at this computer

`SignInScaleSet(json)` remembers the scale a person kept in Settings › Display for the sign-in screen. Session-agent
verb `sign-in-scale-set`, user-first; polkit `org.appmage.display.sign-in-scale` is closed to every caller but the
agent, and Root1 also asks logind whether that account has an active, local, graphical session on a seat. Input is
connector names and the scales Settings offers; Root1 reads the screen's identity itself. See
[Sign-in screen display scale](sign-in-screen-scale.md).

`SetPowerMode(mode)` chooses performance, balanced or power saver, in Settings, in quick settings and when the battery
is low. Session-agent verb `power-mode-set`, user-first, no password; polkit `org.appmage.power.mode` is closed to every
caller but the session agent, and Root1 requires that the account is at this computer's own screen. That is whom
power-profiles-daemon itself allows, but it can't recognise the session server, which belongs to no login session. No
polkit rule opens the daemon's own action to other programs.

`MonitorBrightness(json)` reads (`{"output"}`) or sets (`{"output", "percent"}`) an external monitor's brightness, verb
`monitor-brightness`, under the same rule with its own action, `org.appmage.display.brightness`. Root1 finds the I2C
bus from the connector's own device and sends only the two brightness messages to address 0x37; no bus, address or code
comes from the caller. No person or app gets access to `/dev/i2c-*`. See
[Monitors](../design/ui/monitors.md#6-picture-settings-task-1027).

`RemovableMedia(action, volume)` opens (`mount`), closes (`unmount`), ejects or tidies up a disk that was plugged in from
outside. Session-agent verb `removable-media`, user-first; polkit `org.appmage.media.removable` is closed to every caller
but the session agent. Root1 requires that the account is at this computer's own screen and refuses every disk the system
uses. The work runs on its own thread, because writing out the last data can take minutes. See
[Removable Media](removable-media.md).

## The login screen: its own account writes it, an administrator changes it

Everybody who uses this computer sees the login screen, so no account may change it for the others. Its settings
(`/var/lib/appmage/greeter.json`) and its picture (`/var/lib/appmage/wallpaper/`) belong to the login screen's own
account, `greeter`, and nobody else can write them. That account notes the last name used and, when the picture
rotates, fetches the next one while the login screen is shown. Every account can read them: the lock screen shows
the same picture.

Everybody else asks Root1, through the session agent (polkit `org.appmage.login-screen.manage`):

| Method | Verb | Who |
|---|---|---|
| `LoginScreenSet(json)` | `login-screen-set` | An administrator with an open `settings.system` approval. Light or dark alone: the person at this computer's own screen, without an approval, so the login screen follows their style |
| `LoginScreenPictureSet(fd)` | `login-screen-picture-set` | An administrator with an open `settings.system` approval |

Root1 accepts known settings only and keeps the ones a request does not name. It opens no path a caller names: the
session agent reads the picture as that person into a sealed memory file, and Root1 takes nothing else. A picture is
at most 40 MB and must be a JPEG, PNG, GIF, WebP or AVIF by its first bytes. A refusal reaches the person; nothing
reports a change that was not saved.

### Photos on the sign-in screen

Requirement: the sign-in screen can show a person's photo beside their name, and only when that person wants it. A home
can't be read before its owner signs in, so a copy is kept in `/var/lib/appmage/sign-in-photos/<uid>.png`, root's and
readable by every account.

- **The person decides.** "Show my photo on the sign-in screen" in Settings > My Account stands beside the photo, with
  the sentence that everybody at this computer sees it. It is on for a newly chosen photo. A photo from before this
  switch is never copied by itself. Replacing or removing the photo takes the copy away first.
- **Settings draws the picture anew** as a PNG of 256 x 256, so no place or camera data goes with it. Root1 never decodes
  it: it takes a sealed memory file of at most 1 MB and checks the first bytes, the size in the header (at most 512 x
  512) and the closing bytes.
- **The initial is always the fallback**: no photo, a broken one, an error.
- The copy goes with the account, and is cleared again before a UID is given out anew.
- The sign-in screen shows photos only for the accounts it lists. If a computer ever hides that list, it must show no
  photo before the name is typed.

| Method | Verb | Who |
|---|---|---|
| `SignInPhotoSet(fd)` | `sign-in-photo-set` | A person, for their own account: the file is named by the caller's kernel UID, and no other can be named |
| `SignInPhotoRemove(uid)` | `sign-in-photo-remove` | A person for their own (no UID). Another account's: an administrator with an open `settings.system` approval |

**A folder every account may add to** is sticky (mode 1777), and `SHARED_FOLDERS` in
`scripts/check-security-denylist.mjs` names it with its reason. The build fails on any other one, and on a file or
folder every account can change.

**A store every account reads** (AI models, assets) belongs to root. An entry gets its name only when root has
hashed the content itself: the name is the hash, or the hash is on a list in the system image. The caller never
supplies the expected value, and root reads the caller's file with the caller's rights
(`appmage_storage_server/shared_store.py`).

## Administrator or standard user

Settings > Users changes the role of an account through `SystemRpc.updateUserPrivileges` and Root1's
`UserManage` (action `privilege`, class administrator): the caller must be an administrator and give their
password. The change puts the account into or out of the administrator groups and nothing else. System
accounts are refused.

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
verified request. `KillProcess(pid, signal)` for callers without a key also signals through a pidfd.

**What the computer can't run without is never ended**, an administrator's request included: the first process, the
root helper, sign-in (greetd, logind), homed, the system bus, and an installation, first start, disk change or
update at work. `needed_processes.py` is the one list. It names systemd services, because only root decides which
service a process runs in; a process name proves nothing. Root1 asks it while it holds the pidfd, for both methods
(error `NeededByComputer`). A process whose service can't be read counts as needed. Continuing a paused process
(SIGCONT) is always allowed.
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

Turning an extension off or removing it takes its files out of `/usr`. `appmage-subsystemctl` first asks
`extension_use.py` who uses one of them: as program, library, script or open file, in any account. The extension's own
`appmage-<name>-*.service` units don't count, they are stopped with it. When there is one, nothing is changed and
Root1 answers `InUse` with the names. An extension whose files can't be listed while it is part of the running system
is kept too (`UseUnknown`); after a restart a damaged one is no longer merged and can be removed. The same question before an update of an extension is planned for after 0.4.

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
  -> the password prompt: OSElevationService sends the password and the scopes to
     /run/user/<uid>/appmage/session-agent.sock
  -> appmage-session-agent passes the password to Root1 on a pipe
     (SessionElevationAuthenticate)
  -> Root1 checks the account's role, has PAM verify the password and opens the approval
  -> SubsystemService sends a typed subsystem request over that socket
  -> appmage-session-agent calls org.appmage.Root1 on the system bus
  -> appmage-dbus-server verifies the D-Bus caller executable and systemd cgroup
  -> Root1 checks the method's entry in the authorization table, then polkit the declared
     action, and appmage-dbus-server performs it
```

**A refusal keeps its reason.** D-Bus carries the name of an error (`org.appmage.Root1.Error.LastAdministrator`)
apart from its text. The session agent answers with both (`error`, and the last part of the name as `code`), and
the clients of the agent put the name in the error's `type` (`helpers/root-refusal.js`). Server code asks
`rootReason(error)` and never looks for a name in the text; `tests/root-refusal-reasons.test.js` fails on it. A page
gets a code of its own and says the sentence in the person's language. When the answer was lost or came too late, the
change is "not confirmed", never "failed".

There are two complementary gates:

1. The RPC token is HMAC-signed, scoped, bound to the authenticated OS user,
   and time limited. It provides an early, user-facing rejection.
2. `appmage-dbus-server` is the enforcement boundary. Its authorization table
   (above) requires the account's administrator role and an open approval that
   Root1 itself gave, accepts only `/usr/bin/appmage-session-agent` running in
   `appmage-session-agent.service`, then makes a non-interactive polkit check
   with the server-supplied `appmage.session-agent=true` detail. The session
   agent's own checks filter requests; they decide nothing.

Root1 adds that detail itself, after it has looked up the calling process and its
unit. The detail says which program is asking. It does not say that the person
agreed, so no administrator action rests on it alone: the role and the approval
are checked as well. A direct `appmage-rootctl install ...` call
is denied.

## Authentication and grant lifetime

The dialog and its wording are the desktop's. The decision is Root1's:

1. `OSElevationService.requestElevation()` sends the password and the requested
   scopes to the session agent. The account is the session's own; the browser
   cannot select another.
2. The agent writes the password into a pipe and calls
   `SessionElevationAuthenticate(h password, s request)`. The request is
   `{"scopes": [...], "digests": [...]}`; `digests` is optional.
3. Root1 checks the caller, that its account is an administrator, and reads the
   password (at most 4096 bytes, the pipe must end within 5 seconds).
   `password_check.py` gives it on standard input to `/usr/bin/appmage-pam-auth`,
   which authenticates through the `polkit-1` PAM service. This runs on a worker
   thread, so Root1 keeps serving.
4. On success Root1 opens each scope for that account (UID and homed UUID): 15
   minutes, 5 for `agent.run-privileged`, 2 for a one-time scope. It answers with
   the expiry of each, and the session server's token never outlives them.

The password is never written to disk, put in argv, logged, or sent as a D-Bus
string. One attempt at a time is checked for an account. After five wrong
answers in a row Root1 waits before it asks PAM again (15 seconds, doubling, at
most 5 minutes); after 15 minutes without a wrong answer the count starts again.
During the wait Root1 answers `TooManyAttempts` with the seconds left, and the
dialog says when to try again. This wait is the limit for homed accounts. For an
account with a local password `pam_faillock` also counts (10 wrong answers lock it
for 60 seconds). A password that an administrator sets anew clears that count, for
every kind of account. A password helper that does not end is stopped after 25 seconds,
and Root1 does not wait more than 2 seconds for it to go. Each attempt is in
the journal as `elevation.password` with the UID, the scopes and the outcome.

`SessionElevationRevoke(s keep)` closes every approval that `keep`
(`{scope: expiry}`) does not name; it can shorten one, never lengthen or open
it. The session server calls it when an app locks its controls, a token is
revoked, or the desktop locks. If the agent or Root1 can't be reached, the
request fails and no token exists.

The socket is user-owned with mode `0600`. The agent also checks the connecting
process using `SO_PEERCRED` and accepts only the same UID's session server
**main process**: the peer must be in the `user-session-server@<uid>.service`
cgroup *and* its PID must equal that unit's `MainPID` (read from systemd over
the system bus for every connection). The cgroup alone is not enough: Terminal
tabs and unsandboxed Assistant commands are child processes in that same
cgroup. It validates subsystem identifiers and exposes
neither a shell nor a free-form command interface. Each connection is served on
its own thread (the approvals are shared), so a long operation never blocks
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
`/usr/lib/appmage/appmage_dbus_server/`, one module for each domain (for
example `users.py`, `firewall.py`, `remote_sessions.py`). Who may call a method
is in `authorization.py`, approvals are in `elevation.py`, and slow requests
wait in `lanes.py`. D-Bus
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
  that caller's resources;
- a Root1 method that names a stored record resolves it to a `Resource` and passes
  `auth.authorize` before it reads or changes anything, including records it finds
  by reference. Record identifiers are made by Root1.

For storage that means: a drive, sync policy or backup names only an account of its
own owner, when it is made and again each time it runs (`store.account_for`). One
identifier comes from outside: the mirror of an Online Account keeps that account's
id (`AccountStore.create_with_id`), which is accepted when it is unused or already
the same person's. A record that names another person's account is listed with the
reason `account-other-owner`, and Settings says what to do.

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

## polkit rules

A rule returns YES only for `subject.local && subject.active`, or for one named
service user and the specific actions that service needs. Group membership alone
never returns YES for a new rule. One action covers one kind of effect.

`tests/polkit-rules.test.mjs` runs every rule against every kind of caller and
holds the full list of what each gets without a password, with the reason where
it is not the person at the computer. A new grant fails it until it is listed.

Restart, shut down and suspend need no password for the person at the computer
and for the session server (`user-session-server@<uid>.service`, by the unit polkit
reads from the calling process), which has no login session of its own and asks the
person first. The login screen's power menu works the same way. Any other service or
background program, and a remote (SSH) or inactive session, gets logind's defaults. Going on
over a block, such as the one the installer holds while it writes the disk,
always needs an administrator.

## Sockets

Access to a socket is by owner, group or a broker, never mode 0666. The display
of a virtual machine (`/run/incus/<machine>/*.spice`) is its screen, keyboard and
mouse: `appmage-incus-permission-watch` opens it to the group `incus-admin`
and to nobody else, members of the group `incus` included. Whoever is in
`incus-admin` controls every machine through Incus itself, so its members are not
kept out of each other's displays. `scripts/check-security-denylist.mjs` fails on a
file, folder or socket every account can write, unless its table gives a reason.

## Services that run as root

A system service of the image runs as its own account (`User=` or `DynamicUser=`). One that stays running as
root says why in its unit, `# runs-as-root: <reason>`; `tests/test_system_hardening.py` fails on a unit without
the line. No PAM file of the image has `nullok`: an account without a password can't answer an administrator
prompt.

The session server and the session agent mark themselves undumpable at start: other programs of the same account
can't attach to them or read their memory. Development images leave that open for debugging.

## Kernel baseline

`/usr/lib/sysctl.d/60-appmage-hardening.conf` is part of every image
(`tests/test_system_hardening.py`):

| Setting | Stops |
| --- | --- |
| `kernel.yama.ptrace_scope=1` | a program attaching to another program of the same person, except its own children |
| `kernel.kptr_restrict=2`, `kernel.dmesg_restrict=1` | reading kernel addresses and the kernel log without rights |
| `kernel.unprivileged_bpf_disabled=1`, `net.core.bpf_jit_harden=2` | loading kernel programs without rights, and shaping compiled ones |
| `kernel.kexec_load_disabled=1` | replacing the running kernel, which would pass by Secure Boot |
| `fs.protected_symlinks`, `_hardlinks`, `_fifos`, `_regular` | planting links and files in shared folders such as `/tmp` |

Left as systemd sets them: unprivileged user namespaces (Boxes, WebKit's sandbox
and Flatpak need them), `fs.suid_dumpable` (crash reports; only root reads them)
and `kernel.sysrq` (sync only).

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
   (`OSElevationService` `SCOPE_TTL_MS`) in that conversation, a short series the person allowed; the
   password dialog says that it covers the other commands too. When
   "ask every time" is on, the approval names the waiting request's root commands by
   digest (`approvedRootJobs`), and Root1 runs exactly those, once each. A plan with
   several root commands asks once, and a second approval adds to what the first has
   left.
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
     the SHA-256 of the normalized text against the request. When the approval names
     digests, the job's own (`job_digest`: the script, or the exact argv) must be one
     of them and is used up. A script is stored as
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

## Root and folders a person can write

Root does not open by name anything below a folder a person can write: a home, a runtime folder, a mounted
drive. Such work runs as that person (`systemd-run --uid`), or through descriptors opened with `O_NOFOLLOW`.
Where root is needed, the program runs in a unit that sees nothing but that folder. A check that returns a
path is an early, clear refusal and nothing more, because the folder can change after the answer.

Storage tools follow this in `appmage_storage_server/tool_unit.py`. `scripts/check-root1-authorization.py`
fails on a storage tool that does not say whose rights it has, or that is root without a reason.

## Checklist for a new privileged operation

1. Add a scoped elevation-token check at the RPC boundary.
2. Add a typed session-agent request; never expose arbitrary argv or a shell.
3. Validate every parameter in both the Rust agent and D-Bus server.
4. Add an `org.appmage.Root1` D-Bus method, a named polkit action, and the method's
   entry in Root1's authorization table.
5. For an administrator operation, name the approval scopes that cover it in that entry.
   `scripts/check-root1-authorization.py` fails the build and `just sync` when a method has no
   entry, an entry is incomplete, a module asks polkit itself, an own-resource method never
   compares the record's owner, a store takes a new record's identifier from its caller, or a
   method can wait on Root1's main loop (give it a lane). It also fails when the session agent
   wants the administrator window for a verb that Root1 gives to its owner, or the reverse.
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
3. Root1 `MachinesNetworkIsolate` is an administrator entry with `org.appmage.machines.network`,
   validates every field, and runs one fixed helper with the request on stdin.

The machine agent (`appmage-agent` in `incus-admin`) is the documented trusted exception for pool
hosts. Its job surface is the reviewed `JOB_OPERATIONS` allow-list, with a `job.audit` line per
change.

Task Manager is the first non-subsystem consumer. Viewing all-user process and
system-service inventory requires the signed `system.monitor.all` RPC grant.
Signalling another user's process additionally crosses the session agent to
`KillProcess(pid,signal)`, whose daemon implementation rejects PID 1, invalid
PIDs, every signal outside the documented allowlist, and the processes the computer needs ("Identity-bound process control").
