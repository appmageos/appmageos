---
title: Dev Instance Tooling
description: The single, canonical way to create, run commands on, fetch logs from, and tear down dev/test machines — QEMU VMs and real SSH-reachable hardware alike — and the rule agents must follow when extending it.
guide: architecture
version: 0.2.1
last_updated: 2026-12-25
maturity: preview
---

# Dev Instance Tooling

VM startup launches the existing SPICE/accelerated QEMU path in a detached
session with no terminal input. `nohup` alone is insufficient: QEMU installs a
SIGHUP handler, so closing the launching tool's PTY can otherwise terminate it
after a misleading successful startup message. Session detachment
does not change display/GPU selection, disks, guest login or clipboard channels.
No automatic GTK/software fallback is applied. See
[setsid](https://man7.org/linux/man-pages/man1/setsid.1.html).

`just sync --help` (or `-h`) lists the current scopes and native additions
without taking the deployment lock or contacting an instance. Help is not an
admission grant; source checkpoints and instance reservations still apply.

A sync reaches the machine that was named, or none. An instance this checkout
doesn't know is refused (in a git worktree `.runtime` has to be a link to the
main checkout's runtime), a missing development key is refused instead of a
password question, and a lost connection is reported as that.

For independent package sync, a first migration or changed launch entrypoints
requires `--shared-component-api` and an exclusive whole-instance sync lease.
Ordinary `--app <id>` updates compare the installed source-derived loader entry
before copying or deleting any files. Missing/stale loader metadata fails with
`APP_PACKAGE_LOADER_NOT_ADMITTED`, rather than reporting a successful copy while
the native app still imports a removed flat component. Unchanged app metadata
does not require unrelated packages or shared runtime to be redeployed.

`just sync --instance <name> --desktop-audio-only` deploys the reviewed
AudioEngine/owning-settings/strict-reader and Quick Settings audio/binding
closure, including its shared overlay owner, generated agent assets and
coordinated runtime refresh. No
native compilation, Root1 restart or unrelated app renderer is included. It
rejects mixed scopes/restart overrides. Use a frozen source and sync reservation,
then verify session/readiness before an independent test reservation.

`just sync --instance <name> --desktop-widgets-only` deploys only Canvas's
component-owned command/state fields, its actual Notes child, existing shared tracked-launch helper, desktop launch owner,
Canvas/Widget/Note models and escaping helper, then refreshes
the runtime. It does not deploy shared UI bases, app/backend changes or compile
native code. Mixed scopes and restart overrides are rejected. Source freeze,
exclusive reservation and exact post-sync target readiness remain mandatory.
`just test-desktop-widgets-live <instance> <uid> notes-overflow` creates and
closes 31 owned Notes through the same semantic commands, independently checks
that all earlier archives survived, restores one through the mounted gallery,
checks harmless quoted IDs with the production gallery/checklist DOM renderer,
and removes only owned fixtures. Full original layout/archive fingerprints must
match after cleanup; it never restores a whole stale user layout.

`just test-desktop-system-icons-live <instance> <uid>` checks Home/Trash
semantic visibility and launch plus real mounted double-click/context-menu
Open/Hide. It refuses an existing Files window or popup, restores the exact
two Files navigation storage keys, layout and owned window/popup inventory,
and does not treat native launch as destination folder readiness. This tests
only system shortcuts, not every desktop file or launcher.

`just test-desktop-window-controls-live <instance> <uid>` reuses one mounted
Window Controls applet (or creates an owned runtime fixture without saving panel
customization), operates only on an owned Calculator window and verifies
native maximize/restore/minimize/close post-state. It checks a mounted human
dispatch refusal and typed literal alert, recovery, native stale-target refusal
and literal title rendering. Original applet/window/preferences must match after
cleanup. Runtime fixture proof is not marketplace installation qualification.

`just test-desktop-clock-zones-live <instance> <uid>` checks the production
renderer and configuration form in an isolated, temporary real-WebKit owner.
It asserts bad-zone refusal before preference writes, following-widget refresh
and valid-zone recovery, then removes its owned DOM and scratch. It does not
install marketplace content or edit the user's widget layout; it is a safety
regression test, not full clock automation qualification.

The reviewed `--desktop-popovers-only` closure includes the shared
`ComponentBase` error-observer API required by those panel bindings. It remains
a source-frozen, reservation-gated deployment, not a general app migration.

`just test-desktop-clock-config-live <instance> <uid> [clock|world|world-install]`
uses an owned widget to verify existing semantic configuration, independent
saved readback, layout-normalization preservation, invalid/stale refusal and
the mounted human form. `world-install` discovers trusted catalog identity and
temporarily installs it only if no existing widget/favorite would be affected.
It restores exact original layout/content membership and removes owned completed
tasks; no account/location permissions or weather-network delivery is claimed.

`just test-desktop-shortcut-launch-live <instance> <uid>` checks existing app
shortcut semantic, mounted double-click and context Open on owned Calculator
windows. It refuses an existing matching window/shortcut or user popup, locks
native/controller identities, waits for actual app readiness independently and
restores all original layout/windows. It does not qualify arbitrary desktop files.

`just test-desktop-system-widget-live <instance> <uid>` verifies owned System
Status metric selection (including empty), exact saved and mounted membership,
invalid/stale refusal and actual Configure/checkbox/form bindings. It restores
the full original layout and removes only the owned widget/scratch. No process
actions, hardware mutations or cross-hardware sensor accuracy claims.
Optional `settings` mode instead tests the four retained System Status shortcuts
through semantic and mounted buttons, exact native and ready internal view state;
it refuses an existing Settings window and closes only owned launches. No Settings
values are changed. This is not the metric-preference test repeated.

`just test-desktop-widget-favorites-live <instance> <uid>` checks existing Clock
shortlist membership semantically and via the mounted gallery star, reached from
the existing Manage Widgets context-menu item. It owns/cleans exact menu/gallery
and restores full original layout/favorite order. Other user composers refuse
setup; no content installation/removal or widget creation occurs.

`just test-desktop-icon-alignment-live <instance> <uid>` exercises existing
Align Icons through the semantic command and mounted desktop context menu.
It uses one owned registry shortcut when needed, checks saved/rendered placement,
rejects stale workspace, and restores the original layout/positions. It refuses
to overwrite a concurrent layout update. No file movement or drag/drop is tested.

Files, Terminal and Text Editor now use manifest-derived package sync:
`just sync --instance <name> --app <app-id>`. First relocation/shared changes
need explicit `--shared-component-api` admission, an exclusive sync reservation,
source review and post-refresh readiness. The former `--app-contract-only`,
`--shared-tabs` and `--terminal-native` paths are retired and fail before
transport; native helper changes use the normal explicitly admitted dev sync.
No OS image build is implied.

Files' package owns its renderer/models, not the shared filesystem, transfer,
archive, Tasks or PTY services. An explicit relative component module URL
includes the embedded TerminalPanel dependency in source planning without a
handwritten app deployment list. Shared source changes still require admission.
Native fd/ripgrep remain image dependencies; old installations must be checked
for those tools before claiming native search works. The retained pinned native
preparer is not a rolling guest package-manager path or automatically part of
an isolated package sync.

`just test-files-live <instance> <uid> migration` owns an exact Files window,
refuses existing Files controllers/windows, snapshots both navigation preference
keys before launch, exercises actual package children/commands/search/human view
binding, checks stale refusal/remount, and closes only its own native identity.
It restores the original raw preferences and deletes only its owned temporary
folder. This is package migration evidence, not exhaustive Files qualification.

`just test-desktop-cloud-sync-live <instance> <uid>` requires a test reservation
and proves cold popup state, existing internal tabs through semantic commands and
human bindings, canonical refresh, stale-target refusal and exact dismissal.
It does not alter storage records/accounts or start transfers. The shared-control
sync includes Cloud Sync plus the Screenshot/recording source closure required
by its shared host and panel; it is still not an unrelated-app/full-image sync.
For Cloud Sync-only iterations, `just sync --instance <name>
--desktop-popovers-only` deploys only the reviewed shared popup host, Cloud Sync
component/Feature, Tasks component/Feature, typed TaskRunner RPC/history adapters,
transfer/publication dependencies and agent assets, followed by the coordinated
runtime refresh. The interaction ordering fix is copied and Root1 restarted before
exposing decision responses. It does not compile native code or copy unrelated
app/backend sources. Freeze all included owners; reserve
sync first, verify readiness, then explicitly transfer to a test reservation.

`just test-desktop-tasks-live <instance> <uid>` checks an owned Background
Operations popup's cold canonical state, mounted shared Refresh button, missing
Root1 pause controls, stale-target rejection and exact dismissal. No existing
job/history/decision is mutated. Process effects and real native approval are
separate pending qualification gates; host tests are not substitutes.
`owned-controls` uses one bounded2GiB nonzero fixture, requiring at least6GiB
plus headroom free before setup, with1MiB setup memory. It independently checks
private-stage pause/resume byte effects and cancellation settlement, native
mounted parity and exact source/history/fixture cleanup. Read/refresh retries
only a pre-admission COMMAND_BUSY; it never replays an unknown mutation.
Outputs, including failures, are retained under `.runtime/test-artifacts`.
No unrelated active producer, PID signalling, native decision or global clear.
Optional `owned-history` creates one uniquely owned temporary folder/copy task,
verifies real contents and the owning task outcome, removes only exact owned
terminal task IDs and checks unrelated history unchanged. It never calls global
Clear History, sends process signals or resolves a real user decision.

For App Center/catalog testing after a VM was started with `--no-osportal`,
maintainers with a local OSPortal checkout start its dependency graph with
`just dev-portal-start` (a maintainer recipe, absent from a public clone)
without restarting the VM or changing its endpoint. It shares the VM launcher's
startup helper. Re-query the
installed provider after startup; service launch alone is not catalog readiness.

## The rule, stated first

`just test-browser-live <instance> <uid>` proves Browser package mounting,
native URL readback, real Back/Forward button dispatch, owned private tabs and
bookmarks, lazy shared-host Find and lightweight New Tab contributions, strict
target refusal and fresh remount. It serves only synthetic loopback pages,
refuses existing Browser windows/controllers/native tabs and user popups, and
checks normal Browser storage fingerprints unchanged after owned cleanup.
It requires an exclusive test reservation and an admitted package/shared-host
deployment. This is structural migration evidence, not external-site, password,
download, permission, media or exhaustive browser-security qualification.

`just test-settings-live <instance> <uid>` owns a unique Settings window and
refuses existing Settings windows/controllers. It checks package mounting,
actual human/semantic sidebar search, read-only panel loading, locked view,
invalid/stale refusal, optional SDK public/private boundaries, fresh remount and
cleanup. It restores the consumed `settings.activeTab` key without changing
saved settings or approving elevation. Its artifact records exact target and
launch observations; this is structural migration evidence, not exhaustive
hardware/account/admin qualification. Requires an exclusive test reservation.

`just test-mail-live <instance> <uid>`, `just test-chat-live <instance> <uid>` and
`just test-agent-live <instance> <uid>` provide package migration proof using an
owned empty-account/conversation/thread app window under an exclusive test lease.
They verify semantic/human bindings, incarnation errors and remount cleanup,
not provider sends or exhaustive application qualification. Their canonical
package docs describe scope. Shared source admission includes the common theme
when app-private CSS is relocated; genuine cross-app rules stay shared.

For an unplugged external runtime volume left mounted with ext4 `shutdown`,
first confirm the mount is still failed; a healthy readable mount needs no recovery.
`just recover-dev-runtime --instance <name>` inspects the exact repository
runtime symlink, existing fstab UUID and named workspace VM. Explicitly authorized
`--apply` stops only that validated VM and restarts the configured mount/automount
through normal systemd/polkit authorization, then checks the existing registry.
It does not replace the registry, repair a filesystem, force unmount, kill other
processes or restart the VM. Use an exclusive instance reservation and obtain
user authorization first: unsaved guest state may already be lost after device
removal. A failed authorization/busy mount is a stop condition, not permission
to bypass host policy. Never run fsck on a mounted/in-use filesystem.

`just test-desktop-dock-native-live <instance> <uid>` uses two owned Calculator
windows, refusing existing Calculator windows. It verifies mounted icon
minimize/restore/cycle, actual hover-preview activation and stale-incarnation
refusal against independent native state. Original windows, focus and pins are
preserved; exact owned windows/previews/scratch are removed before success.
Requires a test reservation and reviewed dock source deployment. This is native
dock action coverage, not autostart/custom/elevated menu qualification. The
popup scoped deployment includes OsDesktopDock for this existing path.

**`just` is the only path an agent or human uses to create, control, or
inspect a dev/test machine.** Never hand-roll a `qemu-system-x86_64`
invocation, a one-off `ssh`/QGA script, or a throwaway screenshot tool.
If a new capability is genuinely needed, it gets wired into this surface
in the same turn it's created — never left as a bare script invoked
directly. This document is the current, authoritative description of
that surface; it carries no historical narrative on purpose — if you
want the story of why a decision was made, look at the relevant task doc
or the git history, not here.

## The model: one kind of thing, two types

A **dev instance** is either:

- **`type: vm`** — a QEMU-backed virtual machine, local to this host.
  Has a real lifecycle: created, started, stopped, deleted. Backed by a
  persistent copy-on-write disk overlay and its own UEFI NVRAM.
- **`type: hardware`** — a real machine (a laptop on the bench, anything
  reachable only by SSH). No QEMU process, no disk lifecycle to manage —
  `create` just registers connection info, `delete` just deregisters it,
  `start`/`stop` are no-ops (we don't control its power state, only
  whether we hold an SSH connection to it).

Every instance has a **name**, and every command that targets one takes
an explicit `--instance <name>` (or `--name <name>` for `instance`
itself). There is no implicit default instance. A shared, mutable
"active instance" pointer used to exist and was a real, repeated source
of commands silently hitting the wrong machine when more than one was
running — it is gone, on purpose, and must not be reintroduced.

## The commands

Recipe arguments never reach the host shell as text: the Justfile sets `positional-arguments` and recipes use `"$@"`/`"$1"`, or `{{quote(args)}}` where a script takes one joined string (`run`/`logs`/`write`/`pull`), never a bare or quoted `{{param}}` (2026-12-08 a `|poweroff` inside `just run` arguments ran on the host); `just check-justfile` enforces it.

### App code and native programs belong together

`just sync -a` sends app code only. The administrator's password goes from the app code through the session agent
to Root1, so the three must be from the same version: with an older session agent every administrator prompt fails
("The session privilege agent is unavailable"). `just sync -a` therefore refuses a machine whose session agent is
older than this request (0.3.0 images and before); run the full `just sync` once. The helper programs in
`/usr/lib/appmage` aren't sent either: copying in Files needs `appmage-clipboard-offer`, so on an image from before
it Files can't copy until a full sync. The full sync copies files under
`/etc` such as the network's and the firewall's rules but doesn't put them to use: reboot after it.

### Command execution and uncertain outcomes

`just run` dispatches each command at most once. For a VM, SSH fallback is
allowed only when the QGA socket is absent before dispatch. Once QGA execution
is attempted, a nonzero guest status or transport failure is returned without
SSH replay. A lost acknowledgement may mean the command already ran: inspect
state before deliberately retrying. SSH establishes its control connection
before dispatch but never replays a dispatched command, including exit 255
(which OpenSSH also uses for transport errors). This is not an exactly-once
execution guarantee; it is an automatic-replay prohibition. See the
[OpenSSH exit status contract](https://man.openbsd.org/ssh.1#EXIT_STATUS).

Every QGA connection must synchronize with a unique `guest-sync-delimited`
token before sending its first actual request. Discard stale responses until
the matching echo arrives; drain-only is insufficient after a client timeout.
The [QEMU guest-agent protocol](https://www.qemu.org/docs/master/interop/qemu-ga-ref.html#command-guest-sync-delimited)
requires this boundary. `just` clients serialize each complete execution or
file-transfer operation per socket; uncertain execution is never replayed.
Scoped sync stores a guest staging path only after validating its exact temporary
directory shape, so an unrelated response can never become a cleanup target.

```
just instance create --name <n> --type vm       [--image-kind dev] [--installer] [--headless]
just instance create --name <n> --type hardware --host <ip> [--user root] [--port 22]
just instance update --name <n> [--host <ip>] [--user root] [--port 22]
just instance start  --name <n> [--no-osportal]
just instance stop   --name <n>
just instance delete --name <n> [--force]
just instance list
just instance usb-attach --name <n> --usb VENDOR:PRODUCT
just instance usb-detach --name <n> --usb VENDOR:PRODUCT

just run   --instance <n> -- <command...>
just logs  --instance <n> [unit] [--follow] [--boot <n>]
just screenshot --instance <n> [region]          # not yet migrated -- see Known gaps
```

`start --no-osportal` skips host OSPortal dependency startup for that boot only,
without changing the saved instance configuration. Use it for local app/UI
qualification that does not need portal provisioning. It does not disable guest
networking or substitute a portal URL. A normal start still honors saved policy.

USB hotplug uses the instance's registered monitor socket, requires a running
VM and verifies the device in QEMU's device tree before reporting success.
Attach requires exactly one matching connected host device and existing
read/write permission for the QEMU user; it never changes host permissions.
It does not reboot the VM or persist the attachment across boots. Detach only
addresses the tooling-owned device ID for the supplied vendor/product pair.
Reserve the instance before changing its hardware. USB device assignment
uses [QEMU's typed USB host device](https://www.qemu.org/docs/master/system/devices/usb.html),
not a free-form monitor command exposed to callers.

For a temporary DHCP address change when the runtime registry mount is
unavailable or read-only, prefix `just run` with
`APPMAGE_INSTANCE_HOST_OVERRIDE=<ip>`. `just sync` uses its existing
`VM_SSH_HOST=<ip>` override. Persist the address later with `just instance
update --name <n> --host <ip>` once the registry is writable again.

`just instance list` is cross-checked against real process state for
`type: vm` (matches the instance's own boot-overlay filename in the
process list — never a bare `qemu-system-x86_64` match, which would hit
every running instance at once).

### Logging in: `just instance login`

A reboot, `dev-reset-to-live` or a compositor restart leaves an instance at
the login screen. Agents log back in themselves:

```bash
just instance set-login-secret --instance laptop --user alex   # once, by the user, at a terminal
just instance login --instance laptop [--user alex] [--switch] [--timeout 90000]
just instance clear-login-secret --instance laptop [--user alex]
```

- The password lives only on the development host, in
  `.runtime/dev-login/<instance>/<user>` (git-ignored, so never part of a
  commit or image; directory 0700, file 0600). `set-login-secret` reads it
  from the terminal without echo, twice, and refuses without a terminal, so
  agents cannot set it.
- `login` streams it over stdin (QGA `guest-exec` `input-data` when
  `QGA_STDIN=1`; the SSH channel for hardware) into
  `os-cfg ui login --user <u> --password-stdin`, so it never appears in a
  command line, log or output. UI Controller results show password fields as
  `***`.
- `os-cfg ui login` (`src/bin/ui-login.js`) checks the logged-in desktop
  sessions (`loginctl`; seat0 wayland `user` class):
  - that user already logged in → success, nothing typed;
  - another user logged in → refused, or logged out first with `--switch`
    through `DesktopSessionRpc.requestAction {action: "logout"}`.

  Then, on the greeter's `login` surface it confirms the native greeter
  bridge, picks the user, verifies the pick, types and submits in one batch.
  Success means a new desktop session for that user and its `desktop`
  surface ready. A shown "incorrect password" fails only if no session
  appears within 12 s, because the page shows it 3 s after submitting even
  while a slow systemd-homed unlock is still running.
- Without `--user`, the instance's only stored user is used.

### Opening the lock screen: `just instance unlock`

```bash
just instance unlock --instance laptop [--user alex]
```

`login` can't open a lock screen: the user is still signed in. `unlock` types the stored password into it with a
virtual keyboard, like a person at the machine, so it works on dev and release images. The password takes the same
way as for `login` (stdin only) and PAM decides. `scripts/lib/instance-type-secret-guest.py` runs as root for that
moment and is not installed.

- It types only while the accessibility service reports that the focused element is the password field of
  `/usr/bin/shell --lock-mode`, and asks again before every key. If the field loses the keyboard, typing stops, nothing
  is sent (exit 2), and what was typed is removed once the field has the keyboard again.
- One attempt. A wrong password isn't repeated, because repeated failures lock the account (exit 1).
- `login` on a release image works the same way at the login screen, because scripted access to that page is off
  there. It chooses the account first and types only when the screen shows that account.
- Not locked: succeeds without typing. Only instances in the owner's allow-list; only the `us` keyboard layout.

### Answering an admin password prompt: `just instance auth-prompt`

On a **release image** the dialog list below doesn't exist, so it takes two steps:

```bash
just instance auth-prompt --instance laptop            # saves a picture of the screen; no password is sent
just instance auth-prompt --instance laptop --look <id> --requester "Settings" --purpose "Manage storage"
```

- Only the administrator dialog is answered, as on dev images: in English, for this user, and not after it refused a
  password. A Wi-Fi or app password dialog is refused, and so is a page in an app's window that looks like the dialog:
  the compositor must not list the dialog among the ordinary windows.
- The agent looks at the picture and passes on what the dialog says: which app asks and for what. The tool doesn't
  tell those words itself. It refuses when the dialog doesn't say them.
- A look counts once and for 5 minutes. It refuses when the dialog's words changed since, or more of the screen than
  the clock and the text cursor.
- The password is typed as for `unlock`: only into the password field of that dialog, asked again before every key.
  It stops when the field loses the keyboard. The real dialog appears and PAM decides; the image has no weaker setting
  for this.
- The picture is in `.runtime/auth-look/` (0600) and is deleted after the second step, whatever its result. Without a
  second step it stays until the next look at that instance: delete it, because it can show what else is on the screen.

Since 2026-12-09, on dev instances, agents may answer the
administrator password dialog ("Administrator Privileges", the elevation
prompt behind `OSElevationRpc.requestElevation`), so demo recordings and
tests do not wait for the developer. What follows is the way on dev images. The
secret is never seen by the agent.

```bash
just instance auth-prompt --instance default [--user alex] [--wait 30] [--expect settings.system]
```

- **Which secret:** the one the developer stored with `set-login-secret`
  (above). The tool streams it over stdin exactly as `login` does
  (`QGA_STDIN=1` / the SSH channel) into
  `os-cfg ui auth-prompt --user <u> --password-stdin`. It never appears in a
  command line, a log or the tool's output; error text is scrubbed of it.
  Agents never open, print, copy or move the file.
- **Through the real dialog:** every shell process on a dev image exposes
  its open native dialogs on a root-only socket,
  `$XDG_RUNTIME_DIR/appmage/native-dialogs/<pid>.sock`
  (`shell/src/dialog_automation.rs`, compiled in only with the cargo feature
  `dev-dialog-automation`, which release builds never have; `SO_PEERCRED` uid 0, directory 0700;
  no listener without `/usr/lib/appmage/development-mode`). `os-cfg ui
  auth-prompt` (`src/bin/ui-auth-prompt.js`) lists them, picks the user's
  open administrator prompt and asks the shell to type the password into
  the dialog's own (masked) field and click its own Continue button. The
  attempt then takes the dialog's normal path: page validator →
  `OSElevationRpc.requestElevation` → `appmage-pam-auth` (PAM `polkit-1`).
  No polkit rule, token or RPC skips authentication, and a person watching
  sees the dialog fill in and close.
- **Only admin prompts:** the shell answers only transactional password
  dialogs (admin elevation). Alerts, confirmations and app secret prompts
  (e.g. a Wi-Fi password) are never answered.
- **Refuses** (exit 2) when the instance is not one of the authorized dev
  instances (the allow-list in the tool), the instance doesn't
  answer (asked before the secret is sent),
  no secret is stored (it tells the developer to run `set-login-secret`), the
  prompt is for another user (its declared user or the shell process's
  uid), or `--expect` matches none of the prompt's action ids (its
  elevation scopes, e.g. `settings.system`, `firewall.manage`,
  `account.machine`).
- **Reports** JSON: `result` (`authorized` / `failed`), `actionIds`,
  `polkitAction` (`org.appmage.os.elevate`), `app`, `source` (the asking
  page) and `attempts`. Exit 0 authorized, 1 failed (wrong password: the
  dialog stays open for the developer), 3 nothing pending within `--wait`.
- **Shot lists:** a `{"auth": {"expect": "firewall.manage"}, "timeout": 120}`
  step waits until a prompt opened during the shot list, asking for that
  action, is authorized (`shot-runner.js`; it reads dialog states only).
  A recording run answers each `auth` step on the host with
  `just instance auth-prompt` while the take runs.
  `os-cfg ui auth-prompt --user <u> --list` shows the dialogs without
  reading a password.

#### In an app's live script

`APPMAGE_LIVE_PASSWORD=1 just test-app-script <instance> <uid> settings/tests/live/administrator.live.mjs` answers the dialogs
that the script announces itself, with `PASSWORD MAY BE GIVEN <action id>: <what for>` on stderr just before it opens one.
`scripts/just/live-password.sh` is the only place that does this. It calls `auth-prompt --expect <action id>`, answers only
`settings.system` (Settings' own unlock), and nothing more after an answer that did not work. The recovery key, joining or
leaving an account and the mesh stay with a person.

### Answering Wallet's own question: `just instance wallet-prompt`

Wallet asks for the person's login password before it shows or copies a saved
password. That question is part of Wallet's window, not the administrator
dialog, so `auth-prompt` never answers it. A test that proves showing and
copying with an entry of its own needs this answer:

```bash
just instance wallet-prompt --instance default [--user alex] [--wait 30] --entry "Made up 1"
```

- **Same stored secret, same way as `unlock`:** it goes over stdin to a root
  program on the instance, which types it with a virtual keyboard. PAM decides
  as for a person. Nothing in Wallet knows about this tool, its window stays
  sealed for scripts and the Assistant, and no grant or check is skipped.
- **One question only:** the focused element must be the field "Login password"
  on Wallet's own page of the system origin, in the desktop shell, and the
  question must be to show or copy exactly the entry in `--entry`, in English.
  This is asked again before every key.
- **Refuses** (exit 2) on a release image, on an instance that is not on the
  allow-list, on a locked screen, for exporting a keyring, for another entry,
  and when the question already refused a password. One attempt; a wrong
  password is exit 1, no question within `--wait` is exit 3.
- **Use it only for an entry the test made itself.** The answer holds for two
  minutes in that Wallet window, so the test closes the window at its end.

### Moving the real pointer: `just instance pointer`

```bash
just instance pointer --instance default                 # bottom-right corner pixel
just instance pointer --instance laptop --at 0.5,0.5 [--uid 1000]
```

Moves the active seat0 session's pointer (or `--uid`'s session) to X,Y, given
as fractions of the screen. It works the same on `type: vm` and
`type: hardware`: `scripts/lib/instance-pointer-guest.sh` is streamed to the
instance over `run.sh` and calls the instance's own
`appmage-remote-inputd --move-pointer X Y`. That is a one-shot mode of the
remote-input daemon, using the compositor's `zwlr_virtual_pointer_v1` the
same way remote viewers do. Recording runs park the pointer before
every take so no hover tooltip is recorded. On a VM, the host mouse moving
inside the SPICE window moves the pointer back.
`just test-remote-input-pointer` checks the move in a headless Wayfire.

VM captures always include the pointer. `appmage-compositor-prepare` gives
virtual GPUs software cursors (`WLR_NO_HARDWARE_CURSORS=1`), so the pointer is
drawn into every frame and a capture's `cursor_mode=hidden` cannot remove it.
Physical GPUs use hardware cursors, so there hidden captures leave it out.
Takes on a VM therefore depend on parking the pointer. The VM setting
(`/etc/appmage/compositor-cursor`) is left at software for now (2026-12-10).

### Trying the apps end to end: `just test-apps-live`

`just test-apps-live --instance <n> [--app <id>] [--changed [--since <ref>]] [--rerun]` runs every app's live
checks on one instance and prints a table per app: passed, failed, not run. It needs the instance for
itself. The checks are those of kind `live` in each app's `tests/qualification.json`; there is no
second list. `scripts/qualify-app.mjs` runs each of them, here and for a release.

A check whose job needs an administrator names the question in the plan (`"administrator": "system.monitor.all"`).
While it runs, only that question is answered, with `just instance auth-prompt` and its rules.

- **Not run is not passed.** An ability without a live check, and a job whose script lacks one of
  its four cases, is shown as not run. The exit code is 0 only when everything passed, 1 when
  something failed, 3 when something was only not run.
- **A failure comes with a picture** of the screen, taken when the case failed. Results and pictures
  are in `.runtime/app-live/<time>/`. On the instance they lie in the run's own private folder, together
  with the script, and are removed after they were fetched: they show the person's screen.
- **Every check's last result is kept** in `.runtime/app-live/results/<instance>/<app id>.json`, with the
  commit, the image and a fingerprint of the app's code, scripts and plan. It is written after each check,
  so a run that was cut off loses only the check it was in.
- **`--rerun`** repeats only what failed, what changed and what never ran. A check is left out when none of
  its cases failed on the same fingerprint and the same image; its saved result is shown again, and "not
  run" stays "not run". The fingerprint is the one of `just qualify-app`: the app's files with everything
  they import, and the sources its plan names. Server code that the plan doesn't name isn't in it, so run
  everything once without `--rerun` before a release.
- **What is on the machine** is not checked against the commit. Sync the commit first, then test.
- **`just app-status [--app <id>]`** puts these results together with each app's plan, specification,
  guides, translations, changelog and tasks: one page per app and `index.md` in `.runtime/app-status/`.
  A result of older code is shown as "older", and nothing unknown counts as passed. What a complete app
  needs is in [Application Structure and Control](../design/subsystems/web-runtime/app-spec.md), "When an
  app is complete".
- **The result of a check** is the last JSON object it prints, on one line or over several. A check starts
  with its app closed and closes it again, so that the next one can open it from the launcher.
- **`--changed`** takes the files changed since `--since` (default `master`), also those not committed
  yet. A file in an app's folder picks that app. Any other file that ends up on the system picks all
  apps. Markdown and `project/` pick none.
- **`--scripts --since <branch>`** needs no instance. It names every new or changed ability that no
  live check covers, and fails if there is one. Run it before a merge into that branch. It compares
  what the catalogue says about an ability, so it doesn't see a change that is only in the code.
- **Release images** refuse clicks, typing and scripts from outside (`RAW_UI_DISABLED`), and that
  stays so. There the scripts open the app without the launcher and run only the Assistant's cases
  and those that need no click. Every other case is shown as not run, so a release image never gets
  exit code 0. The person's cases need a development or test image built from the same commit.

How to write a script is in [Application Structure and Control](../design/subsystems/web-runtime/app-spec.md), section 9.
`just test-app-script <instance> <uid> <app>/tests/live/<name>.live.mjs [app id]` runs a single one while you write it;
the app id is for a script that several apps share. A script may import helpers beside the library
(`./<name>.mjs` in `scripts/test/`) and its own app's (`../helpers/<name>.js`): both come along.

#### The store's jobs need a portal made for tests

`app-center/tests/live/store.live.mjs` publishes, reviews, installs, rates and takes down two small apps. It never uses
the public store: it runs against a test portal on the instance and says "not run" without one. Any portal does that
speaks the store's API, listens on `127.0.0.1` and has a private folder (mode 0700) with `portal.json`:

```json
{ "url": "http://127.0.0.1:4999", "accounts": [{ "email": "…", "password": "…" }, { "email": "…", "password": "…" }], "decisions": "/root/store-test/decisions.sock" }
```

The first account publishes, the second is a customer. Both are made for the run and signed in to nothing else.
`decisions` is a Unix socket for the store's reviewer: `POST /` with
`{ "decision": "approve" | "reject" | "request-changes" | "pull", "appId": "…", "reason": "…" }` decides about the newest
submission of that app and answers `{ "ok": true }` or `{ "error": { "message": "…" } }`.

```bash
APPMAGE_LIVE_STORE=/root/store-test just test-app-script <instance> <uid> app-center/tests/live/store.live.mjs
```

The script points the computer at the portal with `appmage-rootctl system-portal-set` and back again at the end. It
doesn't start when the account is signed in to a store or has apps from one.

### Pulling a VM's network cable: `just instance network`

```bash
just instance network off --name default     # the guest sees its link go down
just instance network on --name default      # the link comes back
just instance network status --name default
```

For offline and reconnect checks (first-run spec §2): it calls the QEMU monitor's
`set_link` on the VM's own network card from the host, so nothing in the guest is
touched, as when a person pulls the cable. While the link is off, SSH cannot reach
the VM: use `APPMAGE_RUN_VIA=qga just run …`. Nothing is persisted; a VM restart
brings the link back. Never `ip link set … down` inside the guest for this: it cuts
`just run` over SSH and needs QGA to undo. Checked live 2026-12-16: the connectivity
signal went offline and back within 5 s each way.

### Plugging a virtual USB stick: `just instance usb-drive`

```bash
just instance usb-drive plug --name default [--size 32G] [--fresh]
just instance usb-drive unplug --name default
just instance usb-drive status --name default
```

For the installer's "set up a USB drive" path without a physical stick: it hot-plugs a
removable `usb-storage` device on the VM's `qemu-xhci` controller through the QEMU monitor,
backed by `.runtime/vm-disks/usb-stick-<name>.qcow2`. The guest sees a real pendrive arrive
(`TRAN usb`, `RM 1`, model "QEMU HARDDISK"). The file survives unplug and VM restarts;
`--fresh` recreates it empty. Checked live 2026-12-16 on `default`.

### Several monitors: `--outputs 1-4` (2026-12-17)

`just instance create --name multi --type vm --headless --outputs 2` gives the guest's one
`virtio-vga-gl` device two heads (`max_outputs=2`; Virtual-1 and Virtual-2 in the guest). The value is
stored as `outputs` and `start` passes it to `run-vm.sh --outputs`.

QEMU reports every head after the first as disconnected until a viewer enables it, and headless runs
have no viewer. So switch it on once per boot, then start a new session (Wayfire finds the output at start):

```bash
just instance monitor enable --instance multi     # the second head, Virtual-2; --connector for another
just instance login --instance multi              # after logging out
just instance monitor unplug --instance multi     # the session sees the monitor removed
just instance monitor plug   --instance multi     # and back
just instance monitor status --instance multi     # connectors, and the compositor's list; works on hardware too
```

`plug` and `unplug` go through `wlr-randr`: the output is destroyed and created as with a cable, but stays
listed as off, so remembered arrangements per set of monitors need a real cable. The `monitor` command is tested
against a fake instance only, not yet on a VM. Without any VM, `just test-multi-monitor` runs the real shell on headless
outputs in the builder container.

It starts at 1024x768. Saving both monitors in Settings > Display sets mode, position and scale, which
makes mixed-scale tests possible. Screenshots per monitor: `grim -o Virtual-2`. Checked on
a remote test VM with 125% + 200%; not yet started on a local VM.

### A virtual TPM 2.0: `--tpm` and `just instance tpm`

```bash
just instance create --name enc --type vm --headless --tpm   # or: just instance tpm enable --name default
just instance start  --name enc
just instance tpm status  --name enc
just instance tpm clear   --name enc      # VM stopped: the next boot sees a new, empty TPM
just instance tpm disable --name enc      # no TPM from the next start; the state is kept
```

For encrypted-install testing ([Disk Encryption and Home Storage](disk-encryption-and-home-storage.md)
§11). `--tpm` is stored in the registry (`tpm=true`) and `start` passes it to `run-vm.sh --tpm`,
which starts one `swtpm socket --tpm2 --terminate` per instance and gives QEMU
`-chardev socket,id=chrtpm,… -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-crb,tpmdev=tpm0`
(`scripts/lib/vm-tpm.sh`). `enable`/`disable` take effect at the next start.

- **Device.** `tpm-crb`, the TPM 2.0 CRB interface: what libvirt picks for TPM 2.0 on x86_64 and
  what laptop firmware TPMs (AMD fTPM, Intel PTT) expose. OVMF measures the boot into it and the
  guest binds `tpm_crb`. `APPMAGE_VM_TPM_MODEL=tpm-tis` switches to the FIFO interface.
- **State** lives in `~/.local/state/appmage-vm-tpm/<name>/` (0700; `APPMAGE_VM_TPM_DIR`
  overrides the parent), not under `.runtime`. Ubuntu's AppArmor profile for `/usr/bin/swtpm` only
  lets it write under the real path of `$HOME`, `/tmp` or `/var/lib/swtpm`, and `.runtime`
  resolves to the external dev-data disk, where swtpm is denied (`apparmor="DENIED"
  operation="mknod" profile="swtpm"`, seen 2026-12-17). The state is a few KB. `--ephemeral`
  gets a throwaway state dir that is removed on exit.
- **Lifecycle.** swtpm exits when QEMU closes its control connection; `run-vm.sh` also kills it on
  exit, and `instance stop`/`start` stop a leftover one (matched by its pid file and state dir,
  never by name). `run-vm.sh` refuses to start next to a live swtpm on the same state.
  `delete` removes the state.
- **`clear`** refuses while the VM runs, then empties the state dir: the TPM's seeds are gone, so
  everything sealed to it stops unsealing, as after a firmware TPM clear or moving the disk to
  another machine. This is how the recovery-key prompt is forced.
- **Host requirement:** `swtpm` (Ubuntu/Debian/Arch package `swtpm`), checked with 0.7.3.
- **Checked live 2026-12-17** (throwaway headless VM, dev image 0.3.0-alpha.1, live boot):
  `/dev/tpm0` and `/dev/tpmrm0` present, `tpm_crb_acpi MSFT0101:00` in dmesg, TPM version 2,
  `systemd-analyze has-tpm2` → `yes` with firmware/driver/system/subsystem/libraries all `+`.
  A `systemd-creds encrypt --with-key=tpm2` credential decrypted after a VM restart, and after
  `tpm clear` plus a restart failed with "TPM key integrity check failed. Key most likely does not
  belong to this TPM." Tests: `scripts/test/vm-tpm.test.sh` (argv, swtpm lifecycle, registry,
  `tpm` actions, with QEMU and swtpm stubbed), run by `just test-instance-tooling`.

### Two local VMs on one LAN: `just instance lan`

```bash
just instance lan attach --name default  --address 192.168.77.10/24 [--segment 1]
just instance lan attach --name meshpeer --address 192.168.77.11/24
just instance lan status --name default
just instance lan detach --name default
```

Each local VM's own network is QEMU user mode (SLIRP): it reaches the host and
the internet, but two VMs never see each other and both are `10.0.2.15`.
`attach` hot-plugs a USB network adapter (`usb-net` on the VM's `qemu-xhci`,
so q35's missing PCIe hot-plug slots don't matter) over the QEMU monitor,
backed by a loopback-only multicast socket (`230.77.0.<segment>:47700`). It
then brings the adapter up in the guest with the given address, finding it by
MAC (usb-net changes the first byte, so the other five are matched). Every VM
on the same segment shares one Ethernet broadcast domain. It is idempotent
and needs no root on the host. Nothing persists: the adapter is gone after
the VM restarts, and `detach` removes it earlier. Used for the mesh's
two-machine LAN checks (mesh P1-AC4/AC12). `type: vm` only.

A second VM for such checks is an ordinary instance
(`just instance create --name meshpeer --type vm --headless`); start it with
`--no-osportal` when the host's OSPortal is not wanted. `run-vm.sh` now runs
its `sudo chown` of `dist/` only when something there is not owned by the
user, and tolerates a missing sibling checkout (a git
worktree), so a VM starts from a session without sudo.

### Remote VMs and USB installs on a KVM host

The maintainers also run dev VMs on a remote KVM host with remote-VM tooling
kept in the private repository (`just instance remote-vm`);
`just instance usb-install`, which installs onto such a guest from its USB
stick, depends on it.
Such a guest is registered as an ordinary `type: hardware` instance whose
host and port are the KVM host's address and a forwarded guest SSH port, so
`run`, `write`, `pull`, `logs`, `sync`, `login` and `screenshot` work on it
unchanged. A public clone does not have the remote-VM tooling.

Such a VM runs without the host's graphics card: it gets a plain virtio
display and draws in software, because a fault in the card's driver can stop
the whole host. `configure --gpu` asks for the card. It is not kept: the next
`configure` without `--gpu` gives it up again. `install` brings the setting to
the host; until then `start` refuses, and also while the launcher on the host
is an older one that always uses the card. `status` shows it as `GPU=`. A result that depends on drawing speed or on the card says which of the
two it was measured with.

USB sticks for a disposable remote VM are emulated from a file on the KVM
host, never one of its real devices: `just instance remote-vm stick-plug
--name <n> --stick <id> [--size 2G]`, `stick-pull` (as if pulled out by hand;
the data is kept), `stick-throttle … --read-mbps <n> --write-mbps <n>
--write-iops <n> | --off` for a slow stick, and `stick-delete --confirm <n>`
once the VM is stopped. A new stick is empty: format it in the guest.

## Transport: picked automatically, never chosen by the caller

`just run`/`just logs` resolve the right transport from the instance's
`type`, so callers never need to know or care:

- `type: vm` → QEMU Guest Agent (QGA), over a per-instance socket
  (`/tmp/qemu-ga-<name>.sock`). Fast, no network path needed inside the
  guest.
- `type: hardware` → persistent, auto-reconnecting SSH
  (`scripts/lib/ssh-control.sh`, `ControlMaster`/`ControlPersist` —
  one handshake per instance, not one per command).

Root signs in over SSH with the checkout's key (`.runtime/ssh/appmage-dev`, made
by the first build, its public half in the development image), never with a
password. No tool here sends one. The rule holds for every image and is checked
by `tests/test_sshd_release_config.py`. A machine set up from another checkout
needs this one's public key in `/root/.ssh/authorized_keys`.

## Why this is plain shell exec, not RPC

`just run`/`just logs` execute plain commands over QGA/SSH. They are
**deliberately not** routed through this OS's own application-level RPC
surfaces (`os-cfg rpc call ...`, `InstallerRpc`, etc.). Use those RPC
surfaces directly only when the thing under test *is* the RPC surface
itself (verifying `InstallerRpc.createErasePlan` actually works end to
end, for example). For ordinary dev-loop work — check whether a file
landed correctly, read a log, confirm a systemd unit's state — plain
shell is simpler, and doesn't require the app layer to already be
healthy, which matters most exactly when it isn't.

## Headless, GL-accelerated, by design

`--headless` boots with `-display egl-headless`, giving the compositor
real GPU acceleration via a host DRM render node
(`/dev/dri/renderD*`) — no SPICE/VNC client ever needs to connect. This
is not the same as `-display none` (which leaves an accelerated GPU
device with no GL context provider at all and fails outright). There is
exactly one supported non-interactive display mode; there is no
unaccelerated fallback (`--graphics qxl` was removed 2026-08-22 —
confirmed live it crash-loops this OS's compositor, not a safe headless
option).

A headless VM has a sound card without a host behind it (`-audio driver=none`):
apps in the guest play and record as usual, but nothing reaches this
computer's speakers and nothing is heard through its microphone. Only an
interactive VM uses the host's sound.

Screenshot/log/exec tooling never depends on what's attached to the
QEMU display output in the first place — `screenshot_fix.py` runs `grim`
*inside* the guest over QGA and shares the result back via a 9p mount, so
headless vs. interactive makes no difference to it.

## File layout this creates

```
.runtime/
  instances.json                    # the registry -- scripts/lib/instance-store.sh owns this file format
  boot-<name>-<image>.raw.qcow2      # type=vm: persistent COW disk overlay
  <any of these>.kept-<date>         # an older disk, UEFI settings or TPM state, kept instead of deleted
  OVMF_VARS_<name>.fd                # type=vm: UEFI NVRAM
  instance-<name>.log                # type=vm: boot/run-vm.sh output
  dev-login/<name>/<user>            # login secret from `just instance set-login-secret` (0600; agents never read it)
~/.local/state/appmage-vm-tpm/<name>/  # type=vm, --tpm only: swtpm state, socket, pid, log (not .runtime: AppArmor)
/tmp/qemu-ga-<name>.sock             # type=vm: QGA socket
/tmp/qemu-monitor-<name>.sock        # type=vm: QEMU HMP monitor socket
.runtime/vm-disks/installer-target-<name>.qcow2   # type=vm, --installer only (APPMAGE_VM_DISK_DIR overrides)
```

### A VM's disk is never deleted by itself

A disk overlay holds the difference to the image it was made from. After the image is built anew, the
overlay no longer fits, but it may hold accounts and work. So:

- Which image a disk was made on is noted beside it (`<disk>.base`: the image's size, date and a sum over
  parts of its content). `just instance start` compares that at every start and stops when the image is
  another one. It names the disk, its size and its date, and changes nothing. A disk from before this
  note goes by the file dates once, and then gets the note.
- There are two ways on. `just instance start --name <n> --fresh-disk` keeps the old disk, its UEFI
  settings, its virtual TPM and, with `--installer`, the old target disk under a new name with the date,
  and makes new ones. Or put the image the disk was made on back in its place, with its own date
  (`cp -p`), and start again.
- `just build-os` refuses to replace an image that a running VM uses, and names the disks of stopped VMs
  that fit only the image it replaces.
- The test scripts (`installer-e2e.sh`, `test-upgrade-e2e.sh`, `upgrade-e2e-boot-clone.sh`,
  `cold-boot-vm.sh`) delete only files that the same run made. Any other file in their way is kept in
  the same manner. `boot-pendrive.sh` uses a folder of its own for each run.
- `just instance delete` is the one command that deletes a VM's state. It prints every file it deletes
  and leaves the kept ones.

All of this is in `scripts/lib/vm-disks.sh`; use it in every script that makes or replaces such a file.
`scripts/test/vm-disks.test.sh` fails on a script that deletes one directly. Kept files take up space:
`just instance list` says how many there are and how large. Remove them by hand once nobody needs them.

## Where Rust build output lives

All build output goes into `.runtime`, which is a symlink to the external
dev-data disk (for example `/mnt/<dev-data>/runtime`). Each crate's `target` is an
absolute symlink to `.runtime/cargo-target/<checkout>/<crate-path-slug>`
(decided 2026-12-13): the internal disk that holds the source code is
spared the write wear, where `target/` folders had grown to about 25 GB.
`<checkout>` is the checkout's directory name, so the main repo and each git
worktree keep separate caches; delete a whole unused checkout folder to reclaim
space.

`scripts/lib/cargo-target.sh` is the one implementation. Its rules:

- A worktree with no `.runtime` gets a symlink to the main checkout's runtime
  path. If `.runtime` is missing, dangling, or on the source disk, it fails
  loudly. It never falls back to writing build output on `/home`.
- An existing real `target/` is moved, not rebuilt. Moving keeps cargo's
  fingerprints valid, because the in-container path is unchanged. Root-owned
  leftovers from older container builds are moved by the builder container as
  root, never with `sudo`. A `target/` held by a running cargo is left alone.
- Guard: a build refuses to start when the disk has less than 8 GB free
  (`APPMAGE_CARGO_MIN_FREE_GB`), and lists disposable things to clean: other
  checkouts' cargo output and `mkosi.cache*`. That USB SSD once dropped off
  the bus when full. Release images are never on that list.
- Containers must bind-mount the runtime path at its own absolute path
  (`cargo_target_mount_args`), or the symlink dangles inside them.

`scripts/build-os.sh` (development profile; the release snapshot builds clean
under `.runtime/build-tmp`), `just sync`, `just pty-helper`,
`just test-streaming`, `just test-shell` and `just test-etc-materialization` link and guard
automatically. `just cargo-targets [--check] [--skip <crate>]` links every
crate in the current checkout and reports sizes.

## Native programs built on another machine

For a development host that is busy, hot or short of disk:

1. `just native-build --on <instance> [--commit <rev>] [--cpus 2]` sends the native sources of one commit (HEAD unless
   named) to that machine, builds them there in the pinned builder image and brings back a folder with the
   programs and a `manifest`: the commit, the builder and a SHA-256 for each program. The build machine needs rootless podman with
   the image `appmage-shell-builder`; the cargo cache stays there, per checkout name.
2. `just sync --instance <name> --prebuilt <that folder>` installs them instead of compiling. It refuses a folder
   with a missing, extra or changed program, one from another builder image, and one whose commit has other native
   sources than this checkout, uncommitted changes included.

A new native program or source folder is added to the lists in `scripts/native-build.sh`; without that the build there fails.

## Known gaps (tracked, not yet done)

- `just screenshot` still calls `screenshot_fix.py` directly, unaware of
  the instance model, and several orphaned screenshot scripts
  (`screenshot_fast.sh`, `capture-region-screenshots.py`,
  `capture-dynamic-region-screenshots.py`, `capture-docs-screenshots.sh`)
  still exist outside this surface entirely. These need folding into one
  `--instance`-aware command (or deleting, for the ones that duplicate
  it) — not yet done.
- `type: hardware` is implemented and unit-tested for the SSH
  connect/run path, but has not yet been exercised end-to-end against a
  real machine (e.g. the laptops used for hardware testing).
- `scripts/build-os.sh` and `scripts/sync-all.sh` still independently
  maintain overlapping file lists, dependency-install logic, and
  systemd-unit-restart lists, and `sync-all.sh` still has its own
  bespoke SSH wrapper instead of using `scripts/lib/ssh-control.sh`. Not
  yet deduplicated.
- The `scripts/` directory is not yet segregated into
  `just/`/`lib/`/`build/`/`test/` subfolders — only the new pieces
  (`instance-store.sh`, `ssh-control.sh`, `instance.sh`, `run.sh`,
  `logs.sh`) live in the new locations; everything else (`build-os.sh`,
  `sync-all.sh`, `test-*.sh`, `check-*.sh`, and the legacy
  `run-vm.sh`/`device-*.sh`/`qga-client.py`/`screenshot_fix.py`) is
  still in the flat top-level `scripts/` namespace.
- No automated test suite exists yet for this tooling itself
  (`scripts/test/test-instance-tooling.sh` is planned, not written).
- The old `guest-run`/`device-run`/`device-add`/`device-use`/`device-list`
  `just` recipes still exist and still work (several other scripts, e.g.
  the erase/coexist install E2E tests, depend on them) — they're marked
  deprecated in their own `just --list` descriptions, pointing at the
  replacement, but have not been migrated or removed.

## Extending this tooling — the rule for agents

`just test-desktop-live <instance> <uid>` checks installed desktop, panel and
transient-host semantic discovery using exact controller/generation targets.
It is read-only, requires a test reservation, and explicitly does
not qualify all desktop operations. Multiple matching panels fail rather than
silently selecting the newest. Use `--help` for invocation details.
The optional `overlays` mode opens and exactly dismisses owned Launcher, Quick
Settings, Calendar and System Monitor requests, verifies live state, and closes
only their matching backend request/generation. It refuses to replace an
already-active user overlay; unrelated user interaction may invalidate a run.
Quick Settings also visits Main, Power, Language, AppMage Account, Wi-Fi and
Bluetooth through `desktop.quick.view.select`, verifying `desktop.quick.state`
and the locked controller generation. Scans are read-only; no power action,
pairing, network connection or hardware mutation is performed.
`power-preview` opens Quick Settings, selects Power semantically and deliberately
leaves that request visible for user inspection. It never selects a power action.
`view-pro-account` (or `view-main`, `view-power`, `view-wifi`, `view-bluetooth`,
`view-language`) navigates an already-active Quick Settings instance semantically
and leaves it open. It refuses to open/replace another active component.

Installed feature tests share `scripts/test/appmage-live-lib.mjs`. Wrappers copy
it beside their guest script; `semanticResult(response,target,commandId)` verifies
controller/generation, preserves state/event query envelopes and unwraps nested
ApplicationContract outcomes. Unsupported verification stays unsupported.

`just test-desktop-widgets-live <instance> <uid> [clock|notes|timer|timer-install]`
uses uniquely owned widget IDs and fingerprints the full existing layout.
Notes mode creates two owned real child components and locks each required
component/controller generation from bulk placement discovery. It verifies
ambiguity/retired-scope refusal, title/text/color/mode/checklist commands, mounted
human bindings, rendered values, stale selection and separate saved readback.
Semantic and mounted gallery restore preserve selected/sibling note data and use
new placement identities. It refuses an archive at capacity and removes only its
owned active/archived fixtures; full original layout/archive fingerprints must
match. This proves these supported migration jobs, not all desktop qualification.
Clock mode also injects an owned-coordinate weather response into the existing
refresh path and checks runtime sample, rendered temperature and unchanged widget
configuration; other weather requests retain the normal transport.
Clock also checks Calendar/Quick Links and legacy-format Notes render purity
using detached DOM fixtures. Notes uses the actual managed child renderer and
preserves selected/sibling records and derived checklist IDs across repeated
rendering. This Clock-mode coverage does not qualify Notes editing or assert
optional widgets are installed or fully controllable.
Timer mode covers semantic duration/running/reset, tick progression, mounted
human buttons/slider, invalid/stale inputs and separate persisted readback.
`timer-install` discovers one trusted App Center Timer record (widget/runtimeId
`timer`); missing/ambiguous catalog data refuses setup rather than guessing IDs.
It refuses pre-existing Timer records/favorites and removes only owned
widget/content/completed-task fixtures and restores installed-content membership.
No code injection implements the timer operations; diagnostic DOM events exercise
the existing shared bindings. Requires a test reservation; concurrent user changes
invalidate preservation assertions rather than being overwritten.

`just test-ui-readiness-live <instance> <uid>` checks the installed readiness
CLI with an owned Media window: exact ready identity, a bounded injected loading
phase rejected as `TARGET_NOT_READY`, restoration and native-close/controller
disconnection. It also tests `AMBIGUOUS_TARGET` when another Media window exists.
No playback, user files or persistent app settings are mutated. A test
reservation is required; missing ambiguity coverage is reported explicitly.

`just test-media-live <instance> <uid> [synthetic|guest-fixture-path]` runs
installed Media semantic contract tests through `just write`/`just run` and
`os-cfg ui`. Reserve the instance before running. UID is explicit; the live
development session may be 953 rather than 1000. `synthetic` creates a bounded
local WAV fixture and refuses to interrupt active playback. No compositor
restart or OS build is required. Tests restore changed playback/view settings;
fixture artifacts remain in `/tmp/appmage-media-fixture-*` for diagnostics.

### Scoped streaming recovery

`just test-ui-discovery-live <instance> <uid>` performs read-only full/compact
JSON listing checks, preserving every exact incarnation and capability count.
It reports byte savings without emitting UI contents, and rejects changed target
sets between observations. Reported sequential timings are not a benchmark.
Requires a test reservation; unknown flags must fail before RPC dispatch.

`just test-desktop-panel-live <instance> <uid> [human]` verifies the shared panel toggle
against exact transient-host state for Launcher, Quick Settings, Calendar,
System Monitor, Tasks, Cloud Sync and Agent popover. It refuses a user-owned active overlay and cleans up only its
matching requests. No hardware or account state changes. Requires a test
reservation. Optional `human` dispatches the actual mounted applet button events
(Agent contextmenu) and verifies the same lifecycle. Both modes pass on the
development VM; internal popup operations and other applets remain separate.
Failures include the exact popup/transition phase and already-completed steps;
they still fail nonzero after owned cleanup. The panel verifier's state RPC uses
only its remaining three-second budget, never a fresh per-read budget or a replay
of the opening mutation. Dock and Window Controls runners now select the actual
child `componentInstanceId` projected in panel inventory and verify independent
component readiness/execution rather than intercepting the panel's executor.

`just test-desktop-launcher-live <instance> <uid> [human|omni-human]` refuses an existing
Terminal or user popup, checks stale grid revisions, opens one owned Terminal and
verifies exact app readiness. Optional human mode clicks the production mounted
grid button. It locks the first observed native incarnation while waiting for
window identity association, then closes only that fixture; compositor appearance
alone is not semantic readiness. `omni-human` queries Terminal and clicks its
exact Apps-provider default result, verifying the same window/app state and
cleanup. Other provider/context/elevated actions are not covered.

`just test-quick-audio-live <instance> <uid> [output|input]` exercises owned Quick
Settings gain/mute commands with independent PipeWire sink/source readback and
stale-popup rejection, malformed RPC rejection and mounted human slider/mute
bindings. It restores the selected channel and checks all other audio/category
values were preserved before reporting success. It refuses active playback and
user-owned popups; output also requires a restorable coupled master/media baseline.
Category mutations are not covered. Requires a test reservation
and the current audio-feature deployment; no microphone capture is started.

Explicit `categories` mode qualifies the existing four category sliders through
semantic setters and actual human input/change events. It independently reads
the user-owned settings file and native sink, exercises a mixed-control burst,
rejects stale popup targets, and restores all gains/mute/input values and owned
popup/files. Playback must be idle and master/media baseline coherent. An
existing category file must have a complete matching baseline; a file newly
created only by the test is removed after exact restored-content comparison.
Missing/partial/mismatched fixtures refuse rather than overwrite user state.

`just test-desktop-agent-live <instance> <uid> [launch]` exercises an owned Agent
popover with canonical avatar readback, mounted switch bindings, idempotent master
and disabled-wakeword writes, stale-target rejection and exact cleanup. It refuses
active wakeword listening and never mutates real inbound phone policies. Optional
`launch` covers Assistant and both actual Settings internal panels through semantic
and human controls, preserving native incarnations and closing only owned windows.
Existing Assistant/Settings windows refuse setup. Host cases and installed cases
are reported separately; this does not qualify conversations or keyword recognition.

`just test-desktop-monitor-live <instance> <uid> [configure]` opens only an owned System
Monitor popup, discovers bounded metric/view state, exercises both internal views
through semantic commands and mounted human bindings, checks stale targets and
preserves runtime/persisted configuration. It restores the prior view and closes
the exact popup before success. Requires a test reservation and deployed monitor
feature. Optional `configure` additionally exercises icon/badge/graph/move controls,
actual human bindings, panel propagation, saved-order reload and disabled move
boundaries; restores exact raw storage and popup/panel runtime state. No process
action is sent. Task Manager launch is outside this check.

`just test-notifications-live <instance> <uid> [initialize-default|clear-owned]` tests an
owned calendar/notification popup's DND semantic command and mounted human button
with canonical/persisted readback and stale-target rejection. It also creates and
dismisses only uniquely owned synthetic records through semantic/human bindings,
checking quoted record/action ID parsing. It preserves original notifications and
unrelated settings and restores DND before reporting success.
The optional initialization explicitly persists an unchanged default DND value
only when no saved baseline exists; preservation is relative to that baseline.
It refuses user popups/incoming calls and near-capacity notification queues.
It never replies to messages or deletes user notifications.
The optional `clear-owned` mode requires an empty initial inventory, creates only
owned records and checks semantic/human Clear All through exact-ID backend
snapshot guards. It refuses unrelated records and reports that extra coverage
explicitly. Calendar mounted-grid/localized-marker and detached world-clock
safety checks are included; newly implemented coverage still requires installed
evidence before acceptance.

`just test-desktop-launcher-live <instance> <uid>` checks the semantic Launcher
grid activation path with an explicit owned Terminal window identity. It refuses
an active user overlay or an already-open Terminal, checks stale result rejection,
verifies exact launched-window readiness and closes only owned fixtures. Requires
a test reservation and the current Launcher/native-lock deployment; syntax/host
checks alone do not establish this installed scenario passed.

`just test-desktop-dock-menu-live <instance> <uid> [menu|pins]` opens/dismisses owned dock
context menus through the panel contract and actual mounted context-menu events.
It rejects stale dock instances and active user popups, checks exact host identity
and menu presence, and verifies pins/window identities unchanged. No menu item is
executed. Requires a test reservation and current dock/root shared deployment.
Dynamic item execution and concurrent actors remain separate coverage.
Explicit `pins` mode additionally clicks a rendered pinned app's mounted Unpin
menu item and restores via the exact per-app RPC. It verifies the original pin
order, other dock settings and windows after cleanup; it refuses a non-rendered
pin fixture. Restoration uses `beforeAppId` when the original pin had a next
neighbour; a disappeared anchor fails stale rather than replacing the whole list.
Only pin/unpin is covered, not generic menu item execution.

The former `--agent-control-only` fixed scope is retired because it listed
removed flat app paths. Use manifest-derived `--app <id> --shared-component-api`
for an admitted shared control/package update; native changes require an explicitly
coordinated normal full development sync. No OS image rebuild is implied.

Machines uses `just sync --instance <name> --app org.appmage.Machines`.
Its private session backend requires explicitly admitted runtime refresh;
first relocation/shared changes also need `--shared-component-api`. The old
`--machines-only`/`--machines-native` scopes refuse before transport. Native viewer
changes use an explicitly coordinated normal full development sync, not an image
build. This does not authorize all-source deployment during a package test.

Incus provider/graphics policy remains canonical shared compute infrastructure:
the headless machine agent and session app both consume it. Machines uses a
backend-only SDK compute export; streaming sync retains its existing narrow
shared provider closure. No app-private copy, eager UI import, path registry or
compatibility alias is maintained.

`just test-office-live <instance> <uid>` isolates/restores the exact saved Office
tab key and opens only empty owned documents. It checks the real picker, private
Writer renderer/style, bounded search, human Add Tab/picker bindings, lazy private
RPC readback, state events, invalid/stale refusal and fresh remount. It refuses
pre-existing Office windows and edited test documents, never bypasses native
save prompts, and is migration evidence, not full Office format qualification.
Reserve the instance first. `just office-test-corpus` is optional host-only
synthetic fixture regeneration with an already-installed LibreOffice; it neither
installs packages nor builds an OS image.

`just test-installer-live <instance> <uid>` checks only read-only migration
behavior. An installed fixture verifies hidden launcher identity, private backend
denial and refusal to launch; available live media exercises Welcome/Language
semantic and human navigation with exact controller generations and owned-window
cleanup. An installed system is not forced to launch a disabled UI. No plan creation, disk write,
credential entry, settings change, network mutation, eject or power action.
The existing separately authorized installer E2E workflow is still required for
real installation qualification; never reset an installed user's VM for this test.

`just test-machines-live <instance> <uid> migration` checks the real package,
private backend inventory, app-owned stylesheet, internal scopes, semantic and
mounted human tabs, invalid/stale refusal, events and fresh remount. It refuses
existing Machines windows, isolates/restores the exact saved tab key and verifies
compute entity membership unchanged after owned close. No engine creation,
downloads, lifecycle mutations, terminal input, prerequisite service changes or
native approvals; those remain the full qualification runner's separate jobs.
Provider collection failures are reported explicitly, never called engine success.

Screenshot is packaged. Use `just sync --instance <name> --app
org.appmage.Screenshot` and explicitly admit `--shared-component-api` for its
shared overlay/registry/SDK changes. The old `--screenshot-only` flag fails
before transport. Its manifest declares a transient component, not a fake route;
scoped sync removes only its exact reviewed old paths. Its recording session and
indicator are normal app-owned `shell:panel` contributions; the shared panel owns
the session lifecycle, not its executor. These lightweight exports load separately
from the modal capture UI. First relocation/shared panel changes require explicit
shared API admission. This does not grant capture permission or qualify output.

`just test-screenshot-live <instance> <uid> recording-contribution` proves the
actual session scope, semantic refresh/stale-ID refusal, real mounted indicator
pointer stop, finalized file/decodable frame and owned-recorder settlement/cleanup.
The decoded frame must remain spatially uniform near the proven synthetic source
color. A uniform color shift is reported separately, never called exact RGB fidelity.
The report explicitly sets `qualification:false`; it cannot replace the default
`full` runner's unrelated window/full-screen/cursor/clipboard gates. No installed
applet settings are changed; its temporary indicator is removed after the test.

`just test-real-agent-discovery <instance> <uid>` runs a fresh, bounded,
read-only Claude Code discovery job using that user's existing default CLI
authentication. It never resumes the interactive session or copies credentials.
Only Read and explicitly allowed OS discovery commands are admitted; a tool
denial is reported, not bypassed. Requires a test reservation. It reports actual
tool calls and outcomes, not app qualification. The root `/AGENTS.md` router
points to canonical shipped guides, and `/etc/claude-code/CLAUDE.md` imports that router for
Claude versions that do not automatically load AGENTS.md. App-only sync updates
these root adapters while preserving existing user instruction files.

The read-only probe admits the documented `DesktopWindowRpc.listWindows` RPC,
not arbitrary RPC/UI execution or a permission-bypass mode. Success additionally
requires matched, successful tool results for actual AppMageOS system facts,
reading a canonical agent guide and enumerating live applications (an empty list
is valid). Proposed tool calls and a successful final model response alone are
not proof. Permission denials and missing observations remain in the report.

`just repair-vm-clipboard <instance> <uid>` repairs SPICE daemon/session startup
links and starts the existing clipboard agents for a logged-in VM user. It
requires a service-restart reservation, does not restart the desktop, and does
not read or replace clipboard contents. Confirm host-to-guest and guest-to-host
copy/paste separately; active services alone do not prove clipboard delivery.
Full sync preserves repository symlinks rather than dereferencing them through
scp, including systemd `.wants` links. `just test-sync-symlink` covers relative
and absolute links, replacement of damaged regular files and idempotency.

Full and `-a` development sync also stage all manifest-owned application packages
and SDKs before guest source changes. Inputs must be Git-declared; ignored host
dependencies/RPC artifacts are excluded. Private RPCs are compiled fresh and
platform dependency links are generated relatively inside that tree. New package
copies are root-owned. This is required when bootstrapping an older dev image;
copying only `system-ui-server` leaves the runtime's SDK imports unresolved.
Scoped `--app <id>` remains preferred for subsequent single-app iterations.

App-only sync includes generated agent contracts, immutable runtime guides,
the factory `/etc/skel/agents.md` router and app/server code. It does not
overwrite existing per-user `~/agents.md` copies; inspect their content or
hash separately before qualifying an unfamiliar CLI agent on a reused
instance.

`just sync --instance <name> --streaming-only` builds and installs streamd
plus the Incus graphics/provider files, restores sysexts, and restarts the
active per-user runtimes, machine agent and system streamd. Per-user runtimes
load the Incus provider used by `os-cfg machines`; leaving them resident keeps
old provisioning policy. Reconnect existing private desktop sessions to use
the new binary. `--skip-compile` requires a current streamd build.
New VM graphics/audio configuration applies to newly created VMs.

VM streaming uses virgl with `egl-headless` and SPICE GL disabled: QEMU
renders on the GPU and supplies primary framebuffer updates to streamd.
Direct SPICE GL scanout is not implemented in streamd. AppMageOS VMs receive
a SPICE-backed HDA duplex device. Browser Opus is decoded into bounded PCM
buffers and forwarded to that VM's active record channel; playback and
recording caps follow the SPICE negotiated format. The client requests
SPICE absolute mouse mode for browser coordinates.

Authenticated private desktop capture resizes only its `HEADLESS-*` output
before computing encoded dimensions. Login consumes the latest saved pixel
target. Physical shadow outputs retain their native geometry.
These changes require live qualification; builds alone do not prove media
delivery. During recovery, a test machine's PAM rejected world-writable
`/etc/shells`; confirmed damaged authentication-file permissions were restored
to factory modes without replacing account contents.

1. Read this document first. If what you need isn't here, it's a real
   gap — add it properly (wired into `just`, following the transport/
   type model above), don't work around it with a one-off script.
2. New scripts go in `scripts/just/` (thin wrappers `just` calls
   directly) or `scripts/lib/` (shared, sourced-not-executed logic) per
   the segregation above — never dropped loose into `scripts/`.
3. Every new command gets a `--help`/`-h` that actually documents it
   (see `instance.sh`, `run.sh`, `logs.sh` for the pattern: a header
   comment block, plus a `usage()` that prints it) and meaningful exit
   codes (0 success, 1 operation failed, 2 bad usage) — not "command
   failed, guess why."
4. Update this document in the same change. A stale doc here is worse
   than no doc — it actively misleads the next agent.

### Mesh acceptance build outputs

The mesh test runners also share an explicit `subsystems/mesh/target`
outside the Cargo manifest roots. Include it in `just cargo-targets`
and mount its resolved path in the network namespace runner for both
compilation and read-only execution. For thermally limited hosts the
mesh edge and network namespace test build containers accept a positive
CPU quota in `MESH_BUILD_CPUS`. The isolated kernel test binary runs
without a compile quota.
