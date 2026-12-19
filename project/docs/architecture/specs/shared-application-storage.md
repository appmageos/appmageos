---
schemaVersion: 1
id: architecture/specs/shared-application-storage
title: Shared application storage
description: What accounts on one computer share (downloads and app files) and what always stays private (settings, data and Box instances).
guide: architecture
version: 0.3.0
created: 2026-12-15T12:40:39.823Z
updated: 2026-12-17
last_updated: 2026-12-17
tags: []
links: []
maturity: preview
---
# Shared application storage

## The requirement

Keep the downloads and run them from one place, with each person's data and settings private in their
home. For containers the downloads can be common while individual instances stay separate.

Boxes do not run from one copy: each person gets their own instance. That costs disk space, but the
same images are not downloaded over and over again.

For downloads, share only Box images and the Windows base, and keep Android apps and Windows installers
separate for each person.

This is the requirement. Everything below implements it. Anything that goes further must be agreed
first, and must be marked here as an addition.

**Status words:** *built* means the code exists; *planned* means it does not exist yet.

| App type | Shared by every account | Private to each account | Status |
|---|---|---|---|
| Built-in apps and themes | Part of the OS image | Settings and data | Built |
| App Center apps, themes, widgets, applets | One copy, run from one place | Settings, data, installed version, permissions | Built, [on by default](#the-setting-and-the-release-check) |
| Flatpak | One system-wide installation | Settings and data in `~/.var/app` | Deferred, not in 0.3. Each account has its own installation, as before ([why](#flatpak-sharing-is-deferred)) |
| Boxes (Ubuntu, Arch, Wine base image) | The downloaded base image | The whole Box: its own full copy, packages and files | Not in 0.3. Each account downloads its own ([later](#shared-downloads)) |
| Android apps (APK) | Nothing | The download, the installed app and its data | Built |
| Windows installers | Nothing | The download and the Wine prefix: installed app, registry and data | Built |
| Command-line tools | Nothing separate: they live inside a Box | Everything | Built |
| Experiences | Nothing | Everything | Built |
| System extensions | The whole extension, for the whole device | Nothing | Built |
| Other container images | Decided after 0.3 | | Not in 0.3 |

## Flatpak sharing is deferred

Decided 2026-12-17, after a test with two accounts on an installed system. One system-wide installation works:
one copy on disk, and private data in each person's `~/.var/app`. But in the test only root could install, update
or remove an app. App Center uses `flatpak --user` today, so sharing needs a new path through `org.appmage.Root1`.

## What we do not do

- **No comparing of files between accounts.** No background job looks for identical files or blocks
  in two accounts and merges them. That idea was added on 2026-12-15 without being asked for;
  it was never switched on, and it was removed on 2026-12-17. Do not bring it back.
- **No running Boxes of two accounts from one copy.** Each Box is a full instance. The cost is disk
  space, and that cost is accepted.
- **No caching proxy on the computer.** It would have to open encrypted downloads.
- **No sharing of anything private:** settings, data, Wine prefixes, installed Android apps, packages
  added inside a Box, local builds, private repositories and personal credentials.

## Rules for shared content

1. A person installs, updates, goes back a version and removes for themselves. That never changes
   another person's version, permissions or access.
2. Shared files are checked against their signature or digest before anyone can use them, and only the
   OS can write them.
3. Nobody can list what is shared or see who else uses it.
4. A file is kept while any account uses it and removed after the last one stops.
5. No launch, search or app list waits for shared storage or scans it.
6. When sharing is unavailable, a private installation is always correct.

## Shared downloads

Not in 0.3 (decided 2026-12-17): each account downloads its own Box base images. A test proved the idea, but the
store is not built.

Android apps and Windows installers are not shared. Their digests are public, so a shared file would
let one person find out which apps another person installed.

## App Center apps

One copy lives in `/var/lib/appmage/app-content/`: root-owned, mode 0700, its own subvolume, normal
copy-on-write. Only Root1 opens it. Code: `appmage_storage_server/app_content.py` and
`appmage_dbus_server/app_images.py`.

| Location | Contents |
| --- | --- |
| `/var/lib/appmage/app-content/` | The shared app files and the record of which installations use them. |
| `D/appmage/store/installs.json` | Private list of what this account installed. |
| `D/appmage/apps/<id>/` | Private state and versions. A shared version keeps the signed envelope and a random generation ID here instead of the image. |
| `D/appmage/app-data/<id>/` | Private app data. Never shared. |
| `/run/appmage/apps/<uid>/<id>@<slot>` | Temporary read-only view while the app runs. |

`D` is the account's `XDG_DATA_HOME`. The full layout, with Flatpak, Boxes and Android, is
[where things live](../design/subsystems/storage/user-home-persistence.md#0-where-things-live-the-one-table).

### Installing, updating and removing

- **Install.** The provider verifies listing, publisher, signature and hashes, and prepares a sealed
  private image. Root1 takes the account from the authenticated session, checks that image even if the
  same app is already shared, and stores or reuses the one copy. The answer never says whether it was
  already there. The private image is then removed. Each account still downloads the package and needs
  room for it while installing.
- **Who may use it.** Each installation has its own grant, bound to the account's UUID, the app and the
  generation. A UID reused by a new account gets nothing. The private record alone grants nothing.
- **Update.** The session gets a read-only stream of its own approved version, never a path or folder,
  and downloads only what changed.
- **Run.** Root1 checks the grant and digest, mounts the app read-only, and holds it until it closes.
  An app in use is never deleted, even if its last owner removes it.
- **Remove.** The private state is withdrawn first, then the grant. If a reply is lost, the removal is
  retried from the saved record. The shared copy goes with the last grant.
- **Themes, widgets and applets.** The theme JSON, or the widget's or applet's HTML up to 256 KiB, is
  shared the same way. Edits stay private and win over the shared file.

Root1 checks the verified session agent and polkit `org.appmage.apps.content` for every request.

## Power cuts and damaged app files (2026-12-17)

**What went wrong.** An installed app image is protected with fs-verity. Btrfs does not write
fs-verity data to its fsync log (checked in the source of the kernel we ship, 7.3.8: `tree-log.c`
never handles it). After `fsync` alone, a power cut leaves a file that is marked as protected but
has lost its protection data. The kernel then refuses every open (`EMSGSIZE`), so the app is gone.
This hit private and shared installs alike.

**The rule.** An fs-verity file is committed before anything points to it: seal, commit, then put in
place. `fsync` is not a commit.

- The session commits once per installation, never per file (`FsVerity.js` `commit`). It does this
  after the version's folder has its final name and before `state.json` points to it. The first live
  power cut showed why: `state.json` was on disk, the folder's new name was not, and the app was gone.
- Root1 also commits a shared payload once, before it offers it to anyone (`app_content.commit`).
- The commit is Btrfs's own (`START_SYNC`, `WAIT_SYNC`), not `syncfs`, which would also wait for
  every other program's unwritten data. `syncfs` is used only where Btrfs's call does not exist.
- If the commit fails, nothing is installed.

**Repair.** A file the kernel refuses to open is reported as `APP_DAMAGED`, never as "not found".
The person gets one translated notice per app, which says to install it again and
that its data is kept. Installing again replaces the damaged file; for a shared app this
repairs it for every account that uses it. A damaged file never blocks removal, is never offered as
the version to go back to, and an update downloads everything instead of reusing it.

**Other places.** Themes and widgets seal a staging file, and only Root1's shared copy stays, so they
use the same commit. No other part of the OS enables fs-verity (Boxes, Flatpak and system updates
do not).

**The Store's own list.** `installs.json` is written after `state.json`. If a power cut comes
between them, the app opens but is not on the list. `AppStoreService.installed` then reads it from
the app's own checked record, so App Center shows it and can update and remove it, and a store
withdrawal turns it off like any other app. Before this, an app missing from the list was also
missed by a withdrawal.

Tests: `tests/storage/test_app_content.py`, `system-ui-server/tests/app-damaged.test.js`,
`system-ui-server/tests/app-store-device.test.js`.

### Locks (2026-12-17)

No lock in the device app store is waited for without a limit. A change waits at most 15 seconds and
opening an app at most 3 (it runs on Root1's main loop). After that the caller gets `BUSY` and nothing
has changed: an uninstall takes the lock on the app's files before it withdraws the installation. If
removing an account is interrupted this way, the next change or Root1's start finishes it.
Code: `_flock` in `app_content.py`; test: `test_a_stuck_lock_never_holds_anyone_and_changes_nothing`.

## The setting and the release check

Root1 reads one machine setting each time it decides; no restart is needed:

- the OS default, read-only in the image: `/usr/share/appmage/shared-app-storage.json`;
- an administrator's override, root-owned: `/var/lib/appmage/config/shared-app-storage.json`, for
  example `{"store": false}`.

The only key is `store` (App Center apps). Anything missing, unreadable or malformed counts as off.
Turning it off stops new sharing; apps already shared keep working. Code:
`appmage_dbus_server/shared_app_storage.py`.

0.3 ships with sharing **on**. It passed on an installed test VM with two accounts, including
power cuts and repair. The erase-install test of the release image must pass too. That test (`just test-installer-e2e erase dev --instance <remote>`) runs
`it_assert_shared_storage`: the app is stored once, each account's records and data are unreadable
to the other, one account can update, go back and remove alone, and everything survives a Root1
restart, a power cut and the removal of an account. `IT_SKIP_SHARED_STORAGE=1` skips it.

To check an installed computer by hand, sign in two accounts with Store access (`A` and `B` are their UIDs).
`install` uses App Center, so start with none of these apps installed:

```bash
just run --instance <n> -- cat /usr/share/appmage/shared-app-storage.json        # "store": true
just run --instance <n> -- ls /var/lib/appmage/config/shared-app-storage.json    # No such file
just write --instance <n> /tmp/appmage-it-app-center.py scripts/lib/it-app-center-guest.py
just write --instance <n> /tmp/ss.py scripts/lib/it-shared-storage-guest.py
just run --instance <n> -- python3 -I /tmp/ss.py install A store local.me.SubWatch
just run --instance <n> -- python3 -I /tmp/ss.py install A store app.omnix.app
just run --instance <n> -- python3 -I /tmp/ss.py store local.me.SubWatch A B     # note "payloads" and "pins"
just run --instance <n> -- python3 -I /tmp/ss.py install B store local.me.SubWatch
just run --instance <n> -- python3 -I /tmp/ss.py store local.me.SubWatch A B     # same "payloads", "pins" one more, "privateImages" 0 and 0
just run --instance <n> -- python3 -I /tmp/ss.py launch A store local.me.SubWatch
just run --instance <n> -- python3 -I /tmp/ss.py privacy A B local.me.SubWatch   # "ok": true
just run --instance <n> -- python3 -I /tmp/ss.py uninstall A store local.me.SubWatch
just run --instance <n> -- python3 -I /tmp/ss.py launch B store local.me.SubWatch
```

Every `ss.py` line must print `RESULT {"ok": true, ...}`.

Tests without a machine: `just test-storage`, `tests/root1/test_app_images.py`,
`tests/root1/test_shared_app_storage.py` and the App Center suites in `system-ui-server/tests`.

## Account provisioning and rootless file ownership

Live account setup, first boot and Root1 account creation use the same allocator. Preserve both the order and the numeric ranges of existing [subuid](https://man7.org/linux/man-pages/man5/subuid.5.html) and [subgid](https://man7.org/linux/man-pages/man5/subgid.5.html) entries. Changing either can invalidate ownership in existing Podman layers. The allocator serializes AppMage writers, recognizes numeric account entries, appends only missing mappings and refuses unsafe or insufficient mappings. It does not coordinate manual edits by an administrator. The image still seeds the live account through usermod.

Local tests confirmed that reprovisioning after a second account retained both files byte-for-byte with unchanged inodes. Concurrent provisioning produced disjoint ranges. A failure between file replacements preserved the completed mapping on retry. Existing administrator allocations can differ between the UID and GID files. See the account removal checks below.

## Removing a user

The rules, the list of places, the removal record and recovery are in [When an account is deleted](../design/subsystems/storage/user-home-persistence.md#when-an-account-is-deleted). This section covers only what shared storage adds. Settings and `os-cfg user delete` share one operation in Root1. It needs a local account with a valid homed UUID and nobody signed in to it. Neither the UID nor the UUID comes from the caller. The container pool names `volumes` and `volumes-nocow` are reserved.

Account changes run one at a time, under a lock file in `/run/appmage/storage`. Removal also takes the exclusive lock `/run/appmage/storage/account-<uid>.lock`. A running [Box backup or recovery publication](linux-boxes.md) holds a shared lock for that account, so removal is refused before any data moves, and the administrator can try again when it ends.

Each place in `account_storage.PLACES` moves into a root-owned mode 0700 `.retired/<target>` directory under its original parent, with the same [atomic no-replace operation](https://man7.org/linux/man-pages/man2/rename.2.html) as Files. The home's backing folder moves last. Parents are opened without following links. No user tree is traversed and no files are copied.

The removed account's references to shared apps end in both cases. Content that other accounts still use stays. By default the account's own data is kept, still uses space and keeps its original encryption properties. An administrator can choose to erase it with the account, or later in Settings, Storage. Erasing starts only after homed has confirmed that the account is gone.

An interrupted removal is finished or undone by the computer itself, from the removal record. An older development account without a UUID cannot use this operation. An account removed directly with `homectl` skips it: its data outside the home is set aside when a new account would meet it, and is then listed as kept data.
