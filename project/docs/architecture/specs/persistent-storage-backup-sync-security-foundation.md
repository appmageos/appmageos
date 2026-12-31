---
title: Persistent Storage, Backup, Sync & Endpoint Security Foundation
description: Why filesystem topology is fixed at build/install time and how storage accounts, Cloud Drives, General Sync, User Home Sync, backup and security build on it.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# Persistent Storage, Backup, Sync & Endpoint Security Foundation

## Why this exists

Found directly, real hardware, 2026-08-21: a persistent USB install on an
gaming laptop (AMD Ryzen) went into a sustained I/O spur within minutes of login;
a separate install on an iBall Aer3 hung at the greeter and timed out. Root
cause on the gaming laptop, confirmed by scanning `/var` for files modified during the
stall window: ~2,400 small WebKit-cache files (91MB) and ~1,150 Mesa
shader-cache files landed directly on the persistent Btrfs device because
`appmage-desktop-shell.service` never set `XDG_CACHE_HOME`/`XDG_DATA_HOME`
(since fixed — see the unit file). An earlier fix had already found
the same *class* of problem (WebKit/Firefox/coredump writes leaking onto slow
USB) and fixed the system-level `/var/cache` case; this was the same leak in
a path that fix didn't cover.

Chasing that led to a broader question: is Btrfs the right filesystem for
`/var` at all, given it also has to hold VM images, container storage, and
database-style write-heavy workloads that Btrfs's copy-on-write default
handles badly? Conclusion, established across this discussion: **yes, keep
Btrfs** — the growable-at-install-time partition and free subvolume
boundaries are load-bearing parts of the architecture already — but the
COW default needs to be deliberately opted out of (NOCOW) for the specific
paths that do sustained small-write/random-write I/O, and disposable data
needs to never reach persistent storage at all (tmpfs).

## The hard invariant

**AppMageOS must never discover or "fix" its persistent filesystem topology
during normal boot.**

Subvolumes, NOCOW attributes, compression policy, mount topology, and
initial SELinux labels are established only while building the image or
while the installer is operating on the target filesystem before first
boot. Normal boot only mounts what already exists and starts services.

After installation, none of the following may happen as part of a normal
boot or a normal OS update:

- `btrfs subvolume create`
- `chattr +C` / NOCOW property changes
- compression-property changes
- filesystem migration
- recursive SELinux relabel
- dynamically discovering that a directory "should have been" a subvolume
- any service silently restructuring `/var`

Runtime applications may of course create ordinary files/directories inside
the topology that's already there. Firewall rules, AppMage policies, sync
state, backups, and application data are runtime *state*; filesystem
*structure* is not, and the two must not be conflated.

If a future release needs a fundamentally different topology, that's an
explicit installer/recovery migration problem, not something normal boot
repairs.

**Named upgrade migrations.** An installed system has no installer run on
an OS update, so a topology change between releases is a named, one-time
migration with its own state check, documented here, never a general
repair. There is one:

- **0.2 → 0.3 cache tier**: `appmage-portable-write-policy.sh`
  recreates `/var/cache` empty as a No_COW subvolume when it is not No_COW
  (a 0.2 install: copy-on-write, its content hidden under a tmpfs since 0.2,
  so stale). The `+C` flag is the migration's own state: once set, the step
  never runs again, and a 0.3 install (created `+C` by the installer) never
  runs it. See "Cache tier" below.

## Storage layout — as implemented

**The real subvolume-creation mechanism, confirmed 2026-08-22: `ensure_var_subvolumes()` in `appmage-installerd.py`,
called at install time (both `apply_portable_profile()` and the disk
erase/coexist-install path), is the *only* thing that ever creates real
Btrfs subvolumes anywhere in this OS — including the baseline five
(`lib/appmage`, `home`, `log`, `cache`, `lib/extensions`). A repo-wide
grep for `btrfs subvolume create` finds only this function. `tmpfiles.d`'s
`v` line type does **not** reliably create real subvolumes on this
systemd/kernel combination — confirmed directly via an isolated test (a
brand-new `v` line, zero nesting, still produced a plain directory) — so
every `v` line below is really just setting mode/ownership; the actual
subvolume-ness comes entirely from `ensure_var_subvolumes()` running
before that. `tmpfiles.d`'s `h ... +C` lines are the real, working NOCOW
mechanism and do work reliably. This has been verified completely, twice:
once with the function invoked in isolation against a pristine mounted
device, and once through the real `InstallerRpc.createErasePlan`/
`executePlan` path end to end, followed by a real first boot of the
resulting disk — all 15 subvolumes present, NOCOW correctly applied,
original content intact.**

The `mkosi.extra/usr/lib/tmpfiles.d/appmage-storage-subvolumes.conf`
declarations below (added 2026-08-21) still matter — they're what sets
mode/ownership/NOCOW on each path — but do not, by themselves, make
anything a real subvolume. (Small edits also went into
`appmage-subsystems.conf`/`appmage-containers.conf` to remove
now-superseded plain-`d` declarations for the same paths — a path may
only be declared once, by exactly one tmpfiles.d file, or systemd-tmpfiles
errors at boot.)

| Path | Btrfs treatment | Why |
|---|---|---|
| `/var/cache` (all of it) | own subvolume, **NOCOW**, persistent on every persistent install; capped tmpfs only in the live session | caches must survive a reboot: see "Cache tier" below. It was a tmpfs on every install mode in 0.2 |
| `/var/tmp` | internal disk: own subvolume, new and empty at every start; USB, SD card and live session: 256 MB tmpfs | see "Temporary files" below |
| `/var/lib/appmage/app-content` | own subvolume, mode `0700`, root-owned, CoW | [Device content](shared-application-storage.md) has an independent backup boundary. Verified public payloads may be fetched again. Preserve durable retention pins or reconcile them before cleanup. Exclude this directory from personal sync. |
| `/var/lib/appmage/cache/mesa/$UID` | own subvolume, mode `1777`, NOCOW | shader cache: persistent (avoid recompiling every boot) but high-frequency small writes; `1777` because Mesa itself creates the `$UID` subdirectory as an unprivileged user |
| `/var/lib/appmage/containers/volumes-nocow` | own subvolume, NOCOW | explicit opt-in pool for database-style container volumes; nothing routes here automatically |
| `/var/lib/appmage/containers/volumes` | plain directory, COW | the COW counterpart/default — no independent NOCOW/backup boundary needed |
| `/var/lib/appmage/containers/<user>` (Podman graphroot) | unchanged, COW | **left alone deliberately** — see the open question below |
| `/var/lib/appmage/users/<uid>/` | per-account store, mode 0700, COW | For a person since 0.3: only the Flatpak user installation, Waydroid data and a 0.2-era Box graph; their config, data and state are in the home. For the greeter, system and live accounts and a person not yet moved: config, data and state too. Encrypted with `var` on a protected install, plaintext otherwise. Full layout: [where things live](../design/subsystems/storage/user-home-persistence.md#0-where-things-live-the-one-table). |
| `/var/lib/appmage/users/<uid>/data/containers/storage` | rootless session storage, COW | Box graph of var-layout accounts only (and Boxes made under 0.2); a person since 0.3 uses `/var/lib/appmage/containers/<user>`. Linux and Wine Box homes are named volumes. Use a stopped workload export for recovery. |
| `/var/lib/waydroid/images` | own subvolume, COW | Reconstructable Android images shared by users. Only private Android data belongs in per-user backups. |
| `/var/lib/appmage/policy` | own subvolume, mode `0700`, COW | AppMage policy authority — checksums matter here, not a write-heavy path |
| `/var/lib/appmage/security` / `.../security/quarantine` | own subvolume / plain dir, mode `0700`, COW | malware-quarantine target, root-only |
| `/var/lib/appmage/storage` | own subvolume, COW | Cloud Drives pending-write VFS state — real user data, not cache |
| `/var/lib/flatpak` | own subvolume, COW + compression | promoted from a plain directory for an independent backup/compression boundary |
| `/var/log/journal` | NOCOW, set by systemd's own `/usr/lib/tmpfiles.d/journal-nocow.conf` | verified on `manual` 2026-12-17 (`lsattr`: `C` on the directory and machine folder) |
| `/home`, `/var/lib/appmage` (root), `/log`, `/cache` (top-level), `/lib/extensions` | own subvolume, COW | the baseline five — created by `ensure_var_subvolumes()` same as everything else, see above |
| `/var/lib/pacman`, `/var/lib/incus` | unchanged, COW | see gaps below — not touched by this pass |
| `/var/lib/incus` itself | mode `0711`, as Incus sets it | The first connection to `unix.socket` in it starts Incus, so everybody must be able to pass through before Incus ever ran. `tmpfiles.d/appmage-incus.conf` sets it at every boot. |
| `/var/lib/appmage/provisioning` | mode `0755`; private files in it are `0600` | Sessions and the login screen read `installed.json`, `firstboot-status.json` and `plan-failed.json`. |

The installer runs with `UMask=0077`, so it sets the mode of every folder it makes here itself (`VAR_FOLDER_MODES`), and
a folder that becomes a subvolume keeps its owner and mode. `tests/test_installer_storage_layout.py` compares the modes
with `tmpfiles.d`; `scripts/check-shared-modes.py` refuses a folder without a stated mode in the installer.

**Deliberately not touched by this pass** (a follow-up is planned): `/var/lib/pacman` and `/var/lib/incus` are created by their
owning packages, not this repo's tmpfiles.d — promoting them to dedicated
subvolumes needs a different mechanism and wasn't done here. (`/var/log/
journal`'s NOCOW comes from systemd's `journal-nocow.conf`; see the table.)

**Open question, not yet resolved:** Podman on this OS is currently
configured with `driver = "overlay"` (confirmed: `~/.config/containers/
storage.conf`), not the `btrfs` graph driver. The "container layers benefit
from COW/reflinks" reasoning only holds under the `btrfs` driver — under
`overlay`, layers are ordinary files subject to the same small-write
patterns as everything else, regardless of the backing subvolume's COW
policy. **Deliberately left untouched in this pass** — `containers/<user>`
graphroots already hold real, working state, and changing storage driver or
reclassifying that path is a behavioral change, not a topology addition.
This still needs an explicit resolution before it's touched.

## Cache tier (0.3)

Decided 2026-12-16: caches are kept across reboots on every install
type, and an installation on a USB flash drive must never stall the desktop.
0.2 met the second goal by mounting a 1.5 GB tmpfs over `/var/cache` on
every install mode. That broke the first: the shell's WebKit cache, the
external-app pools, fontconfig, thumbnails and icons were rebuilt on every boot.

**Where an account's cache lives.** The resolver (`appmage_user_dirs.py`,
[user home persistence](../design/subsystems/storage/user-home-persistence.md))
decides:

| Account | `XDG_CACHE_HOME` | At rest |
|---|---|---|
| Homed account (subvolume or directory home), greeter, system | `/var/cache/appmage/users/<uid>` (0700) | Encrypted with the whole `var` on a protected install ([disk encryption](disk-encryption-and-home-storage.md)); plaintext otherwise, the same exposure as `/var/lib/appmage/users/<uid>` |
| Live session | `/var/cache/appmage/users/<uid>` on the live tmpfs | RAM only |
| Remote/streamd session | `/run/user/<uid>/cache` | RAM only |

The Browser's WebKit HTTP cache, HSTS and Cache Storage live in
`$XDG_CACHE_HOME/appmage/browser[/profiles/<id>]`. Until 0.3 they shared the
profile's data directory (`$XDG_DATA_HOME/appmage/browser`). The old copy
there is removed once, off the UI thread (`browser.rs`).

**Storage.** `/var/cache` is a Btrfs subvolume with No_COW, so cache files
are neither checksummed nor compressed and are rewritten in place. That
removes CoW fragmentation and the metadata writes that come with each small
rewrite, which matters most on a slow stick. +C applies only to files created
after it is set, so it is set on the empty subvolume on every path:

| Path | What happens to `/var/cache` |
|---|---|
| Image build | `repart` copies `/var` into the var partition; `/var/cache` is a plain directory (pacman, fontconfig, ldconfig, cups, `private`) |
| Live boot | initrd copies the var partition into a RAM tmpfs `/var`. The policy mounts a capped 1.5 GB tmpfs over `/var/cache`, which keeps it out of the portable-persist rsync (`--one-file-system`) |
| Portable USB persist | `commit_var_to_disk(prepare=ensure_var_subvolumes)` creates or promotes the subvolumes before the rsync; `cache` gets +C there (after promotion, because Btrfs refuses a reflink into a No_COW file) |
| Erase / coexist / reinstall install | fresh `mkfs.btrfs`, then `ensure_var_subvolumes`: `cache` is created +C |
| Every persistent boot | `prepare-persistent-storage` sets +C on a cache subvolume it has to create; the policy keeps `/var/cache` on disk |
| 0.2 → 0.3 update | the named migration above: a CoW `/var/cache` is recreated empty, +C, once |

**Known gap (verified on the portable install `manual`, 2026-12-17).** On the
promotion path (portable USB persist, and `prepare-persistent-storage` when
`/var/cache` already has content) the seed's subdirectories (`appmage/`,
`fontconfig/`, `pacman/`, ...) are copied in *before* +C is set on the top.
They stay CoW, and Btrfs gives each new file or directory the flag of its own
parent, so every account's `/var/cache/appmage/users/<uid>` tree is CoW: 0 of
400 sampled cache files had `C`. The policy's migration only checks
`lsattr -d /var/cache`, which shows `C`, so it never repairs this. Until the
code sets +C on `/var/cache/appmage` (and its `users/` children) before they
receive files, the No_COW promise above can only hold for erase, coexist and
reinstall installs, which create `cache` empty (not yet checked live).

**No OS cache trim (decided 2026-12-17).** The OS does not cap or trim
caches. Sizing a cache is its app's job, and an OS trim under a running app
can break it (WebKit's disk-cache `salt`). On a desktop a cache of
tens of GB is normal. Clearing a cache is the person's choice, from Settings
storage. Our own apps bound their own caches. The only OS action is a
safety valve for a nearly full disk (`appmage_cache_policy.py low_space`):

- **When:** the var file system has less than min(2 GiB, 5% of its size)
  free. 2 GiB is the free-space floor the installer keeps on a target var
  ([disk encryption](disk-encryption-and-home-storage.md) §5.5).
- **What:** the caches of accounts with no running user manager (no
  `/run/user/<uid>/systemd/private`) are emptied, largest first, until the
  floor is met. A running account is never touched. At its own login
  (`appmage-cache-policy@<uid>`, before `user@<uid>`) the account has no
  manager yet, so its own cache can be emptied there.
- **Runs:** `appmage-cache-trim.timer` (2 min after boot, then hourly) and
  beside every login. With room on the disk it does one `statvfs` and
  nothing else.
- **Telling the person:** each clear is appended to
  `/run/appmage/cache-cleared.json` (uid, account name, bytes freed, time;
  mode 0644, last 50 entries). At the next sign-in of every account,
  `CacheClearedNotice.js` (from `OSNotificationService`, beside the home-data
  notice) shows one translated notification: how much was freed and for whom
  ("you" for the reader). It remembers the newest entry it showed in the
  account's state dir, so it is shown once. A click opens Settings storage.

**Clearing a cache in Settings.** Settings > Storage lists the signed-in
account's caches per app and every other account's total, largest first.

- **Own caches** (`CacheTier.js`, `DiskRpc.getCaches` / `clearCache`): the
  top-level entries of the account's cache tier (`XDG_CACHE_HOME`, only
  `/var/cache/appmage/users/<uid>` or `/run/user/<uid>/cache`), with
  `appmage/<child>` listed per app. No administrator is needed. An app with
  an open window is never cleared (`APP_RUNNING`: "Close the app to clear
  it"). The desktop's own cache (`shell`) is never cleared while signed in.
  A resident service of a closed app (the Browser's `appmage-browser.service`)
  is stopped before its cache is removed. The deletion never follows a
  symlink.
- **Other accounts** (`DiskRpc.clearAccountCache`, administrator,
  `disk.manage`): session agent `cache-accounts` (read, no window) and
  `cache-clear <uid>` (administrator window) call Root1 `CacheAccounts` and
  `CacheClear`. `CacheClear` checks `org.appmage.disk.manage` with
  Root1's authorization table and refuses an account whose user manager runs: that
  person clears their own caches.
- **Clean Storage Now** clears the cache tier the same way, skipping running
  apps, and reports the bytes really freed. Until 2026-12-17 it removed
  `~/.cache/appmage` (no longer the cache tier) and every file in the shared
  `/var/tmp`, and reported at least 240 MB whatever happened.

**Temporary files.** Nothing in `/var/tmp` survives a restart, on any mode. It was made a 256 MB tmpfs for sticks, where
one long write holds up every other program, and later for every mode, because nothing of ours used it. Programs do:
Podman unpacks each image layer there, so a pull, build or commit with a larger layer failed with hundreds of GB free.
`appmage-portable-write-policy.sh` decides at every start:

- **Internal disk (also a hard disk):** a folder on the disk with `nosuid,nodev`. It is removed and made again before
  anything uses it, so what a program left behind is gone, as it was with memory, subvolumes that somebody made in it too. It takes no memory.
  It is outside a person's home: its files don't count toward the home's limit, and they are encrypted only when the
  disk is.
- **USB, SD card, portable drive, live session:** the 256 MB of memory stay, to spare the drive. For one large image set
  `TMPDIR` to a folder on the drive; Boxes do that themselves.
- `image_copy_tmp_dir = "storage"` in `containers.conf` is not used: Podman doesn't make that folder, and every pull into
  a new container store fails until somebody does.

**No_COW repair.** +C applies to files created after it is set, and a file
inherits the flag of the directory it is created in. On the promotion paths
(portable persist, and `prepare-persistent-storage` with existing content),
the seed directories were copied in before the cache got +C. So on the
2026-12-17 portable install, every account's cache under the +C `/var/cache`
was CoW: `cache/appmage` and everything below it, WebKit's HTTP cache
included. Now:

- The installer sets +C on every directory of a promoted cache.
- The boot policy (`heal_cache_nocow`) sets +C on every directory below
  `/var/cache` once, whenever `/var/cache/appmage` lacks it.
- Files that already hold data stay CoW. New files are No_COW from their
  first write.

Caches that apps wrote inside the home now go to the cache tier
(`XDG_CACHE_HOME`): wallpaper traits, Media's video thumbnails, and Studio's
shared scenes and sounds. `~/.cache/cliphist/db` is clipboard history, which
is state rather than cache, so it stays where it is.

**Journal No_COW.** systemd orders `systemd-journal-flush` before
`systemd-tmpfiles-setup`, which applies `journal-nocow.conf`. So journald
creates the first `system.journal` of an install as a CoW file. journald
reports this itself: "copy-on-write is enabled. This is likely to slow down
journal access substantially". On compress=zstd Btrfs, every journal page
rewrite rewrote a compressed extent. On the 2026-12-17 portable install,
journald dirtied 111 MB in 90 s for 145 log lines, and the stick wrote
131 MB in that window. The disk was fully stalled for 6.8 s of the 90.

Now `prepare-persistent-storage` sets +C on `/var/log/journal` when it
creates it. Before the flush, the boot policy (`heal_journal_nocow`) sets +C
on the journal directories. While journald has not yet opened `/var`, it
also moves a CoW active file aside under journald's own set-aside name.
journald then starts a No_COW file, and its vacuum removes the old one.

**SQLite in the home is No_COW since 2026-12-17** (it was CoW before). The list
and the trade are in [User Home and Storage Persistence](../design/subsystems/storage/user-home-persistence.md),
"Database folders". The stall data alone did not ask for it: 90 s of normal use
on `manual` wrote under 3 MB outside the journal.

**Slow devices.** The policy decides every boot, from sysfs only, whether the
var disk is slow: USB (Bulk-Only or UAS), MMC/SD, rotational (except virtio,
which QEMU reports as rotational whatever backs it), or the portable-USB
marker. A disk can move into a USB enclosure, so this is not decided at
install time. On a slow disk it applies three changes:

- Bounded system-wide dirty limits: `vm.dirty_bytes` = 64 MiB and
  `vm.dirty_background_bytes` = 16 MiB, instead of 20% and 10% of RAM (about
  1.5 GB on 8 GB, minutes of writeback on a stick). Override with
  `dirty_bytes=N` in `/var/lib/appmage/provisioning/storage-class`; the
  background limit is a quarter of it.
- BFQ on the disk.
- At least 64 request slots in the disk's queue (`nr_requests`). The kernel
  gives twice the driver's queue depth, and usb-storage's depth is 1, so a
  stick had 2 slots: a download filled them, and every small sync waited for a
  slot before BFQ saw it. A deeper queue (UAS, SD) is left alone. A stick
  plugged in later gets the same from `61-appmage-slow-usb-queue.rules`.

The decision is in `/run/appmage/storage-class`. Fast internal disks are left
untouched.

**Superseded: the per-device strict cap (2026-12-17).** The first 0.3 cut set
`strict_limit=1` and a 2 MiB `max_bytes` on both the `btrfs-N` bdi and the
disk bdi. The kernel rounded that to about 1.4 MB. `btrfs-N` is the whole of
`/var`: homes, every SQLite database, WebKit storage and the journal. So
every writer was throttled in `balance_dirty_pages` once about 1.4 MB was
dirty. That included the shell, the Browser's cookie and LocalStorage writes,
and journald. Hot mmap pages (the journal) were written back again and again.

Clicking links froze the desktop on a portable install used for testing. The bench
had measured only fsync latency, not the writers it throttled. The bench now
also runs an interactive writer: a 16 KiB buffered write every 100 ms, which
is what a UI process does for a cookie or history update.

**Measured** (`just bench-slow-storage --instance <test-vm>`, kernel 7.3.6). The
setup is a Btrfs with the var mount options on a `null_blk` device (memory
backed, 8 MB/s, queue depth 1: a USB 2 BOT stick). A cache writer puts
222 MB into 1,500 × 64 KiB files plus one large file, while a journald-style
4 KiB write+fsync runs every 100 ms:

| Policy | fsync p50 / p95 / p99 / max (ms) | fsyncs > 1 s | Final `sync` after the storm |
|---|---|---|---|
| off (kernel defaults) | 100 / 1200 / 2423 / 2423 | 13 / 96 | 21.9 s |
| 16 MiB, BFQ | 100–160 / 320–660 / 1180–1240 / 1200–1480 | 5–6 | 2.2 s |
| 8 MiB, BFQ | 80 / 180 / 680 / 2580 (one outlier) | 1 / 190 | 1.1 s |
| 4 MiB, BFQ | 80 / 180 / 600 / 1080 | 1 / 198 | 0.5 s |
| 16 MiB, mq-deadline / none | 100 / 220–300 / 1200 / 1240–1300 | 4–6 | 2.3 s |

A larger storm (606 MB) with 2 ms dm-delay on every write reproduces
the original post-login freeze. With kernel defaults, one journald-style fsync waited
**75.9 s**, and the final `sync` took 85 s:

| Policy | fsync p50 / p95 / max (ms) | fsyncs > 1 s | Final `sync` |
|---|---|---|---|
| off | 6 / 2460 / **75901** | 12 / 50 | 85.3 s |
| 16 MiB, BFQ | 940 / 3520 / 3620 | 38 / 78 | 1.9 s |
| 8 MiB, BFQ | 987 / 1920 / 2020 | 49 / 99 | 1.1 s |
| 4 MiB, BFQ | 920 / 920–980 / 1120–1140 | 2–4 / 150 | 0.5–0.6 s |
| 4 MiB, none | 920 / 1000 / 1080 | 7 / 149 | 0.5 s |
| **2 MiB, BFQ** | 400 / 460 / **860** | 0 / 241 | 0.4 s |

On a USB 3-class device (40 MB/s, 1 ms delay), the defaults gave one
**14.1 s** fsync and a 14.2 s final sync. 2 MiB gave a worst fsync of 100 ms
and finished the same 606 MB storm in 16.5 s, against 16.9 s with defaults,
so it costs no throughput.

Every storm takes the same time with and without the cap (about 36.5 s,
101 s and 16.5 s), which is the device's speed. The cap only moves the
waiting from journald to the writer. The default is 2 MiB. The scheduler matters
little for this write-only load; BFQ is kept for reads that compete with
writeback.

**Measured 2026-12-17** (`just bench-slow-storage --instance <test-vm> --mbps 8
--small-files 1500 --big-mb 128 --variants ...`; kernel 7.3.8; one run per
policy on a loaded KVM host, so compare the rows with each other). The storm
is 222 MB.

| Policy | Heartbeat max | UI write p95 / max | fsync p99 / max | Storm | Final `sync` |
|---|---|---|---|---|---|
| off (kernel defaults) | 130 ms | 10 ms / 1.28 s | 1.28 s / 1.35 s | 40.7 s | 24.7 s |
| **strict 2 MiB, BFQ (first 0.3 cut)** | **12.0 s** | 51 ms / **4.64 s** | 3.56 s / **24.7 s** | **84.0 s** | 0.4 s |
| 2 MiB per bdi, no strict_limit | 369 ms | 1.18 s / 24.7 s | 25.2 s / 25.2 s | 42.9 s | 2.0 s |
| strict 32 MiB, BFQ | 460 ms | 298 ms / 2.13 s | 2.35 s / 2.64 s | 42.6 s | 4.6 s |
| **global 64 / 16 MiB, BFQ (chosen)** | **69 ms** | 18 ms / 1.28 s | 1.28 s / 1.32 s | 39.3 s | 10.9 s |
| global 32 / 8 MiB, BFQ | 73 ms | 256 ms / 1.24 s | 1.66 s / 1.93 s | 38.8 s | 5.2 s |

The strict cap made everything worse that the desktop feels. Interactive
writers and the heartbeat stalled for seconds, and the storm took twice as
long. The global 64/16 MiB limits gave the best heartbeat and UI-write
latency, and an fsync tail no worse than the defaults. They also bound the
final `sync`, which is the shutdown/unplug wait, to less than half of the
defaults' figure.

**Queue slots, measured 2026-12-17** (a test VM, portable install on an 8 MB/s,
40 writes/s stick, a 400 MB download while browsing, two runs each):

| | 2 slots | 64 slots |
|---|---|---|
| Longest sync | 46.0 / 35.9 s | 7.5 / 9.9 s |
| All favicon syncs together | 90 / 98 s | 39 / 39 s |
| All LocalStorage syncs together | 49 / 43 s | 20 / 14 s |
| The download itself | 100 / 102 s | 102 / 102 s |
| Most dirty memory | not recorded / 62 MB | 63 / 63 MB |
| Average wait of a read before the stick | not recorded / 36 ms | 53 / 64 ms |

Reads wait a little longer, the price of the deeper queue. With a program that
syncs all the time, a small synced save took 8.9 s (median) with 2 slots, 4.5
and 4.9 s with 4, and 1.7 to 3.0 s with 32, 64 or 128; those three do not
differ reliably. These waits are not what stops the pointer: that is a graphics
matter and is tracked on its own.

### Storage fixes in 0.3, and what guards them

| Fix | Applies to | How it gets into an install | Guarded by |
|---|---|---|---|
| Persistent No_COW `/var/cache`, older folders repaired | every persistent install | installer and `prepare-persistent-storage` make it; `appmage-portable-write-policy.service` repairs it at boot | `tests/test_storage_write_policy.py`, `scripts/check-portable-write-policy.sh` (in the image build) |
| Journal No_COW from its first file | every persistent install | the same service, before the journal flush | `tests/test_storage_write_policy.py` |
| Dirty memory limited to 64 / 16 MiB | `/var` on USB, SD or rotational disks | the same service, decided at each boot | `tests/test_storage_write_policy.py`, `scripts/check-portable-write-policy.sh` |
| BFQ and at least 64 queue slots | `/var` on USB, SD or rotational disks | the same service | `tests/test_storage_write_policy.py` |
| The same queue for a stick plugged in later | usb-storage disks whose queue has 2 slots | `61-appmage-slow-usb-queue.rules` in the image and in a full `just sync` | `tests/test_storage_write_policy.py` (rule, number and sync list agree) |
| Database folders No_COW, old databases rewritten once | a person's home | `appmage-home-layout`, at every login before the session starts | `tests/root1/test_nocow_stores.py` |
| Session logs go to memory, a separate program copies them | every session and the login screen | `appmage-log-keeper`, `appmage-log-memory` and the units that use them ([Structured Logging Standard](structured-logging-standard.md), "Session logs: memory first") | `tests/test_log_keeper.py` |
| Menu messages are not stored; page copies of settings are saved only when changed | desktop, panel, overlay, Assistant pill, Files | `overlayBus()` and `savePageCopy()` ([Desktop Shell Integration](../design/ui/desktop-shell-integration-architecture.md), §3.A) | `desktop-shell/tests/overlay-bus.test.js` |
| State that can be rebuilt is saved without a sync | window memory and model-account marks only | `writeJsonAtomic(file, value, { rebuildable: true })` | `system-ui-server/tests/atomic-persistence.test.js` (also fails when another caller uses it) |

Left copy-on-write on purpose, because they are small and hardly written: the
databases of system accounts under `/var/lib/appmage/users`, `lastlog2.db`, and
Podman's `db.sql` (its folder also holds every image layer, which should keep
checksums). `just db-scan --instance <name>` lists every database and its flag.

`rebuildable` is only for state the system makes again by itself. A power cut can
lose the last save or leave an empty file, which `readJsonSafe` treats as missing.
Anything a person chose, or that counts usage, keeps the full sync.

### To check on the next rebuilt image

These parts of the storage fixes are not proven yet (2026-12-17). Run them on a
slow USB stick, and write the result and date here before 0.3 ships.

- [ ] **A session that fails to start:** its last log lines still reach the disk
      (`appmage-log-keeper`).
- [ ] **Browser and live session with the new log path:** both log to memory, and
      the copies appear in the files listed in the Logging Policy.
- [ ] **Live log files have mode 0600:** nobody but the owner can read
      `$XDG_RUNTIME_DIR/appmage-log/*.log`.
- [ ] **Lock screen:** it still sends its output to the journal. Find out whether
      that can block it while the stick is busy.
- [ ] **First LocalStorage access of a page:** measure how long it really waits
      while another app writes to the stick. The result decides whether WebKit's
      LocalStorage needs a patch of its own.

## Adding a new `/var` path

Before adding any new directory under `/var/lib/appmage` (a new subsystem,
a new cache, a new piece of app state), decide and document three things,
in `appmage-storage-subvolumes.conf` if the answer to the first question
is yes, otherwise in whichever existing tmpfiles.d file already owns its
parent:

1. **Does this need its own subvolume?** Yes if it needs an independent
   backup/sync/reconstructable classification from its siblings, or needs
   NOCOW. No if it's just more state living inside an already-classified
   parent (e.g. another file under `/var/lib/appmage/keys`) — a plain `d`
   line there is fine and cheaper.
2. **COW or NOCOW?** NOCOW only for sustained small-random-write workloads
   (VM images, database-style files) — see "What NOCOW does" earlier in
   this document. Default to COW; it's the safer, more capable choice, and
   NOCOW is a deliberate, documented opt-out, not a default.
3. **A path can only be declared once, by exactly one tmpfiles.d line, in
   exactly one file.** Declaring the same path as both `d` (plain
   directory) in one file and `v` (subvolume) in another is a hard
   systemd-tmpfiles error at boot, not a warning — if you're promoting an
   existing plain directory to a subvolume, remove its old `d` line first
   (see this repo's own `appmage-subsystems.conf`/`appmage-containers.conf`
   for the pattern: a comment left in place pointing at wherever the `v`
   line now lives, so the removal doesn't read as accidental).

If NOCOW, set it via an `h ... +C` line in the same file, on the same
subvolume, and verify with a real `systemd-tmpfiles --create --root=<scratch
dir>` dry run before landing — that catches duplicate-path conflicts and
line-syntax mistakes without needing a full image rebuild.

## Build-time vs. install-time

One canonical layout definition, consumed by both build and
installer tooling, never by a boot-time service. Each path declares:
subvolume, cow/nocow, persistent/tmpfs, compression, backup classification,
sync classification, reconstructable.

- **Image build** creates everything knowable independent of the destination
  hardware: the baked `/var` subvolume set, NOCOW/`+C` on the relevant ones,
  tmpfs mount units, SELinux base labels, and every package any later layer
  needs (deliberately over-provisioned now, since the image is immutable and
  rebuilds are expensive).
- **Installer** applies the identical definition to the actual destination
  filesystem, offline, before first boot, when it necessarily depends on the
  target device (this is also where install-time device-specific decisions
  like the destination partition's real size live — Btrfs already handles
  SSD-vs-rotational mount tuning automatically, so no bespoke detection
  logic is being added for that).
- **Nothing else** touches topology, ever again, except an explicit,
  human-triggered installer/recovery migration.

## Diagnostics without repair

`os-cfg storage verify-layout` may report drift (e.g. "Incus disk path is unexpectedly COW") but must never silently fix it during boot or
otherwise.

## Security and networking foundation (parallel track)

Riding on the same "decide once, seal it" principle:

- **AppMage policy store** (`/var/lib/appmage/policy`) gets its own SELinux
  domain (`appmage_policy_t`/`appmage_authzd_t`) — the *only* SELinux scope
  for this release. Enforcement policy is static, built into the image,
  never regenerated at boot. `appmage-authzd` is the sole reader/writer;
  everything else (UI, os-cfg, OSPortal connector) talks to it over
  D-Bus, never touches the store directly.
- **Firewall**: nftables only, a dedicated `inet appmage` table, atomic
  chain/set replacement, never `nft flush ruleset` (Podman/Incus/Waydroid
  own their own Netfilter state). `iptables` (nft-backend) and
  `ipset` ship for compatibility only — no new policy built on them.
- **Malware**: ClamAV, on demand and for a backup's restored files — not
  continuous/on-access scanning of the immutable OS or the whole home
  directory.
  Every scan answers through `system-ui-server/src/server/helpers/scan-result.js`:
  what was checked, what was not (reason and count) and the sentences for it.
  "No threats detected!" stands only when files were checked and none was left
  out. Settings, the task's notice, the Assistant and os-cfg show those
  sentences; any further scanner uses them too and writes none
  of its own.

## Backup and sync (runtime state, not topology)

All storage-provider accounts, Cloud Drives, backup, General Sync and User Home Sync are owned
by one dedicated service, [[appmage-storage-server]]. Account authorization and
validation are the first runtime layer; only a usable account can become a
Cloud Drive, backup transport or Sync target.

- **General Sync**: administrator-enrolled, brokered local paths replicate to
  account-relative remote roots. It is not limited to homes. Local events are
  coalesced and remote changes use provider feeds/delta cursors or adaptive
  bounded listings. See [[general-path-sync]].
- **User Home Sync**: a separate opt-in feature layered on General Sync. The
  local homed volume is authoritative, never remotely mounted, and never kept
  active solely for synchronization. See [[user-home-sync]].
- **Cloud Drives**: rclone-mounted, admin-configured (provider → remote →
  local name → users/roles → policy). Pending writable-VFS state is real
  user data (`/var/lib/appmage/storage/vfs/`), not disposable cache.
- **Backup**: Restic, state only (not the immutable OS — a rebuild
  reproduces `/usr`). No dynamic Btrfs snapshots for v1, to avoid
  introducing a second class of runtime subvolume creation — VM backups
  happen while quiesced, container databases get pre/post-backup hooks.
- **OSPortal** never handles file traffic for either — it only syncs the
  *configuration* governing Cloud Drives/General Sync/User Home Sync/Backup policy. Policy
  objects carry revision/authority; local edits to org-managed objects are
  rejected; a generation already committed keeps operating locally
  indefinitely if OSPortal becomes unreachable.

## Acceptance tests (gate the rebuild before it ships)

Zero topology-mutating calls during normal
boot; the exact two-laptop cache-burst workload reproduced and confirmed
fixed; SELinux enforcement boundary confirmed from unauthorized and
authorized paths; firewall verified simultaneously against every subsystem's
networking; EICAR-based malware test of a scan on request and of restored files.

## Related

Builds directly on the earlier post-login I/O stall fix (the first instance
of this leak class, system-`/var/cache` scope) and the later fix
to `appmage-desktop-shell.service`'s missing `XDG_CACHE_HOME`. Interacts
with the RBAC/privilege-token work at the `appmage-authzd` boundary —
the same service, same D-Bus-credential-not-payload-UID rule, expands to
cover both the policy store and the broader role/token work.
