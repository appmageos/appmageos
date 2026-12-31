---
title: User Home and Storage Persistence Architecture
status: accepted
date: 2026-06-23
description: Technical preview documentation for User Home and Storage Persistence Architecture.
guide: architecture
version: 0.1.0
last_updated: 2026-12-25
maturity: concept
---

# User Home and Storage Persistence Architecture

This document describes how user home directories and system configurations are stored, persisted, and protected in the immutable environment of AppMageOS.

---

## 0. Where things live (the one table)

This is the single table of where each kind of data lives, for 0.3. Other docs link here and do not
restate it. Code is the source: the resolver `appmage_user_dirs.py` (§1b) for per-user
config/data/state/cache, `appmage-installerd.py` `ensure_var_subvolumes` and
`appmage-storage-subvolumes.conf` for subvolumes and No_COW, and
`appmage-portable-write-policy.sh` for the cache mount. Verified on a portable USB install
`manual` (0.3.0-alpha.1, build 20261217.b6b5d481, user UID 1000) on 2026-12-17.

**Account classes** (resolver `account_class`, §1b):

- **human**: a homed account on a persistent install (installed, portable or development
  marker). Its data has moved into the home (`APPMAGE_HOME_DATA=home`). A person whose 0.2 data
  has not moved yet keeps the `var` layout until the move succeeds.
- **live**: the same kind of account on the live or installer medium (`/run/appmage/live-var-size`
  exists). Everything is in RAM.
- **system**: the greeter, root and non-homed accounts, such as the development `appmage` account
  on a dev image.

**Encryption at rest** is per computer, never per home ([Disk Encryption and Home
Storage](../../../specs/disk-encryption-and-home-storage.md)):

- **Protected install**: the computer has a TPM2, the person kept *Encrypt this computer* and it
  is not a portable USB install. The whole `var` partition is LUKS2, so every row below that is on
  `var` is encrypted: `/home`, `/var/lib`, `/var/cache` and `/var/log`.
- **Unprotected install**: anything else, including every portable USB install and every 0.2
  install. Nothing is encrypted at rest.
- **Never encrypted**: the root image (EROFS, public content) and the ESP.

**CoW.** The `var` partition is Btrfs (`compress=zstd:3`), and every location is copy-on-write
(checksummed, compressed) unless the table says **No_COW**. No_COW files are rewritten in place,
with no checksum and no compression. No_COW only applies to files created after the flag is set
on their directory.

| What | human (0.3, moved) | live | system | CoW |
|---|---|---|---|---|
| Personal files (Documents, Downloads, ...) | `/home/<name>` (homed subvolume home `/home/<name>.homedir` under `/var/home`, §1) | the live account's directory home on the RAM `/var` | n/a | CoW |
| App settings (`XDG_CONFIG_HOME`) | `~/.config` (`desktop-config/`, `appmage/keyring/`, `containers/storage.conf`, ...) | `/var/lib/appmage/users/<uid>/config` | same as live | CoW |
| App data (`XDG_DATA_HOME`): Mail, Chat, Contacts, Calendar, VoIP, assets, Projects, Store records | `~/.local/share/appmage/<app>/` (e.g. `mail/mail.db`, `chat/chat.db`, SQLite in WAL mode) | `/var/lib/appmage/users/<uid>/data` | same as live | CoW; database folders **No_COW** (see "Database folders") |
| App state (`XDG_STATE_HOME`) and session files (`APPMAGE_STATE_DIR`: session and elevation secrets, agent token, Supernet, `trusted-devices.json`, `home-data.json` marker) | `~/.local/state`, `~/.local/state/appmage` | `/var/lib/appmage/users/<uid>/state` and the store root | same as live | CoW |
| Assistant threads and settings | `~/.config/desktop-config/ai-agent/` (`threads.db`); approvals in `~/.local/state/appmage/ai-agent/` | under `/var/lib/appmage/users/<uid>/config` | same as live | CoW; `threads.db` **No_COW** |
| Cache (`XDG_CACHE_HOME`): shell and app caches, icons, fontconfig, gstreamer, bun, TTS | `/var/cache/appmage/users/<uid>` (never in the home; never trimmed by the OS, only emptied for idle accounts when the disk is nearly full, "Cache tier" in [persistent storage](../../../specs/persistent-storage-backup-sync-security-foundation.md)) | same path, on a separate 1.5 GB tmpfs | same path | **No_COW** by design. See known gaps: on a promoted (portable) cache it is CoW. |
| Browser profile (cookies, site storage, ITP, media keys) | `$XDG_DATA_HOME/appmage/browser` (default profile) and `.../browser/profiles/<id>/` | under the var layout's data | n/a | **No_COW** |
| Browser HTTP cache, HSTS, Cache Storage | `$XDG_CACHE_HOME/appmage/browser[/profiles/<id>]` (`WebKitCache/`) | same, in RAM | n/a | No_COW (see gaps) |
| Desktop shell's own WebKit data / cache | `~/.local/share/shell/storage` / `$XDG_CACHE_HOME/shell` | under the var layout / RAM | greeter: its own `/var/lib/appmage/users/<uid>` and cache | **No_COW** (greeter data: CoW) / No_COW |
| External web-app pools | `$XDG_DATA_HOME/appmage/web-pools/<pool>` / `$XDG_CACHE_HOME/appmage/web-pools/<pool>` | same rule | n/a | **No_COW** / No_COW |
| Private windows | in memory only (`NetworkSession::new_ephemeral`) | same | n/a | n/a |
| Store app installs (signed native and web) | private records `$XDG_DATA_HOME/appmage/store/installs.json`, images `.../appmage/apps/<id>/versions/<slot>/image.erofs`, app data `.../appmage/app-data/<id>/`, launch view `/run/appmage/apps/<uid>/<id>@<slot>` | same rule | n/a | CoW |
| Shared app content (one copy for every account) | `/var/lib/appmage/app-content/` (root, 0700, own subvolume). Used when the machine setting's `store` key is on (OS default `/usr/share/appmage/shared-app-storage.json`, admin override `/var/lib/appmage/config/shared-app-storage.json`); off means every account keeps a private copy ([shared application storage](../../../specs/shared-application-storage.md#the-setting-and-the-release-check)) | not used (no persistent account) | n/a | CoW |
| Flatpak user installation | `/var/lib/appmage/users/<uid>/data/flatpak` (`FLATPAK_USER_DIR`; stays in `/var` for every class). Flatpak app data: `~/.var/app/<id>` | same path, in RAM | same path | CoW |
| Flatpak system installation | `/var/lib/flatpak` (own subvolume) | in RAM | same | CoW |
| Linux and Wine Boxes (rootless Podman graph and Box homes as named volumes) | `/var/lib/appmage/containers/<name>` (graphroot from `~/.config/containers/storage.conf`). Download scratch: `$XDG_DATA_HOME/appmage-boxes` | `/var/lib/appmage/users/<uid>/data/containers/storage` (no `storage.conf` under the var-layout config) | same as live | CoW (`overlay` driver) |
| Opt-in volume pool for database-style containers | `/var/lib/appmage/containers/volumes-nocow` | same | same | **No_COW** |
| Android Box (Waydroid) | data and launchers `/var/lib/appmage/users/<uid>/data/waydroid`, `.../data/applications/waydroid.*` (stays in `/var`: Android UIDs cannot be chowned inside an idmapped home); system/vendor images `/var/lib/waydroid/images` (shared, own subvolume) | same paths, in RAM | same | CoW |
| Machines definitions | `/var/lib/appmage/machines/users/<uid>` (owned by the account, 0700; parent 1777; [Machines §15](../web-runtime/machines-app.md)) | in RAM | same | CoW |
| Incus storage pool loop images | `/var/lib/incus/disks` | in RAM | same | **No_COW** |
| Mesa shader cache | `/var/lib/appmage/cache/mesa/<uid>` (`MESA_SHADER_CACHE_DIR`, own subvolume) | in RAM, made at each start (since 0.4) | same | **No_COW** |
| Root-owned per-user records (jobs, storage accounts, Cloud Drives pending writes, backup policies) | `/var/lib/appmage/storage` (own subvolume) | in RAM | same | CoW |
| Home-data move status and held old copy | `/var/lib/appmage/home-data/<uid>.json`, `/var/lib/appmage/home-data-migrated/` (root only) | n/a | n/a | CoW |
| System journal | `/var/log/journal` (own `log` subvolume; journald's own `journal-nocow.conf` sets +C) | in RAM | same | **No_COW** |
| Shell and session logs | `~/shell-desktop.log`, `~/shell-browser.log`, `~/uwsm-start.log` in the home, copied there from memory by `appmage-log-keeper`; `/var/log/appmage/` for system services (AGENTS.md §11) | same rule | same | CoW |
| `/var/tmp`, `/tmp` | `/tmp`: tmpfs. `/var/tmp`: on an internal disk a folder that is emptied at every start, on USB and SD cards 256 MiB tmpfs | tmpfs | tmpfs | n/a |

**Known gaps found on 2026-12-17** (live on `manual`, reported to the coordinator; code, not
docs, has to change):

1. **The per-user cache is CoW on a portable install.** The portable path promotes the seed
   `/var/cache` (it already holds `appmage/`, `fontconfig/`, `pacman/`, ...) into a subvolume and
   only then sets +C on its top directory. The copied subdirectories keep CoW, and Btrfs gives a
   new file the flag of its own parent directory, so all of `/var/cache/appmage/users/<uid>` is
   CoW: 0 of 400 sampled cache files had +C. Fixed 2026-12-17: the installer sets +C on every
   promoted cache directory, and the boot policy sets it on every directory below `/var/cache`
   once while `/var/cache/appmage` lacks it ("No_COW repair" in the cache tier spec).
2. **Caches written into the home** bypassed the cache tier. Fixed 2026-12-17 for wallpaper traits,
   Media's video thumbnails and Studio's shared scenes and sounds, which now use `XDG_CACHE_HOME`.
   The clipboard history (`~/.cache/cliphist/db`) is state, not cache. It stays CoW in the home
   and is excluded from backups only by the `~/.cache/**` rule.
3. **The user manager's `XDG_DATA_DIRS` names `~/.local/share/flatpak/exports/share`**, not the
   user installation's `/var/lib/appmage/users/<uid>/data/flatpak/exports/share`. The cause is
   Flatpak's own `60-flatpak` generator.
4. **A 0.2 person's Linux and Wine Boxes after the move.** In the 0.2 `var` layout the Box graph
   was `/var/lib/appmage/users/<uid>/data/containers/storage`, and the resolver leaves it there
   (`STAYS`). After the move `XDG_CONFIG_HOME=~/.config`, so Podman reads `storage.conf` and uses
   `/var/lib/appmage/containers/<name>`, and existing Boxes may no longer be found. This needs a
   0.2→0.3 upgrade test with a Box.
5. **SQLite databases in the home were CoW.** Changed 2026-12-17, see *Database folders* below.
   Checked by unit tests only so far; a portable install still has to confirm it.

### Database folders

SQLite rewrites and syncs small pieces of the same files. On compressed CoW Btrfs each of those
writes allocates new extents and metadata, which a USB stick handles badly. These folders are
therefore No_COW. The one list is `STORES` in `/usr/lib/appmage/appmage_nocow_stores.py`:

- **Whole tree:** the Browser profile, external web-app pools, the shell's own WebKit data and the
  WhatsApp accounts.
- **The folder only:** Mail, Chat, Contacts, Calendar, VoIP, Media, assets, Assistant threads and the keyring.
  Their `blobs`, `media`, `staging` and `ics` subfolders stay CoW, so a person's attachments keep
  their checksums.

`appmage-home-layout` applies it as the person at every login, before the session starts.

- **Existing databases:** copied byte for byte into No_COW files, synced once, then renamed over the
  originals. Because the bytes are identical, a power cut between two renames leaves the same
  database. This is skipped while the person's user manager or session server runs.
- **Limits per login:** 128 MiB and 60 seconds; the rest continues at the next login. A database over
  64 MiB stays CoW, but its `-wal`, the file SQLite syncs, is No_COW through the folder.
- **Finished state:** the folder's own flag, set last.
- **Cache tier:** favicon databases made before their folder was No_COW are rewritten the same way.

**The trade.** No_COW files have no Btrfs checksum and no compression, so silent damage on a bad disk
is not detected in them. SQLite checksums its write-ahead log but not the main file. We accept that
for databases, which are rewritten in place all the time. Documents, photos and attachments stay CoW.

### Sync budget for a link click

Target: **0 fsyncs on the UI path** (the Browser's main thread, the web page's
process and the compositor). The limit for all processes together is set from the first measurement
on a portable install; it is **not measured yet**, and syncs are not proven to be the cause of the
observed stalls.

| Writer | Syncs today, from the source |
|---|---|
| Cookies, HSTS (libsoup) | none: `synchronous=OFF` |
| Tracking prevention, LocalStorage, favicons (WebKit, WAL) | the system SQLite default, which is one sync per commit in Arch's build. LocalStorage commits every 500 ms while a page writes |
| Our own app databases (WAL) | only at a checkpoint: `synchronous=NORMAL` |

Open decision: give WebKit's databases `synchronous=NORMAL` too (consistent after a power cut, but
the last commits can be lost). A WebKit-only change is preferred over a new system-wide default.

---

## 1. User Home Directory Persistence (`systemd-homed`)

In production, AppMageOS enforces a strict read-only root system partition. To guarantee security and portability of user profiles:
* **Storage Backend:** Home directories are managed dynamically by **`systemd-homed`**.
* **Persistent Location:** The release image has a writable Btrfs `/var` partition. AppMageOS creates `/var/home` as a Btrfs subvolume and bind-mounts it at `/home` before `systemd-homed` starts.
* **Account identity:** Root1 assigns a fresh UUID when creating a homed record, even when a previous name and UID are reused. Accounts created before 0.3 have none. `appmage-account-identity-upgrade.service` runs once at boot before `systemd-homed` and Root1 (statically wanted by homed, so an image upgrade enables it without presets): it adds a UUID to each local host record, re-signs it with homed's own `local.private`, and binds the account's existing root-owned records in the same pass (`owner_identity.stamp_legacy`). A root-only marker in `/var/lib/appmage/storage/identity-upgrade/` makes an interrupted run finish with the same UUID; the original record is kept as `<user>.identity.pre-uuid`. homed copies the newer host record into the embedded one at the next activation. A record whose current signature cannot be reproduced is left unchanged. Resuming staged provisioning retains the original record. Accounts without a UUID get no [shared app content](../../../specs/shared-application-storage.md#app-center-apps). Storage checks the active home against the local name, home path and primary GID returned for the requested UID. The primary GID can differ from the UID.
* **Stage 1 Homes:** Homed uses directory storage. The backing store is `/home/<username>.homedir` (physically `/var/home/<username>.homedir`) and the active login path is `/home/<username>`.
* **Home storage and encryption (decided 2026-12-17):** every new account, including the installer's first person, is a homed `storage: "subvolume"` home (`/home/<user>.homedir`, a btrfs subvolume under `/var/home`) with no `diskSize`, so all homes share the drive's free space and nobody can be locked out because space was set aside for someone else. There is no per-home LUKS, no per-home recovery key, no automatic home sizing and no screen for growing a home. Encryption at rest is whole-`var`: on a machine with a working TPM2, when the person keeps *Encrypt this computer* at install, the `var` partition (which holds `/var` and `/home`) is LUKS2 and unlocks automatically through the TPM2 at startup; one machine recovery key opens it when the TPM can't. Administrators can see that key again and replace it in Settings › Security, and an administrator who forgot their password can reset it on the login screen with this computer's recovery key. Root and administrators can read every home while the system runs (accepted, same as FileVault/BitLocker); homes are protected by file permissions (0700) and homed. Optional **home folder limits** (admin-only, off by default) apply homed `diskSize` to a subvolume home as a btrfs simple-quota limit (Settings › Users › *Home folder limit*, Root1 `UsersSetHomeLimit`). 0.2 machines keep their `directory` homes. The live/Try account stays a directory home (`ensure-default-homed-user`). Full design, Root1 methods and wording: [Disk Encryption and Home Storage](../../../specs/disk-encryption-and-home-storage.md).
* **Account removal:** The account manager checks the inactive homed identity and sets aside everything the account left outside its home before releasing the user name or UID: [When an account is deleted](#when-an-account-is-deleted). For locks and failures see [Removing a user](../../../specs/shared-application-storage.md#removing-a-user).
* **Dynamic Mount Cycle:**
  1. The Rust login shell authenticates through greetd/PAM, including `pam_systemd_home.so` and `pam_systemd.so`.
  2. Homed activates the backing directory at `/home/<username>`.
  3. Homed deactivates it after the final login session exits.
* **Identity Source:** Settings and `os-cfg user` create and update human users through homed. `getent`, `id`, and `userdbctl` remain the supported NSS/userdb inspection tools.
* **Development Account Compatibility:** The factory development account `appmage` is explicitly assigned UID/GID 1000 because existing VM tooling addresses its session socket by UID. Additional users use homed's allocator.
* **Signing Identity:** `/var/lib/systemd/home/local.private` and `local.public` are provisioned before homed starts and persist on `/var`. They are required to modify locally signed user records and must be included in device-state backup/recovery policy.
* **Autologin:** Passwordless greetd `initial_session` autologin is disabled. The greeter submits credentials through PAM so `pam_systemd_home.so` can authenticate and activate the home.

### When an account is deleted

> **Status 2026-12-17:** built and unit tested. **Erasing is switched off** (`account_erase.ENABLED`)
> until the security review has passed it: the checkbox and the Erase buttons are hidden, and Root1
> and the erase unit refuse too. Deleting always keeps the data until then. Not yet proven on a real machine: deletion with
> both choices, a power cut during deletion and during erasing, and a real btrfs home.

**Rule 1: a new account never gets anything an earlier account left, even with the same name and
the same UID.** homed derives the UID from the name, so making the same name again usually gives
the same UID. Only the account's UUID is always new.

**Rule 2: the administrator chooses what happens to the data.** The
delete confirmation has a checkbox, off by default: *Also erase this person's files, Boxes and app
data. This can't be undone.*

| | Kept (default, and whenever the choice is missing) | Erased (the checkbox is on) |
|---|---|---|
| Account and sign-in | Removed | Removed |
| Home folder, app data, Boxes, caches, records | Moved aside, root only. Never attached to a later account. Still uses space | Moved aside the same way, then erased |
| Later | Settings › Storage lists it with name, date and size. An administrator can erase it there | Nothing is left to list |

**Damaged records** (a job, policy or account file that is no whole record any more, renamed to `.damaged` or
`.corrupt.<time>`) go with the account they still name. Many name nobody any more: Root1 removes a damaged record
30 days after it was set aside.

**Always ended, in both cases:** which AppMage Account the UID is (`linked-logins`), automatic
login, the linger marker, administrator approvals still open for the UID, drives and syncs
assigned to the person, and the account's homed record with its groups, which is what remote
sign-in checks. The computer itself stays joined to its AppMage Account: that belongs to the
device. The dialog says so when the person has an AppMage login, and points to where to leave.

**Always left:** Store apps other accounts still use (only this account's references go), and the
virtual machines. Incus has no per-account projects here: only administrators (`incus-admin`) can
open it, and every administrator sees the same machines, whoever made them. An administrator made
later can open them. The dialog says this when the computer has any.

| Place under `/var` | What it holds | Kept / erased |
|---|---|---|
| `home/<name>.homedir` | The home folder | yes |
| `lib/appmage/users/<uid>` | App data outside the home, Flatpak, Android, 0.2 Boxes | yes |
| `cache/appmage/users/<uid>`, `lib/appmage/cache/mesa/<uid>` | Caches | yes |
| `lib/appmage/containers/<name>` | Boxes | yes |
| `lib/appmage/storage/box-recovery/<uid>` | Scanned Box recovery copies | yes |
| `lib/appmage/machines/users/<uid>` | The account's machine records | yes |
| `lib/appmage/home-data*`, `storage/identity-upgrade` | Migration state and held copies | yes |
| Records naming the UID inside (`owner_identity.RECORD_DIRS`) | Jobs, approvals, storage accounts, policies | yes |
| `lib/appmage/linked-logins/<uid>.json`, `lib/systemd/linger/<name>`, `lib/appmage/config/autologin.json` | Identity and access | Always removed |
| `lib/appmage/greeter.json` | Last name used on the login screen | Left. It only preselects a name that is in the list |
| `/etc/subuid`, `/etc/subgid` | Number ranges for Boxes | Left, so a range is never given to somebody else |
| `lib/appmage/app-content`, `lib/incus` | Shared apps, virtual machines | See above |

A new per-account place outside the home must be added to `account_storage.PLACES` or
`owner_identity`, and to this table.

**The choice** is the explicit boolean `erase`, from the dialog through `SystemRpc.deleteUser` and
Root1 `UserManage`, or `os-cfg user delete --erase`. Missing means keep, and Root1 refuses anything
that is not a boolean. Erasing needs the administrator window in Root1 as well. Only a person can
choose it: the dialog is `humanOnly`, `deleteUser` refuses `erase` from the Assistant or an
automation, and `DiskRpc.eraseKeptAccount` is `agent: false`. The native fallback dialog cannot show
the checkbox, so it keeps the data.

**The record.** Every change with more than one step has one record, root only and synced to disk
before the step it describes (`account_journal.py`), in `lib/appmage/removed-accounts/`:

| Record | Phase | Meaning |
|---|---|---|
| `pending/<target>.json` | `creating` | The name and UID of a new account are being cleared; homed is not asked for it yet |
| | `cleared` | homed makes it, or has made it. Nothing is ever cleared again from here on |
| | `undoing` | It is being taken back |
| | `moving` | An account is being removed; homed may still have it |
| | `finishing` | homed confirmed that it is gone |
| `<target>.json` | `kept` | The data is kept. This is what Storage lists |
| | `erasing` | The data is being erased. Never turned into `kept`. `failures` counts the tries that failed |

`<target>` is `<account UUID>-<random>`, or `leftover-<random>` for data whose account is unknown or
was removed earlier.

**Deleting an account**, in a worker thread of Root1:

1. Refuse what can be refused before anything changes: a person signed in, an account homed does
   not confirm, an unsafe storage folder, another change running.
2. Write the record (`moving`).
3. Stop the account's drive and sync units and its processes. Anything that does not stop ends the
   removal, and the account stays.
4. Move each place into a root-only `.retired/<target>` beside it, the home last. This is a rename
   on the same file system: nothing is copied and no tree is walked. Mounts inside it (FUSE
   included) move along and are detached there, where no other account can swap a folder on the way
   to them. Only a mount on the entry itself stops a rename; that one is detached first, through the
   open parent folder and without following a link.
5. Check again that nothing of the account runs, then ask homed to remove it. With the home moved
   away, homed only unregisters the account.
6. Ask homed whether the account's UUID is gone. Only a clear "no such home" counts. If the account
   is still there, everything goes back. If homed does not answer, the record stays `moving`.
7. End sign-in links, assignments and per-UID runtime files. Write `kept` or `erasing`.

**Erasing** runs in its own low-priority unit, `appmage-removed-accounts.service`, never in Root1.
It works on open folder handles, never follows a link and never enters another mount. Nested btrfs
subvolumes are deleted as subvolumes. The record goes only after every folder is gone and the disk
has it, so "erased" is said only when it is true. If that takes longer than 20 seconds, the answer
is `erasing`, and Storage lists the entry until it is gone. If erasing fails, for any reason, the
unit tries again later each time (1 minute, up to an hour). After five failures it stops, and Storage
shows the administrator that erasing didn't finish, with a button to try again.

**The Assistant cannot erase.** Root1 looks at the caller's systemd unit, through the process handle
(pidfd) the bus recorded when the caller connected, so neither the form of the command nor a reused
PID matters. A caller in an Assistant root job (`appmage-agent-root-*`) is refused, and so is one
that can't be identified. The refused commands in `PrivilegedCommand.js` and `agent_commands.py` and
the job's `APPMAGE_ACTOR` only give a quicker answer. Removing an account without erasing is asked
of the person every time, whatever rule, allowance, plan or mode applies.

This has a limit. A root command that a person approved can delete any file by other means, such as
`rm`, or leave its unit on purpose. It can also hide from the text checks what it does. For those the
approval of the command is the protection.

**After a crash or a power cut** `appmage-account-recovery.service` settles open records before
anybody can sign in: before the login screen and before `systemd-user-sessions` allows text and SSH
sign-ins. The unit is linked in `/usr`, so upgraded computers have it too. Root1 does the same when it starts, and each minute while one is open. If homed
still has the account's UUID, everything moves back. If it is gone, the recorded choice is completed.

**Creating an account** chooses the UID itself, from homed's range and first by a hash of the name. It
must be free: homed and the user database both say so, and no open record names it. The name and
the UID are then cleared: data of earlier accounts becomes a `leftover-` entry, and their units,
processes, assignments and runtime files end. Only after the record says `cleared` is homed asked to
make the account with that UID. So no account ever exists that could reach older data, and after a
cut at any point nothing of the new person is moved. A failed creation is taken back, but never once
somebody has signed in (homed counts that): then it is finished instead.

An open removal of the same UID is settled before a creation clears it. A removal that is finished
late leaves runtime files and assignments alone when the UID already has another account.

**Who sees the list:** only administrators get names, dates and sizes from Root1.

**Data from accounts deleted before 0.3**, or directly with `homectl`, is never erased by itself. It
appears in the list like any other entry.

**Locks.** One account change runs at a time, under a lock file in a root-only folder
(`/run/appmage/storage`). No lock is taken on a folder another account can open, and every wait has
a deadline.

**Known limits.** `appmage_dbus_server.drives` gives "everyone on this computer" drives only to UIDs
below 60000, so accounts homed numbers itself (60001 to 60513) miss them. The folders in
`account_storage.SHARED` are still world-writable and sticky; removal sweeps them.

Erasing deletes the files. It does not overwrite the drive: on a protected computer the drive is
encrypted, on others deleted blocks can be recoverable until they are reused.

Tests: `tests/root1/test_account_removal.py` (a cut before and after each durable step, hostile
folders, links, mounts), `tests/root1/test_agent_jobs.py` (who may erase) and
`tests/root1/test_domains.py`; `user-delete-data-choice.test.js`,
`users-delete-choice.test.js` and `unified-dialog-option.test.js` for the choice. The installer e2e
deletes and recreates an account with the same name.

## 1a. User folders (Desktop, Documents, Downloads, ...)

Rule (2026-12-12): every app looks for and saves its files in the right folder. Enforced by
`system-ui-server/tests/user-dirs.test.js` and `system-ui-server/tests/no-hardcoded-user-folders.test.js`.

* **U1 Which folders.** Every account has eight standard folders, by these English names: `Desktop`, `Documents`,
  `Downloads`, `Music`, `Pictures`, `Videos`, `Templates`, `Public`. The OS has no `Projects` folder: the Projects
  app keeps its data itself. So `XDG_PROJECTS_DIR` is not written, and an existing entry for it is left alone. Folder
  names are not translated: `~/.config/user-dirs.locale` is `C`. A UI label may be translated; the folder name is not.
* **U2 One resolver.** The folder for each kind of file comes from one resolver:
  `system-ui-server/src/server/helpers/user-dirs.js`. The server reaches it through
  `FileManagerService.getUserDirectories` and `readUserDirectories(home)`, and through `@appmage/app-sdk/server` for
  app backends. Clients reach it through `FileManagerRpc.getUserDirectories` and `FileManagerRpc.getPickerPlaces`. It
  reads `~/.config/user-dirs.dirs` (XDG format). A value is ignored, and the standard name inside home is used instead,
  when it is missing or in an unsupported form, or when it points at the home folder itself or above it. A standard
  folder is **never** bare home. The file is re-read when it changes.
* **U3 Who creates them, and when.** A new account gets the folders and `user-dirs.dirs` from `/etc/skel`; homed copies
  skel when it creates the home. At every session start, the session server (`OSDesktopInitService`) creates any
  folder that `user-dirs.dirs` names but that is missing. Folders come before any rewrite of the file. That way, an
  `xdg-user-dirs-update` run never finds a missing folder and resets the entry to `$HOME`. `xdg-user-dirs` is not
  installed in the image. `appmage-start-session` only creates the Trash folders; `/etc/skel` holds nothing of the Trash.
  Where they are missing (the live session, or removed by another program), opening the Trash in Files or the first
  deletion makes them.
* **U4 What `user-dirs.dirs` contains, and repair.** It holds one line per standard folder:
  `XDG_DESKTOP_DIR="$HOME/Desktop"`, `XDG_DOWNLOAD_DIR="$HOME/Downloads"`, `XDG_TEMPLATES_DIR="$HOME/Templates"`,
  `XDG_PUBLICSHARE_DIR="$HOME/Public"`, `XDG_DOCUMENTS_DIR="$HOME/Documents"`, `XDG_MUSIC_DIR="$HOME/Music"`,
  `XDG_PICTURES_DIR="$HOME/Pictures"` and `XDG_VIDEOS_DIR="$HOME/Videos"`. Images before 2026-12-12 shipped every entry
  as `"$HOME/"`, which made every GLib, portal and Flatpak app save into home. At session start the server repairs the
  file, and the repair is idempotent:
  * An entry that points at home itself is rewritten to its standard folder. That covers `"$HOME/"`, `"$HOME"`, the
    absolute home path, or a folder above home.
  * A missing standard entry is appended.
  * Every other line is kept byte for byte: comments, non-standard entries, and customised values.
  * The change is written atomically and logged through the structured logger (`Repaired the standard folders in
    user-dirs.dirs`, with each `{key, from, to}`).
  * A symlinked file is left alone.
* **U5 A customised value is kept.** A value the person chose is never rewritten, for example
  `XDG_PICTURES_DIR="$HOME/Fotos"` or `"/mnt/media/Music"`. Every first-party app follows it, through U2. Nothing in
  home is ever moved or deleted by this mechanism. Files that earlier landed in home stay there.
* **U6 Where each app opens and saves by default.** Each kind of file has one standard folder. An app's own subfolder
  sits inside it, and the subfolder is created on first save.

  | App / tool | Opens from | Saves to |
  | --- | --- | --- |
  | Camera | its recent captures | photos: `<Pictures>/Camera`; videos: `<Videos>/Camera` (the usual camera-app layout; it keeps Pictures tidy next to `Screenshots`) |
  | Screenshot, screen recording | the capture settings | `<Pictures>/Screenshots`, `<Videos>/Screencasts`, voice-only recordings in `<Music>/Recordings` (the settings name a folder home-relatively; when the first part is a standard name it follows the resolved folder) |
  | Clipboard images | — | `<Pictures>/Clipboard` |
  | Scanner | — | `<Pictures>/Scans` |
  | Media | scans `<Music>` and `<Videos>` | — |
  | Photos | picker starts in `<Pictures>` | the open picture's folder, else `<Pictures>` |
  | Text Editor, Office, Draw | picker starts in `<Documents>` | the open file's folder, else `<Documents>` |
  | Files | sidebar places from `FileManagerRpc.getUserDirectories` | — |
  | Shared file picker | places from `FileManagerRpc.getPickerPlaces` | — |
  | Browser | — | `<Downloads>`, or the folder set in Browser settings; the shell falls back to `~/Downloads` when GLib has no Downloads folder |
  | Mail, Chat attachments | — | `<Downloads>`, through WebKit's default download folder (GLib's XDG Downloads, correct once U4 has repaired the file) |
  | Wallpapers | `<Pictures>/Wallpapers` | — |
  | Security quick scan | `<Downloads>` | — |
  | Studio | `<Videos>/Studio` | `<Videos>/Studio` (not yet through the resolver; follow-up task) |

  An app's picker starts in its folder through the app-shell `config.defaultFolder` key: `documents`, `pictures`,
  `music`, `videos` or `downloads`.
* **U7 No hand-built paths.** No app builds a standard-folder path by hand: no `"~/Pictures"`, no
  `path.join(home, "Pictures")`, no `` `${home}/Videos` ``. The static check
  `tests/no-hardcoded-user-folders.test.js` fails on a new one. Each remaining exception is in its allow-list with a
  reason. Examples and placeholders shown to people or agents are exempt.
* **U8 Rollout.** The skel change reaches new accounts only after an image rebuild. Existing accounts are repaired at
  their next session start once the session-server code is synced. Native processes already running, such as the
  shell and WebKit, read GLib's folders once at start, so they follow the repaired file after their next restart or
  login.

## 1b. Per-user app data and settings (decided 2026-12-16, 0.3 release gate)

A person's app data and settings live in their home (every location: §0). On a protected install (whole-`var` encryption, [Disk Encryption and Home Storage](../../../specs/disk-encryption-and-home-storage.md)) the homes and everything else under `/var` are encrypted together.
**One resolver** decides where each account's data lives:
`/usr/lib/appmage/appmage_user_dirs.py` (CLI `/usr/lib/appmage/appmage-user-dirs <uid>
[--json|--get KEY|--env|--env-file PATH|--migrate|--retry-migration]`). Nothing else builds these
paths: the session server reads the environment it writes (`helpers/user-data-paths.js`, exported
from `@appmage/app-sdk/server`), the gateway, Root1 and scripts ask it. The static check
`system-ui-server/tests/no-hardcoded-user-data-paths.test.js` fails on a new
`/var/lib|cache/appmage/users/...` path outside the resolver and on a literal `/home/<name>/` in
shipped code.

| Class | Who | Config / data / state | Cache |
|---|---|---|---|
| human | homed account (`/home/<name>.homedir`, subvolume or directory) on a persistent `/var` | `~/.config`, `~/.local/share`, `~/.local/state` (loose state: `~/.local/state/appmage`) | `/var/cache/appmage/users/<uid>` (the resolver decides; on a protected install `/var` is encrypted as a whole) |
| live | the same on the live medium (`/run/appmage/live-var-size`) | `/var/lib/appmage/users/<uid>/{config,data,state}`, never moved (no copy doubling RAM during an install) | `/var/cache/appmage/users/<uid>` |
| system | greeter, root, non-homed accounts | `/var/lib/appmage/users/<uid>/{config,data,state}` | `/var/cache/appmage/users/<uid>` |

A person whose 0.2 data has not moved yet keeps the `var` layout. A home that is not active
(signed out) never gets home paths: the resolver refuses (`HomeInactive`), its session
server does not run, and nothing is served from it.

The gateway runs as its own account and can open no person's files. It asks the account's session server
for the ones a page shows (`session/OwnFiles.js`); a new kind of file is added there.

A store that all accounts share (downloaded models, content-addressed assets) is one folder where each
account may add entries and nobody can change, replace or remove another account's. Settings that act on
everyone are changed through Root1.

**A name in a shared place belongs to its account before the session starts.** Three places hold one entry per
account beside the others: `lib/appmage/machines/users/<uid>`, `lib/appmage/cache/mesa/<uid>` (the graphics
driver's cache) and `lib/appmage/linked-logins/<uid>.json`. At every login, root makes the entry, empty, when it is
missing, and moves one that isn't the account's own aside into the root-only `.foreign` beside it
(`appmage_machines_owner.py`, run by `appmage-home-data@<uid>`). The session uses a graphics cache only when it is a
real folder of its account, and otherwise goes without. A new place of this kind needs an entry there and in
`SHARED_FOLDERS` of `scripts/check-security-denylist.mjs`, with its reason.

**Stays in `/var` for every class (scope A for 0.3):** the Flatpak user installation
(`<store>/data/flatpak`), Waydroid's data and launchers (`<store>/data/waydroid`,
`<store>/data/applications/waydroid.*`: Android UIDs cannot be chowned inside an idmapped home),
Podman layers (`/var/lib/appmage/containers/<user>`, containers.md) and Machines VM definitions
(`/var/lib/appmage/machines/users/<uid>`). On a protected install they are inside the encrypted `var` like the homes; on an unprotected one nothing is encrypted.

**Session environment.** `appmage-home-data@<uid>.service` (root, before `user@<uid>`, once per
login: `PartOf=`/`StopWhenUnneeded=`) runs the move, then writes `/run/appmage/user-dirs/<uid>.env`
(XDG_*, `FLATPAK_USER_DIR`, `APPMAGE_USER_STORE`, `APPMAGE_STATE_DIR`, `APPMAGE_HOME_DATA`,
`APPMAGE_HOME_DATA_WARNING`) and `<uid>.shell.env` (only `XDG_CACHE_HOME`/`XDG_DATA_HOME`, as before
0.3, so GTK keeps `~/.config`). `user-session-server@` reads the first, the shell units the second
(optional), and the user-environment generator `60-appmage-user-dirs` gives the user manager the
home XDG values for the home layout only. The cache tier folder is created by the resolver for the
accounts that use it (no `CacheDirectory=`). `61-appmage-flatpak-exports` (after Flatpak's own
`60-flatpak`, which ignores `FLATPAK_USER_DIR` there) puts the account's real Flatpak exports
(`<FLATPAK_USER_DIR>/exports/share`) in the user manager's `XDG_DATA_DIRS`, so user-installed
Flatpaks get launcher entries and icons (2026-12-17).

**The one-time move (0.2 and 0.3-dev layouts).** Per account, at the first login with the home
active, idempotent:

1. Refused when the store is not a directory the account owns, or its `.owner-uuid` stamp (written
   by root on first sight) names another homed account (a reused uid). An account with no
   uuid proceeds keyed by uid and name.
2. The keyring's plaintext `default.key` is never copied while a sealed `default.key.cred` can
   replace it: one session is given to seal it; a machine that cannot seal moves it with the
   keyring at the next login. The deferral is remembered across other failures.
3. Preflight: size plus headroom (max 64 MiB, 5 %) against the home's free space (`low-space`),
   and a duration estimate at a slow USB home's rate: over 20 minutes the move is not started at
   login (`too-large`). The Assistant's rotated turn trace is trimmed, not copied.
4. Status `in-progress` (with an attempt count) is recorded first. A move that never finished
   (SIGKILL at the unit's 30 min timeout, a power cut) is **not retried at login** (`interrupted`);
   `appmage-user-dirs <uid> --retry-migration` asks for one more try.
5. The copy runs as the account (`setpriv`), into a staging folder in the home: directories,
   regular files (reflinked when possible) and links only, never FIFOs or devices. Absolute old
   paths in JSON settings and in the Assistant's thread summaries and memories are rewritten (whole
   path parts only); chat and Assistant transcripts keep what was said. Then a journaled merge: an
   existing home file is kept beside the moved one as `<name>.pre-0.3`. `syncfs` on the home, then
   the marker `~/.local/state/appmage/home-data.json` (uid, name, uuid, the moved destinations),
   then `syncfs` again.
6. Root checks the marker and every destination, then moves the old copy aside by renaming the
   whole `/var/lib/appmage/users/<uid>` entry (its parent is root-owned) into the root-only
   `/var/lib/appmage/home-data-migrated/`, and moves the stores that stay back with directory fds
   opened `O_NOFOLLOW`. Root never acts by path inside the account's tree, never follows a link
   there and reads only regular files opened `O_NOFOLLOW|O_NONBLOCK`. A crash in this step leaves a
   `.pending` entry the next run finishes.
7. At the next login, with the marker and its destinations confirmed, the held copy is deleted
   (fd-based, never following a link).

Any failure keeps the old copy in use; `APPMAGE_HOME_DATA_WARNING` carries the code to the session.
The status is in `/var/lib/appmage/home-data/<uid>.json`.

**After the marker the home always wins.** Data found in `/var` later (a rollback to 0.2 that wrote
there, a store recreating a file) is copied into `~/.local/state/appmage/from-var-<ms>/`, never over
the home's data, then held and deleted like the first copy.

**Rolling back to 0.2.** 0.2 reads only `/var/lib/appmage/users/<uid>`, which after the move holds
the stores that stay. A rolled-back 0.2 session starts its apps empty; the moved data is untouched
in the home. On returning to 0.3, whatever 0.2 wrote is recovered into the `from-var` folder. To
use the data on 0.2, copy it back by hand before the held copy is deleted (one login).

**Known limits for 0.3.** First-boot
provisioning writes the enrollment and sign-in hand-off into the account's `/var` store before any
login (root, home not active); they move in at the first login.

**AI folder split.** `/var/lib/appmage/ai-agent` holds only device policy (`settings.json`,
`permission-policy.json`, `skills/`), root-owned, written through Root1 `SetAiDevicePolicy`.
Per-user approvals are in `$XDG_STATE_HOME/appmage/ai-agent/`, the TTS cache in
`$XDG_CACHE_HOME/appmage/tts-cache`.

## 1c. Account groups

A person's account belongs to `users`, and to `wheel` when it is an administrator. Device access
comes from the active session (logind and `uaccess`), not from a static group. A new default group
needs a written reason in `appmage_dbus_server/account_groups.py`, the one list, and passes
`scripts/check-account-groups.py` (build, `just sync`, `scripts/test-all.sh`). The check reads our own source only: it
leaves out the folders mkosi makes in the checkout (`mkosi.tools`, `mkosi.cache` and the like), which hold the build
tools' own system and are not in the image.

- **Not in `input`.** Its members can read every key typed on the computer. The compositor gets
  keyboards, pointers and touch devices from logind; remote input goes through the compositor's own
  protocols; gamepads reach the active session, and the Boxes and games in it, through `uaccess`.
- **Not in `audio` or `video`.** Who may open a sound device or a camera is decided by `uaccess`: the
  session at the screen. The brightness of the screen is set through logind, which takes it from that
  session only; the session server runs outside every login session, so it names the account's session
  by its path (`desktop/ScreenBrightness.js`), also for the brightness keys. Dimming when idle runs in the user manager. A session
  without a seat (a remote desktop of its own) uses the sound, microphone and camera of the device it
  is shown on, through PipeWire.
- **Still given, each with its reason in the list:** `render` and `kvm`, because a remote desktop
  session has no seat and so gets no `uaccess` permission.
- **Never given** (`REFUSED_GROUPS`): groups whose membership equals root. Settings and `os-cfg`
  refuse them too.
- **Accounts of an earlier release** leave a retired group (`RETIRED_GROUPS`) at the first start after
  the update, before `systemd-homed` loads them (`appmage-account-identity-upgrade`), with a line in
  the journal. Nothing else in the account changes.

### Signed account records

`systemd-homed` signs each record in `/var/lib/systemd/home/<name>.identity` and ignores one whose signature
it can't confirm. The home folder then looks like one without a record, and the account gets a **new UID** at
the next sign-in: files stay, but everything stored per UID is lost to it. So code of ours that changes a
record signs exactly the text homed signs.

- **One signer:** `appmage_dbus_server/homed_record.py`. The step after an update, Settings (name, shell,
  groups, password) and the installer's check use it. `scripts/check-account-groups.py` (build, `just sync`,
  `scripts/test-all.sh`) fails when other code signs a record.
- **The text:** without `signature`, `binding`, `status` and `secret`; keys sorted; compact; UTF-8 as it is.
  Lists of strings are sorted **in pairs**, because systemd sorts a list with the code for objects:
  `["render", "users", "audio", "video"]` is signed as `["audio", "video", "render", "users"]`.
- `tests/root1/test_homed_record.py` compares this text with the one the image's own `libsystemd` makes.

## 2. Persistent `/var` layout

The installer's `ensure_var_subvolumes()` (`appmage-installerd.py`, `VAR_SUBVOLUME_PATHS`) creates or promotes the `var` subvolumes when it writes a var file system: `lib/appmage`, `home`, `log`, `cache` (No_COW), `lib/extensions`, and the storage-topology subvolumes in §0. At boot, `prepare-persistent-storage` (`appmage-persistent-storage.service`) re-creates `/var/home`, `/var/log`, `/var/cache` and `/var/lib/extensions` if they are missing. The initrd makes `/var/lib/appmage` a subvolume. On a non-Btrfs `/var` the same paths are plain directories.

The initrd mounts the GPT partition labeled `var` privately under
`/run/appmage/live-var-backing`, then selects a mode before switch-root by checking for a
provisioning marker (`installed.json`, `portable.json`, or `development.json`)
under `lib/appmage/provisioning/` on the backing partition: any marker present
bind-mounts the backing Btrfs filesystem directly onto `/var`; with no marker
present, an unconfigured Try session gets a bounded tmpfs `/var` seeded from
the backing partition instead. `appmage-dev-reset-to-live` (dev profile only,
`just dev-reset-to-live`) removes all three markers plus any non-baseline
accounts, homes, and writable `/etc` state, returning the backing partition to
a pristine baseline for repeated installer test passes.

The image reserves a sparse 8 GiB minimum for `/var` and marks the filesystem growable. `appmage-persistent-storage.service` requires `systemd-growfs@var.service`, which expands the minimized seed filesystem before subvolume or homed provisioning. A build-sized filesystem is invalid for homed and subsystem payloads: homed enforces free-space safety limits and will reject user creation when persistent storage is undersized.

Development images use a writable ext4 root and persistent Btrfs `/var`.
Production and live images use a disk-backed read-only EROFS root. The live
selector changes only `/var`; `/` remains the directly mounted EROFS image.
AppMageOS does not support a tmpfs root or a volatile whole-root overlay. The
The initrd completes both `/var` selection and the `/etc` bind before host PID
1 starts. Once `/var` is selected, `appmage-live-storage-prepare.service` runs
the common storage preparer so `/var/home`, journals, caches, and extensions exist
before installer, homed, or desktop services start.

Custom repart layouts must also define the EFI System Partition with `CopyFiles=/boot:/` and `CopyFiles=/efi:/`. Configuring only `Type=esp` creates an empty FAT filesystem because custom repart definitions replace mkosi's default partition set.

The obsolete `dev-overlay` profile has been removed. Development synchronization writes directly to the ext4 root, while source trees, application state, logs, user data, and device identity continue to belong under `/home` or `/var`.

### Development synchronization

`just sync` deploys AppMage-owned files directly into the writable development root and restarts only affected services. These changes survive reboot. Once validated, the corresponding source and image-build configuration on the host remains the source of truth.

Optional host extensions use systemd-sysext for immutable `/usr`
and `/opt` capabilities. Development synchronization automatically handles an
active subsystem extension while updating the writable base. Secrets and
device identity that must survive reboot, such as the session capability key,
are stored under `/var/lib/appmage`.

The journal uses persistent storage under `/var/log/journal`. AppMage audit logs use `/var/log/appmage`; subsystem payloads, catalogs, and orchestration state use `/var/lib/appmage`; disposable downloads use `/var/cache/appmage`.

---

## 3. Configuration persistence (`/etc`)

`/etc` is an ordinary writable directory backed by
`/var/lib/appmage/etc`. The initrd bind-mounts it before switch-root in every
boot mode. On an unconfigured live boot both `/var` and therefore `/etc` are
ephemeral; installed, portable, and development modes use persistent state.

The immutable image stores its pristine configuration in
`/usr/share/factory/etc` with a generated ownership manifest. On first boot the
tree seeds missing configuration and account databases. On every boot,
`appmage-etc-sync` replaces only AppMage-owned objects, removes paths retired
from the new manifest, and leaves machine-owned state such as hostname,
locale, timezone, machine identity, SSH host keys, and account databases
untouched. See [Writable Etc Ownership and Materialization](../../../specs/writable-etc-ownership-and-materialization.md).

---

## 4. Sandboxing Integration (`ProtectSystem`)

To ensure that the user-session server cannot modify the read-only core system:
* The user session daemon `user-session-server@.service` is restricted using `ProtectSystem=yes`.
* This configuration prevents modifications to `/usr` and `/boot` inside the service namespace.
* Privileged configuration changes go through the root boundary; the user session service does not write `/etc`, mount filesystems, or manipulate system users directly.
