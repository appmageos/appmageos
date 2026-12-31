---
title: Live System, Installer, and Automated Provisioning
description: Architecture for a usable live AppMageOS image, web-first installation, same-device installs, and managed enrollment.
status: in-progress
author: architecture-team
date: 2026-06-28
guide: architecture
version: 0.1.0
last_updated: 2026-12-29
maturity: concept
---

# Live System, Installer, and Automated Provisioning

## 1. Product contract

The downloadable AppMageOS image is always a usable live operating system, not an installer-only environment. Writing it to USB and booting it provides the normal desktop, networking, Settings, App Center, accessibility surfaces, and local troubleshooting tools. Installation is an explicit action launched from the desktop, Settings, the application launcher, or a boot-menu shortcut.

The installer is a web-first core application hosted by the native AppMage shell. Its privileged operations go through a dedicated root installer service over authenticated local IPC. Browser code never partitions disks, writes boot loaders, provisions users, or handles raw credentials directly.

## 2. Boot modes

The removable image provides these systemd-boot entries:

1. **Try AppMageOS** boots from the disk-backed read-only live root with ephemeral `/var`; persistent storage is enabled only when a writable live-data partition is deliberately configured.
2. **Install AppMageOS** boots the same live system and opens the installer after the desktop becomes ready.
3. **Recovery and diagnostics** exposes repair, log export, storage inspection, and reinstall workflows.

An installed device defaults to **AppMageOS**, not the installer. If installation targets the same USB device, its boot metadata is switched to the installed-system entry. A separate **Live / recovery mode** entry remains available in systemd-boot.

The booted environment is authoritative and is passed as `appmage.mode=live`,
`appmage.mode=installed`, or `appmage.mode=recovery` on the kernel command line.
Live mode automatically starts a passwordless, ephemeral `appmage-live` desktop
session and may expose the installer. Installed mode always uses the normal
greeter and denies installer RPC and privileged installer operations, even when
the `/install` URL is entered directly. Recovery mode may expose reinstall and
repair operations after explicit authorization. Development images may enable
the live contract, but may target only explicitly attached disposable disks.

Production images contain no default `appmage` user, known password, or
automatically provisioned homed record. The legacy `appmage` account is a
development-profile fixture only. Interactive installation creates the chosen
initial administrator; automated installation creates only identities authorized
by the signed provisioning policy.

The installer application route is `/install`. Launcher visibility is only a
presentation concern; the session service and `appmage-installerd` independently
enforce the boot-mode policy.

`appmage-installerd.service` runs with `ProtectSystem=strict` and explicit
write access to `/etc` and `/var`. `/etc` is already backed by the selected
`/var` before host PID 1 starts, so installer writes use normal Linux paths and
survive exactly when the selected boot mode is persistent.

The same bus name has a system-bus activation descriptor bound to
`appmage-installerd.service`. Installer RPC calls made while the boot-enabled
daemon is still starting therefore join systemd activation instead of failing
with `org.freedesktop.DBus.Error.ServiceUnknown`.

## 3. Interactive installation

The interactive flow collects only decisions required to produce an explicit install plan:

- target disk or eligible removable device;
- destructive erase, alongside-install, or advanced/manual partitioning;
- detected operating systems and preserved partitions;
- locale, keyboard, timezone, and network requirements;
- root account policy: locked by default, or an explicitly configured recovery password;
- one initial administrator account created through `systemd-homed`;
- `/var` size, encryption policy, and remaining-space behavior;
- default application repositories and organization repositories;
- telemetry, update channel, Secure Boot, and recovery choices.

Before execution the UI shows the exact partitions created, resized, preserved, or destroyed; image and extension versions; required downloads; encryption state; and rollback limitations. Destructive execution requires a fresh authorization and target-device confirmation.

### Installer network and layout contract

The installer reuses the same typed iwd/BlueZ hardware services as Settings;
it must not embed a second network implementation. Its wizard content is
horizontally and vertically centered within a responsive maximum-width stage,
while navigation remains reachable at small resolutions.

Network discovery appears before any step that fetches enrollment policy,
repositories, packages, subsystem images, or updates. Forward navigation is
gated when the selected installation plan requires those remote inputs. The UI
must distinguish adapter absent, radio off, scanning, credentials required,
connecting, connected without Internet, and online states. A local-payload
installation may expose an explicit offline continuation only when every
selected artifact is present and verified; it must not silently skip required
downloads.

## 4. Automated installation

Automated mode accepts a short enrollment code and performs a device-code-style exchange with the AppMage provisioning service. The code is not a reusable secret. The returned configuration must be:

- delivered over authenticated TLS;
- signed by a trusted AppMage or organization provisioning key;
- scoped to a device, tenant, image channel, and permitted target policy;
- short-lived and protected against replay;
- validated locally before any disk mutation;
- converted into the same visible install plan used by interactive mode.

The policy may define storage layout, local identity mapping, timezone, network bootstrap, update channel, subsystem images, repositories, organization certificates, remote-management enrollment, and post-install health checks. Secrets use one-time encrypted envelopes and are never written to logs or embedded in the enrollment code.

Offline automation may import the same signed provisioning document from another removable device.

## 5. Target discovery and coexistence

The root installer service inventories devices using udev, `lsblk`, `blkid`, and Discoverable Partitions Specification metadata. Existing EFI loaders, Linux filesystems, Windows installations, BitLocker/LUKS state, recovery partitions, and unallocated space are reported read-only before a plan is generated. Looking changes nothing: a partition is mounted so that its journal isn't replayed, also when that system is hibernated or stopped without closing it (`LOOK_ONLY_OPTIONS` in `appmage-installerd.py`).

AppMageOS does not execute arbitrary scripts discovered on other installations. Alongside installation preserves existing partitions and EFI loader files, installs an AppMage systemd-boot entry, and presents detected systems as explicit chain-load options when safe. Unsupported encryption or unsafe resize conditions disable automatic alongside mode and require manual preparation.

A firmware entry counts as AppMageOS's own only with its label, this EFI partition and its loader path. The installer (`register_efi_boot_entry()`) and `appmage-efi-boot-reconcile`, which runs at every start, reuse such an entry only when it is active: an inactive one is activated (`efibootmgr --active`) and read back. If it stays inactive, the installer makes a new entry and reports an error when that one is inactive too; the start-up program reports a failure and adds none, so entries never pile up. An entry of another system is never activated or changed. Tests: `tests/test_efi_boot_reconcile.py`, `NvramDuplicateTest` in `tests/test_installer_coexist.py`.

## 6. Installing onto the boot USB

The normal same-device operation is persistence activation, not installation.
Because the flashed media already contains its ESP, immutable live root, and
growable `/var`, activation grows `/var`, provisions identity, and changes boot
policy in place without copying the root to RAM.

Destructive same-device reinstallation is not a supported product workflow.
Erase, alongside, and advanced installation target another drive. Recovery may
reset the live media's `/var` without recreating its immutable boot partitions.

The former destructive workflow is retained here only as a rejected design:

1. copy the live EROFS image, UKI, installer assets, and selected offline extensions into RAM;
2. verify hashes and signatures from RAM;
3. stop services using the source device and detach its filesystems;
4. create the installed GPT layout;
5. write the ESP, immutable root slots, and Btrfs `/var`;
6. provision device state and the initial homed user;
7. install normal and recovery boot entries, with normal boot selected by default;
8. run an offline verification pass and request reboot.

Read-only optical media remains bootable only as an ephemeral live source.

## 7. Installed storage layout

The installer writes the production layout rather than copying the development overlay state:

- EFI System Partition with signed systemd-boot and UKIs;
- disk-backed immutable EROFS root A and root B slots;
- Btrfs `/var`, grown to the selected size;
- `/var/home` exposed at `/home` and managed through `systemd-homed`;
- `/var/lib/extensions` for optional immutable capabilities;
- persistent journal, AppMage audit logs, catalogs, payloads, and subsystem state under `/var`.

There is no live root OverlayFS upper layer to copy into the installed system.

Live media uses a distinct, smaller layout: ESP, one immutable EROFS live root,
and growable Btrfs `/var`. It does not allocate installed-system A/B roots.
Activating persistence on the live drive grows and enables its existing `/var`
and changes boot policy; it never erases or reinstalls the boot device. Erase,
alongside, and advanced installation always target another drive.

## 8. Installer execution model

The installer separates planning from mutation:

```text
Web installer UI
  -> installer planning API
  -> signed install plan
  -> polkit authorization
  -> appmage-installerd
  -> repart/image/boot/user operations
  -> health verification and audit record
```

All stages are resumable where safe. Power loss before committing boot metadata must leave either the old system or a recoverable installer entry. Logs are written to `/var/log/appmage/installer/` on an installed target or to volatile storage with an explicit export option in live mode.

The build produces an installation payload independently from the booted live
state. The installer never block-clones the running development or live disk,
because doing so would duplicate mutable state, machine identity, filesystem
UUIDs, and disk GUIDs. Inventory and planning remain available when the payload
is absent, but execution is denied with a machine-readable readiness reason.

Artifact identity is enforced by profile and filename:

- `dist/dev/appmageos-dev_*.raw` is a mutable VM development disk and is never installable;
- `dist/installed/appmageos-installed_*.raw` is a clean, userless production target payload;
- `dist/live/appmageos-live_*.raw` is bootable live/persistent/installer media and carries
  the verified manifest for the independent installed payload.

The public download is the compressed live artifact named
`dist/public/AppMageOS-<version>-x86_64.img.xz`. Temporary payload staging is
isolated under `dist/installer-work/`. Development tooling selects only the dev
artifact unless a test explicitly requests another image.

### 8.1 Progress: one honest number

Every path (erase, encrypted, coexist, reinstall, portable USB) reports through
one `InstallProgress` (`appmage_install_progress.py`):

- **One overall percentage.** Each path lists its phases first, weighted by the
  bytes the target has to take: the root copy, its verity tree, the ESP, the
  encrypted or plain data partition, carried files, boot files. Work that
  writes almost nothing (partition tables, the final flush) has a small fixed
  weight; a shrink, whose work can't be known beforehand, a larger fixed one.
- **Bytes the drive has taken,** from `/proc/diskstats`, not bytes handed to the
  page cache, so the bar doesn't run ahead and then wait for the flush. Where
  the kernel counts no writes, a copy stops at nine tenths until it is flushed.
- **Never backwards, at most 99 while anything is left, 100 only with success.**
  Data that turns out smaller than its weight (a skipped zero block,
  compression) moves the bar forward when that phase ends.
- **No invented movement.** `GetExecutionProgress` adds `idleSeconds` and
  `activity` (`working`, `writing`, `flushing`); from 8 seconds on the window
  says in words what it is waiting for, and from 2 minutes for how long. There
  is no time estimate: a drive's speed over the next minutes can't be known.
- **The same number everywhere.** It lives in the progress file, so a window
  opened again shows it unchanged, and the window does no arithmetic on it.

A copy ends with a failure only when its drive has taken nothing for 30 minutes.
Every file system is flushed (`sync -f`, up to 30 minutes) before it is
unmounted, so a slow stick doesn't fail at the unmount.

A window opened while an installation runs asks for that installation **before** it draws its first
screen, so it never offers a setup page or a live Continue button over a running install.
No answer is not "nothing is running": until the service answers, the window says it is checking
whether an installation is already running and shows no page and no button. The window itself appears
within a moment in every case: its content joins the page when the app's `initialize()` returns, so
that never waits longer than 0.3 seconds for the first answer (until 2026-12-17 it waited for the
answer, and a reopened window stayed empty). After 20 seconds it says
the installer isn't answering yet, that a running installation continues, and offers **Check again**
(it also keeps asking by itself). The same happens when contact is lost during an installation: the
window asks first, then returns to the progress, shows that it finished, or reports the failure.

**A plan lasts ten minutes.** When Review or its confirmation stayed open longer, nothing is wrong and
nothing was written: the window checks the drive again, makes a new plan (the recovery key stays the
same) and says why on Review. The person selects **Install now** again, because what they confirm may
have changed. No error is shown.

## 9. VM and cloud images

VM images use the same root, `/var`, homed, extension, and policy contracts but omit unnecessary physical firmware. Cloud metadata is normalized into the signed provisioning-plan schema. Cloud-init may remain an input adapter for provider compatibility; it does not bypass AppMage identity, storage, repository, or privileged-operation policy.

## 10. Delivery phases

1. Build a hardware live image that boots the normal desktop and launches a read-only installer planner.
2. Implement disk inventory, erase-disk installation, ESP/EROFS/Btrfs writing, and offline validation.
3. Add interactive identity, locale, `/var`, repository, and subsystem configuration.
4. Add signed enrollment-code provisioning and offline policy import.
5. Add safe alongside installation and boot-entry preservation.
6. Add live-media persistence activation by growing the existing `/var` and provisioning a non-live identity; do not rewrite the boot medium.

## 11. Implemented MVP boundary

The current implementation is deliberately split at the last safe point before
disk mutation. It includes:

- independent `dev`, `live`, and `installed` mkosi identities and output directories;
- a live GPT image with a 1 GiB ESP, one EROFS root, and an 8 GiB growable Btrfs `/var`;
- passwordless `appmage-live` autologin, with the live account absent from installed images;
- `/install`, launcher registration, interactive and enrollment-code UI modes;
- a system D-Bus installer daemon with polkit policy;
- source-disk detection, mounted-filesystem checks, minimum-size checks, stable target identity checks, and immutable plan files;
- a VM harness that boots a selected image kind with a separate sparse QCOW2 target;
- an installed-payload manifest and hash contract.

The UI and daemon both report execution readiness. The planner-only live build
sets `executionEnabled: false`; therefore the Install action remains disabled
and the daemon rejects execution with `installation-payload-missing`. This is a
release safety property, not a UI placeholder. A build is not installable until
it embeds or otherwise supplies the independently built installed payload, its
verified manifest enables execution, initial-user provisioning is implemented,
and the full write/reboot validation passes.

Automated enrollment currently validates the code shape and produces a local
plan. Portal exchange, signature verification, replay protection, and secret
envelopes remain unimplemented and must not be represented as production-ready.
Alongside-Windows planning and resizing also remain future work. The current
erase plan is only for a separate, explicitly selected disk.

## 12. Historical VM evidence

The following 2026-06-29 evidence predates the switch to
`systemd.volatile=state` and must not be treated as validation of the current
live-storage contract. A new live build and boot test is deliberately deferred
until development installer and hardware work is complete.

The historical live artifact was built and booted with:

```bash
just build-os live
just run-vm --image-kind live --installer --instance live-final \
  --ssh-port 2226
```

Current live qualification uses a disposable boot overlay so mutable live
state never contaminates the release baseline:

```bash
just instance create --name live-qualification --type vm \
  --image-kind live --installer
just instance start --name live-qualification
```

(`run-vm.sh` itself still accepts `--ephemeral`/`--ssh-port` directly for a
one-off boot outside the instance registry, if needed.)

`--ephemeral` creates a temporary qcow2 overlay and private UEFI variable file,
then removes both after QEMU exits. The separate installer target remains a
named sparse qcow2 disk so a completed installation can be boot-tested before
the target is deliberately replaced for the next destructive test.

The resulting `dist/live/appmageos-live_1.0.3.raw` is 12.8 GiB logically and
4.4 GiB on disk. The VM used 6 GiB RAM and a separate 32 GiB sparse target at
`/opt-data/AppMageOS/vm-disks/installer-target-live-final.qcow2`.

Guest validation established all of the following:

- greetd opened a seat session for UID 1000, user `appmage-live`;
- Wayfire and the native `shell` process remained running;
- `graphical-session.target`, `appmage-desktop-shell.service`, `var.mount`,
  `home.mount`, and `appmage-installerd.service` were active;
- `/dev/vda2` was the 3.8 GiB EROFS root;
- `/dev/vda3` was the 8 GiB Btrfs filesystem mounted at `/var` and `/home`;
- the running `/dev/vda` source was rejected as mounted and as the running-system source;
- the empty 32 GiB `/dev/vdb`, carrying serial `APPMAGE-INSTALLER-TA`, was eligible;
- installer status was `available: true`, `executionReady: false`, with reason
  `installation-payload-missing`.

The live session uses a profile-specific readiness bridge because Wayfire
0.10.1 created its display socket without reliably executing the configured
autostart entry that called `uwsm finalize`. The bridge discovers only the
current user's Wayland socket, exports its basename, and finalizes UWSM. The
desktop shell is enabled on `graphical-session.target` in the live profile so
its startup does not depend on that Wayfire autostart behavior.

Optical media can still boot the read-only live root, but cannot provide the
writable persistent `/var` contract. USB media is therefore the supported
distribution path; optical boot is a recovery-compatible fallback, not the
primary installation format.

## 13. Dedicated installer session

Live media starts a dedicated fullscreen installer surface instead of briefly
loading the normal desktop and then opening an installer window. The session
still uses Wayfire, the local web gateway, the per-user RPC runtime, and the
privileged installer daemon, but it starts only
`appmage-live-installer.service`. The ordinary desktop shell remains stopped
until the user chooses **Try AppMageOS** or completes portable setup.

The installer waits for `http://127.0.0.1:7070/install` before creating its
WebKit surface. This prevents the indefinite “Initializing Desktop Workspace”
screen previously caused by starting the shell before the gateway. The gateway
credential is loaded directly from persistent `/var/lib/appmage/secrets`; an
immutable image must never attempt to replace `/etc/appmage/secrets` with a
runtime symlink.

The first screen provides four plain-language choices:

1. **Install on this computer** — Account, Region, Drive, and Review steps.
2. **Set up with a code** — one-time managed setup code, followed by review.
3. **Keep using this USB drive** — Account, Region, and Review steps.
4. **Try AppMageOS** — start the normal live desktop without changing storage.

Account and region forms are shared. They collect the person's display name,
username, account password, computer name, language, keyboard, and time zone.
Direct root sign-in remains locked; no root password is exposed or collected.
Normal administration uses the initial administrator's own password.

The installer UI targets 1280×720 without normal-step page scrolling. It uses a
small persistent brand header with language and light/dark controls, compact
step cards, and responsive single-column fallbacks for smaller displays.

## 14. Portable media growth

When the image is written to a USB drive larger than the image itself, the
initrd runs `systemd-repart` before selecting the writable `/var` backing store.
The standard partition definition grows the final writable partition into the
available space, and `systemd-growfs@var.service` grows its filesystem. The ESP
and immutable system partition do not move or grow. This operation never erases
or recreates the boot media.

The development and live profiles share installer code but remain separate
artifacts. Development may use a writable root and optional default account for
fast iteration. Production live media retains its immutable root and dedicated
live account; installed production media contains no default account.

### Setup in place, with values from the host

A program that runs AppMageOS in a virtual machine can have it set up before anyone sees a desktop. The published image is
a complete drive; it does the same as **Keep using this USB drive**, only earlier.

1. The host starts the image with the systemd system credential `appmage.first-setup`, for example through QEMU's
   `-fw_cfg name=opt/io.systemd.credentials/appmage.first-setup,file=...`. It holds the profile that `CreatePortablePlan`
   takes, as JSON: `fullName`, `username`, `computerName`, `language`, `keyboard`, `timezone`, `password`, and optionally
   `keyboardVariant` and `formats`. The disk must have room for the update slots and the data partition (64 GB is good; a
   sparse file takes only what is used).
2. `appmage-first-setup.service` runs before the sign-in page and before the installer service:
   `appmage-installerd.py --first-setup` checks the values like a plan and calls `apply_portable_profile`.
3. How far it is and how it ended stand in `/run/appmage/install-progress.json`, the installer's own progress file. A
   refusal has a stable code there (`PASSWORD_TOO_SHORT`, `USERNAME_INVALID`, ...).
4. After success AppMageOS restarts and is an installed system: it opens its sign-in page and gets the normal updates. The
   host ends the machine at this restart (`-action reboot=shutdown`) and starts it again without the credential.

Limits:

- It runs only in a virtual machine, only with the credential, and only until `installed.json` exists. Whoever starts a
  virtual machine decides over all of it anyway, so this gives nobody a new right. Every other start is the usual one.
- The password is in memory only: in the credential, and on standard input of the programs that need it. It is never in an
  argument, a log or a file on the drive.
- When it is broken off, for example by a power cut, the drive isn't marked as installed. The host then starts over with a
  fresh copy of the image. The same drive can be tried again only until the data partition has grown; later the setup
  refuses it (`PORTABLE_DRIVE_TOO_SMALL`, `ACCOUNT_EXISTS`, `ACCOUNT_LEFTOVERS`), because half an account may be on it.
  Nothing of the person is lost: nobody has signed in yet.
- After refused values nothing is changed, and the live session starts. After a failure late in the work the live account
  is already locked, so the sign-in page has no account to use until the next start.
- The time limit of the service (20 minutes) ends the work without an entry in the progress file. The host needs a
  deadline of its own.

Tried in a virtual machine: 25 seconds from switching on to the restart; the power cut at
nine moments: up to 20 seconds the next start finished on the same drive, from then on a fresh copy is needed.

### Final fresh-boot verification

The rebuilt image was booted from a clean QCOW2 overlay with a separate 32 GiB
installation target. Verification showed one `appmage-live` seat session,
Wayfire, and exactly one fullscreen `shell --app-mode` process serving
`/install`. `appmage-live-installer.service` was active and
`appmage-desktop-shell.service` was inactive. The runtime-key provisioner,
gateway, installer daemon, `/var`, and `/home` were all active. Installer RPC
reported live mode and correctly marked the boot disk unavailable while marking
the empty target eligible.

A separate 20 GiB overlay verified portable growth: the final writable
partition expanded from 8 GiB to 15.2 GiB before mounting, while the 1 GiB ESP
and 3.8 GiB immutable system partition remained unchanged.

## 15. OSPortal Enrollment Integration

AppMageOS machines can be enrolled into the AppMage Supernet (OSPortal fleet management) through two paths. Both paths ultimately result in the machine establishing a persistent control channel to OSPortalAgentManager and joining its account's AppMage mesh, which registers over that channel with no setup key ([appmage-mesh-network](../../../specs/appmage-mesh-network.md) §5.3).

### 15.1 Joining Keys

Account admins generate joining keys in MageLink under **AppMage Account › Add computers without signing in** (decision D6: keys are admin-only, for servers, cloud VMs and bulk setup; a person with a computer signs in instead). A joining key:

- Is formatted as `XXXXX-XXXXX-XXXXX-XXXXX` (Crockford Base32, 100-bit entropy, case-insensitive)
- Just joins the account (config profiles were removed; nothing else is applied at enrolment. Fleets, which would apply settings, are planned for 0.4)
- Is single-use: consumed permanently when a machine enrolls with it
- Has a configurable expiry (default: 7 days, admin-adjustable)
- Can be revoked at any time before use

The key is the only credential the user needs. The only sensitive enrollment data, the agent JWT, is delivered server-side in the enrolment response.

### 15.2 Path A — Automated Installer Enrollment

The installer UI's "Set up with a code" mode accepts a joining key. *(Design, not built: the 0.3 installer has no key entry; decisions S1/D6 keep the installer unchanged for 0.3.)*

**Installer flow:**

1. User selects "Set up with a code" on the installer home screen.
2. User enters the joining key (copied from OSPortal or given by their IT admin).
3. Installer calls:
   ```
   POST https://os.appmage.online/public/machine/enroll
   Content-Type: application/json

   { "key": "ABCDE-2MN4P-QRST6-VWXY3" }
   ```
4. OSPortal validates the key, marks it as `enrolling`, and returns:
   ```json
   {
     "machineId": "<new-uuid>",
     "agentToken": "<JWT>",
     "agentManagerUrl": "wss://<agent-manager-host>",
     "portalUrl": "https://os.appmage.online"
   }
   ```
5. The install questions are asked as usual (decision S1: the normal wizard; the key only joins the account).
6. The installer stores `machineId`, `agentToken`, and `agentManagerUrl` in a provisioning envelope to be applied post-install.
7. After installation completes and the system reboots:
   - `appmage-postinstall-enrollment.service` (one-shot, runs on first boot) reads the provisioning envelope.
   - Stores the agent JWT at `/var/lib/appmage/agent-token`.
   - Stores `agentManagerUrl` and `machineId` at `/var/lib/appmage/agent-config.json`.
   - Starts `AgentConnectionService` which connects to OSPortalAgentManager.
   - Root1 turns the mesh on; `appmage-meshd` registers over the agent link.
   - OSPortal marks the machine as `online`.

### 15.3 Path B — os-cfg on an installed computer

Decision D6 (2026-12-13): OS Settings has no joining-key entry. On an installed computer an
administrator gives the key to `os-cfg`, through standard input so it never reaches argv or shell
history, with an `account.machine` approval (`OSElevationRpc.requestElevation`, also over
`--params-stdin`); the full commands are in the user guide
[Add computers without signing in](../../../../user/magelink/joining-keys.md).

1. `os-cfg rpc call SupernetRpc.attachWithKey --params-stdin --elevation-token <token>` with
   `{"joiningKey":"…"}` on stdin.
2. `SupernetRpc.attachWithKey` checks the approval (`requireMachineAdmin`, then Root1's polkit check)
   and calls `OSSupernet.attachWithKey`:
   a. Calls `POST /public/machine/enroll` with the key (same endpoint as installer).
   b. Has Root1 write the machine-wide enrolment (`write_enrollment`).
   c. Writes the per-user `agent-config.json`.
   d. Starts the control channel; Root1 turns the mesh on and meshd registers.
   e. Returns the enrolment result (`machineId`, `subscriptionId`).
3. Settings › Online Accounts › *Private network* shows the mesh state and address once meshd
   has its first map.

### 15.5 Token Lifecycle

| Token type | Issued by | Stored at | TTL | Refresh |
|---|---|---|---|---|
| Joining key | OSPortal admin | OSPortal DB | Admin-configured (default 7 days) | Not refreshable; one-use |
| Agent JWT | OSPortal (at enrolment) | `/var/lib/appmage/agent-token` | As long as the computer belongs to the account | Not needed; removing the computer or leaving the account ends it |

### 15.6 Security Properties

- The joining key alone does not grant access to any machine data. It only enrols the machine into its account.
- No settings are in the enrolment response (config profiles were removed).
- There is no network setup key: the mesh node registers its own public keys over the authenticated agent link.
- All config fetch and enrollment communication happens over TLS. The joining key is transmitted in the HTTPS request body, never in a URL query string visible in logs.
- Replay attacks on the joining key are prevented by the one-use constraint: the key is marked `enrolling` at enrolment, and `used` once the machine's first heartbeat arrives.

## 15.1 Shared provisioning plan and live-media storage modes

All setup entry points normalize into one provisioning plan. The plan contains
identities, locale and time zone, storage mode, selected subsystems and apps,
OSPortal enrollment, and an explicit review/execution boundary. Manual disk
installation adds a target disk and bootloader action. **Keep using this USB
drive** uses `persist-live-media`, deliberately omits disk selection and
bootloader installation, and may only operate on the boot media's existing
AppMageOS data partition.

The live image has two mutually exclusive storage states:

- **Try AppMageOS** uses the build-only `appmage` system account. The physical
  data partition is mounted privately as a seed and `/var` is always a tmpfs.
  On systems with at least 2 GiB RAM its limit is 25% of physical memory;
  smaller systems use a bounded 256–384 MiB allocation. Files, accounts, app
  installations, and settings created during a trial therefore disappear on
  the next boot even when the live medium itself is writable. Read-only media
  remains usable because all trial writes land in RAM.
- **Portable persistence** grows the existing GPT `var` partition through
  `systemd-repart` and its btrfs to the partition, creates the configured
  systemd-homed administrator as UID 1000 on that drive's var (the installer's
  own homed, as for a disk install; never in the live RAM `/home`), applies host/locale settings, and atomically writes
  `/var/lib/appmage/provisioning/portable.json` into the physical data
  partition. This is the only operation that commits trial state to the live
  medium. Future boots see that marker,
  preserve `/var`, end the one-shot live installer session, and show the normal
  greeter. The build-only live account uses a UID below 1000 and is not offered
  by the greeter.

The live-session launcher uses the same VT handoff contract as normal login:
before Wayfire starts it clears VT7, paints the shell background, and hides the
text cursor. This prevents boot-console output from flashing between Plymouth
and the dedicated installer while its local gateway and WebKit surface become
ready.

The portable option is enabled only when the private live-data backing mount is
a writable Btrfs filesystem, the whole backing device is not read-only, and
both `/` and that backing mount resolve to the same boot disk. Read-only/optical
media can still run the trial desktop but cannot claim persistence. The
Technical Preview UI keeps manual disk and setup-code installation marked
Experimental. Their account, region, target, managed-policy, and review
surfaces are browsable, but the final action is disabled. The privileged daemon
independently rejects every disk-write execution while still allowing
non-mutating inventory and plan generation.

The password is held only in the privileged installer's expiring in-memory
plan. It is neither returned in the review model nor written into the portable
provisioning record. The same secret-handling rule applies to manual and
key-assisted setup.

OSPortal has one image default (`APPMAGE_PORTAL_URL`) and an optional persisted
user override. The override takes precedence and is editable from the OSPortal
detail in Quick Settings; it is shared by enrollment, App Center, subsystem
artifacts, and remote management. HTTPS is required except for explicitly
local development endpoints.

## 16. OSPortal Development Artifact Serving

OSPortal is the development and production HTTP surface for AppMageOS downloadable artifacts. The old local Python development server is deprecated. During development, `just instance start --name default` starts OSPortal; OSPortal depends on `OSPortalAgentManager`, so the agent gateway is available with the portal.

Default development endpoints:

| Purpose | URL |
|---|---|
| Development profile | `http://10.0.2.2:4035/v1/development/profile` |
| Subsystem artifacts | `http://10.0.2.2:4035/artifacts/subsystems/` |
| Public installer images | `http://10.0.2.2:4035/artifacts/public/` |
| Raw image tree | `http://10.0.2.2:4035/artifacts/images/` |
| Artifact index | `http://10.0.2.2:4035/artifacts/index.json` |

The OSPortal artifact router has exactly one configurable root:

| Setting | Default |
|---|---|
| `APPMAGEOS_ARTIFACT_ROOT` | `../../AppMageOS/dist` |

`public/`, `subsystems/`, and `images/` are always fixed subpaths of `artifactRoot` — they are deliberately **not** independently configurable via their own env vars. That used to be possible (`APPMAGEOS_SUBSYSTEM_ARTIFACT_ROOT` and friends) and it silently broke subsystem discovery for an unknown period: a stray export pointed `subsystemsRoot` at a directory that never existed, `ArtifactService` swallowed the resulting ENOENT, and the subsystem manifest served an empty list with no error anywhere. Locally, `artifactRoot` resolves relative to OSPortal's cwd (`../../AppMageOS/dist`); on the production server it's set to `/srv/AppMageOS/dist`. Either way, `subsystemsRoot` is always `<artifactRoot>/subsystems` — one value to get right, not four.

Guest subsystem installation uses `APPMAGE_SUBSYSTEM_UPDATE_URL=http://10.0.2.2:4035/artifacts/subsystems`. Development images fetch the initial profile from OSPortal instead of a workspace-local Python server.

Development provisioning writes greetd and user-unit handoff state directly to
the writable `/etc`. AppMage-owned defaults are staged in
`/usr/share/factory/etc` and refreshed by the same materializer used in release;
machine-owned provisioning choices remain untouched across reboot and update.
