---
title: Image size, compression and partition layout
description: What the OS image may contain, how big it may grow, how the release root is compressed, how installs lay out their A/B system slots, and which custom packages may enter an image.
guide: architecture
version: 0.1.0
last_updated: 2026-12-17
maturity: preview
---

# Image size, compression and partition layout

Status: approved on 2026-12-13 for the next image build. This
spec turns the measured audit in
[Image size cleanup proposal](../design/image-size-cleanup-proposal.md) and
the slot analysis in
[Root slot sizing and upgrades](../design/root-slot-sizing-and-upgrades.md)
into build rules. Those two documents hold the measurements. This one holds
the rules and how each rule is checked.

Nothing here is proven by a built image yet. Every criterion marked
**(build)** is checked on the first image built from this definition. Every
criterion marked **(unit)** is checked by a test that runs without building.

## 1. What leaves the image (both profiles)

Each removal is made by the mechanism that fits it, with a comment that
cites the proposal item:

| Item (proposal) | What goes | Mechanism |
|---|---|---|
| R1 | `@univerjs/umd` (and `monaco-editor`, its dependency) from the production install of system-ui-server | `devDependencies` in `system-ui-server/package.json`. Office loads its own self-contained bundles from `apps/office/src/client/vendor/`; only the smoke tests used the package |
| R2 | `system-ui-server/src/client/smoke-tests/` and `components/app-shell/test_umd2.js` | removed from the staged tree in `scripts/build-os.sh` |
| R3 | static archives `/usr/lib/*.a`, `/usr/lib/python3*/config-*/*.a` | `RemoveFiles=` in `mkosi.conf` |
| R4 | `/usr/share/doc/*` except `/usr/share/doc/appmage` | `mkosi.finalize` (a glob cannot exclude one directory) |
| R5 | `/usr/share/gir-1.0`, `/usr/share/gtk-doc`, `/usr/share/info` | `RemoveFiles=` |
| R7 | incus agents for aarch64, i686 and macOS (`/usr/lib/incus/agents/`); `linux.x86_64` and `windows.x86_64` stay | `RemoveFiles=` |
| R8 | `/usr/bin/podman-remote`, `/usr/bin/incus-migrate`, `/usr/bin/qemu-system-i386` | `RemoveFiles=` |
| R9 | `/usr/lib/firmware/mrvl/prestera` (switch-ASIC firmware; the Marvell Wi-Fi files stay) | `RemoveFiles=` |
| R10 | `*.js.map`, `*.mjs.map`, `*.cjs.map`, `*.css.map`, `*.d.ts`, `*.d.mts`, `*.d.cts` inside shipped `node_modules` | `scripts/build-os.sh`, after the production install |
| D2 | Noto **Serif** CJK (`/usr/share/fonts/noto-cjk/NotoSerifCJK-*`). Noto **Sans** CJK stays, so Chinese, Japanese and Korean text still renders (serif requests fall back to sans) | `RemoveFiles=` |
| R6 (dev only) | `/usr/share/man`, `/usr/include` (release already removed them) | `RemoveFiles=` in `mkosi.profiles/dev/mkosi.conf` |

Acceptance:

- (unit) `scripts/test/image-size-guard.test.py` checks that every path above
  is declared in the build definition, that the finalize prune keeps
  `/usr/share/doc/appmage`, and that the R10 prune only matches the listed
  suffixes.
- (unit) `bun install --frozen-lockfile --production` of system-ui-server
  installs neither `@univerjs` nor `monaco-editor`.
- (build) `find /usr/lib -name '*.a'` is empty; `ls /usr/share/doc` shows only
  `appmage`; `os-cfg docs list` still lists the agent topics;
  `ls /usr/lib/incus/agents` shows the two x86_64 agents only;
  `fc-list :lang=ja` still lists Noto Sans CJK; Office opens, edits and saves
  a spreadsheet and a presentation.

## 2. Locales

The OS keeps locale data only for its UI languages, with **every** regional
variant of each, plus `C.UTF-8`. The language list has one source: the
`<lang>.json` files in
`subsystems/web-runtime/apps/system-ui-server/src/client/i18n/` (today `ar`,
`en`, `es`, `hi`, `ta`). Adding a UI language there adds its locale data to
the next image with no other change.

| Data | Rule | Where |
|---|---|---|
| glibc compiled locales (`/usr/lib/locale/locale-archive`) | every `UTF-8` entry of `/usr/share/i18n/SUPPORTED` whose language is a UI language (for example `en_US`, `en_GB`, `en_IN`, `en_AU`, `es_ES`, `es_MX`, `ar_EG`, `ar_SA`, `hi_IN`, `ta_IN`, `ta_LK`) | `/etc/locale.gen` written by `mkosi.postinst`, then `locale-gen` |
| `C.UTF-8` | shipped precompiled by glibc in `/usr/lib/locale/C.utf8`; never pruned | glibc package |
| glibc locale sources (`/usr/share/i18n/locales`) | files named `<lang>_<TERRITORY>…` kept only for UI languages; shared sources (`i18n`, `i18n_ctype`, `translit_*`, `iso14651_t1*`, `POSIX`, `C`, …) are always kept so `localedef` still works | `mkosi.finalize` |
| gettext catalogues (`/usr/share/locale/<locale>/`), including GTK, GLib, WebKitGTK, polkit, CUPS and CLI messages | a directory is kept when its language part (before `_`, `@` or `.`) is a UI language; `locale.alias` and other plain files stay | `mkosi.finalize` |
| ICU data (`libicudata`) | kept whole. It is one shared library that WebKitGTK, GLib and others load; trimming it needs a custom ICU build, which is out of scope | — |

Language part matching is exact: `en` keeps `en`, `en_GB`, `en@quot`; it does
not keep `eo`. The finalize step fails the build if it finds no UI language,
so a moved `i18n` directory can never silently delete every catalogue.

Acceptance:

- (unit) the guard's locale functions keep `en_GB`, `en@quot`, `es_MX`,
  `ar`, `hi`, `ta_LK` and `locale.alias`; remove `de`, `zh_CN`, `eo`; keep
  every non-territory i18n source; and refuse an empty language list.
- (unit) the `locale.gen` selection from a `SUPPORTED` fixture returns all
  UTF-8 variants of the five languages and no other language.
- (build) `locale -a` lists `C.utf8`, `en_US.utf8`, `en_GB.utf8`,
  `es_MX.utf8`, `ar_EG.utf8`, `hi_IN.utf8`, `ta_LK.utf8`; Settings switches to
  each UI language; the polkit prompt is translated in `ar`, `hi` and `ta`.

## 3. Release root compression

The release EROFS root is compressed: `Compression=lz4hc` with
`CompressionLevel=9` in `mkosi.profiles/release/mkosi.repart/10-root.conf`.

- lz4hc writes a normal LZ4 stream, so reading costs the same as lz4 and the
  kernel needs no extra decompressor. Only the build is slower. Level 9 is
  `mkfs.erofs`'s own default for lz4hc.
- repart supports `Compression=` and `CompressionLevel=` from systemd 257; the
  build uses the pinned Arch tools tree, not the host's systemd.
- The pinned kernel (`linux 7.3.6.arch1-2`) builds `lz4_decompress` into the
  kernel (`modules.builtin`), and `fs/erofs` is already in
  `KernelModulesInitrdInclude=`, so the initrd needs no new module.
- The dev root stays uncompressed ext4.
- The partition stays `Minimize=best`, so `payloadSize` in the update manifest
  stays the real payload size (§5).

Acceptance:

- (build) `dump.erofs -s` on the release root partition shows lz4
  compression, and the partition is below the §6 floor.
- (build, release checklist) The first compressed build must prove that the
  release initrd mounts the root: a cold boot of the release image to the
  greeter, plus `just check-boot-budget`. This item is in
  the release workflow.
- (build) The desync delta between two consecutive compressed builds is
  measured and recorded before the delta-update design relies on it.

## 4. Size guard

### 4.1 Budget file

`mkosi.size-budget.json` (committed) holds:

- `profiles.<release|dev>.totalMiB`: the cap for the whole root tree before
  partitioning (apparent size of every regular file, hard links counted once,
  `/var` excluded because it is not part of the root partition);
- `profiles.<profile>.directoriesMiB`: caps for the trees that grow, such as
  `/usr/share/appmage`, `/usr/lib/appmage`, `/usr/lib/firmware`,
  `/usr/share/fonts`, `/usr/share/locale`, `/usr/share/doc`, `/usr/bin` and
  `/usr/lib/incus`;
- `supportedInstallFloors`: the smallest slot on any supported install, one
  row per release line (§6);
- `rootMarginFraction` (0.9) and `devMinFreeBytes` (1 GiB).

The first caps are estimates from the audit. After the first build, the
maintainers set them from the real report, with about 10% headroom. A cap is
raised only in a reviewed change that says why the tree grew.

### 4.2 Pre-partition check (both profiles)

`mkosi.finalize` runs `scripts/image-size-guard.py finalize` after
`RemoveFiles=` and before repart writes partitions. It needs no loop device
and no sudo. It:

1. applies the prunes of §1 (R4) and §2;
2. measures the tree and writes `<IMAGE_ID>.size-report.json` to the output
   directory: total, every budgeted directory, the 40 largest directories at
   depth 3 and every file over 20 MiB;
3. **fails the build** when the total or any directory is over its cap, and
   prints the overages largest first.

The check runs for the main image only (not for the initrd or other
subimages) and maps `appmageos-release` to the `release` budget and any other
`appmageos*` image to `dev`.

### 4.3 Post-build check (no sudo)

`scripts/check-image-size-budget.sh <image.raw>` (run by `build-os.sh` after
mkosi) calls `scripts/image-size-guard.py image`. It reads the partition
table with `sfdisk -J` (no loop device) and:

- **release:** fails unless the root partition is at most
  `rootMarginFraction` × the smallest `rootBytes` floor and the verity
  partition is at most the smallest `verityBytes` floor;
- **dev:** reads the ext4 superblock with `dumpe2fs -h '<image>?offset=<n>'`
  and fails if less than `devMinFreeBytes` is free;
- prints the slot percentage in both cases. `BUDGET_FRACTION` still
  overrides the margin for a one-off check.

Acceptance:

- (unit) a synthetic tree over a directory cap fails with a report that names
  the directory; the same tree under the caps passes.
- (unit) a synthetic `sfdisk -J` table with a root of 5,095,655,425 bytes
  fails and 5,095,655,424 passes; a verity partition one byte over the floor
  fails.
- (build) lowering a cap in a scratch copy of the budget fails the build
  before repart with a readable report; restoring it passes, and the
  post-build check prints the slot percentage.

## 5. Install-time slot layout

One installer constant defines the system slots for **every** install path
(erase, coexist, reinstall), in `appmage-installerd.py`:

| Constant | Value |
|---|---|
| `SYSTEM_SLOT_BYTES` (root A and root B, each) | 10 GiB |
| `SYSTEM_SLOT_VERITY_BYTES` (A-verity and B-verity, each, release only) | 128 MiB |
| `COEXIST_MIN_VAR_BYTES` (var floor, coexist and erase) | 15 GiB |
| `MIN_TARGET_BYTES` (erase install) | 40 GB (40 × 10⁹ bytes, so a disk sold as 40 GB qualifies) |

The slots were 12 GiB / 256 MiB on 0.3 pre-release builds
(2026-12-13) and moved to 10 GiB / 128 MiB on 2026-12-16. 10 GiB is
about 3× the lz4hc 0.3 root (3.2 GiB, §5.1) and about 1.9× the uncompressed
0.2 tree; a 10 GiB data device needs about 81 MiB of sha256 hash tree. The
change frees 4.25 GiB of fixed space, so a 40 GB disk (37.25 GiB) leaves
var about 16 GiB, above the 15 GiB floor. The floor is system state (about
3 GiB) plus room for the first person's files and for Boxes, Flatpak and
updates. Homes are subvolume homes with no fixed size that share var's free
space ([Disk Encryption and Home Storage](disk-encryption-and-home-storage.md)
§5.5), so no space is set aside per home. Installs made with 12 GiB
slots keep them and update the same way: the update engine only requires
payload ≤ slot and hash tree ≤ verity slot
(`tests/root1/test_system_update.py` `SlotSizesAcceptedTests` covers 6 GiB,
10 GiB and 12 GiB slots).

Rules:

- The **image's** root partition stays minimized (`Minimize=best`). Only the
  installer decides target slot sizes. The release image ships no slot B
  (§5.2); the dev image's `11-root-b.conf` is not an install size.
- **Erase install** no longer clones the medium's partition table. It writes
  a fresh GPT: ESP (the medium's ESP size, copied), root A
  (`SYSTEM_SLOT_BYTES`, payload copied), A-verity (`SYSTEM_SLOT_VERITY_BYTES`,
  hash tree copied, release only), root B and B-verity (same sizes, empty,
  labelled `_empty`), and var (the rest of the disk, copied then grown). Root
  A, A-verity, root B, B-verity and var keep the medium's PARTUUIDs, as the
  whole-disk clone did (the release roothash halves and the dev
  `root=PARTUUID=` pins depend on them); the ESP and the disk GUID are new,
  as `randomize_installed_disk_identity()` made them before.
- **Coexist install** creates root A, A-verity, root B and B-verity at the
  constants (it used to size A from the payload and B at 6 GiB/64 MiB). The
  minimum space it asks for grows to match.
- **Reinstall** uses the constants when it deletes var too (`reset`) and the
  partitions it deletes hold the new layout with at least the 15 GiB var
  minimum. Otherwise (a `retain` reinstall, or a `reset` that does not fit)
  it keeps the disk's existing slot sizes, never below the payload, because
  growing them would need the kept var partition to move.
- **Reinstall over an erase install** (decided 2026-12-17, after a test VM
  e2e got `NO_EXISTING_INSTALL` for both reinstall options on an
  erase-installed disk). Reinstall is offered for every disk that holds
  AppMageOS, and a person who erased a disk for 0.3 must be able to
  reinstall and keep their files. An erase install makes no XBOOTLDR: it owns
  the whole disk, its ESP is a copy of the medium's and holds the UKI, and
  the update engine writes UKIs there when a disk has no XBOOTLDR
  (`system_update.py` `_boot_dir`, `appmage-os-update-finalize`). XBOOTLDR
  exists only because another system's ESP can be too small for our UKI, so
  the erase layout is not changed. `find_existing_appmageos_partitions()`
  recognises such a disk through `erase_layout_boot_esp()` only when every
  partition on it is one an erase install creates (one ESP, root and verity
  slots, exactly one var) and the named root and var carry their own GPT
  types; a disk shared with anything else still needs the named
  root/var/xbootldr set. The result then names the `esp` and no `xbootldr`.
  The reinstall deletes and recreates the slots exactly as on a coexist disk
  (keep: the kept var, plain or LUKS, is never deleted, discarded or
  formatted and keeps its number; reset: var is recreated, at the constants
  when they fit), adds no partition, and instead of `merge-esp` its plan has
  `replace-boot-images`: `replace_appmageos_boot_images()` removes every
  AppMageOS UKI on the ESP (`appmageos-*` and the update engine's
  `appmageos_*`, with or without a boot counter), copies the medium's UKI and
  systemd-boot binaries, and `register_installed_disk_boot_entry()` sets the
  loader and NVRAM entry as after an erase install. It refuses before
  removing anything when the medium has no UKI. Unit tests:
  `tests/test_installer_reinstall_erase_layout.py`.
- A writable dev root (ext4) copied into a larger slot is grown to fill it
  with `e2fsck -f -p` and `resize2fs`. An EROFS root is never resized.
- Every path refuses a payload larger than its slot, before touching the
  disk.

Acceptance:

- (unit) `tests/test_installer_slot_layout.py`, written to fail before the
  change: the erase plan and execution create the six partitions at the
  constant sizes with the expected types, labels and PARTUUIDs and copy only
  the ESP, root A, A-verity and var; the coexist plan and execution use the
  constants; a `reset` reinstall of a 0.2-sized install moves to the
  constants, a `retain` reinstall keeps its sizes; a dev ext4 root is grown;
  `MIN_TARGET_BYTES` is 40 GB; an oversized payload is refused.
- (build) the release erase, coexist and reinstall e2e runs pass on the next
  image, and an installed system takes an update into slot B.
- User docs (system requirements, manual install, running in a VM) and the
  installer's coexist minimum state the new sizes.

### 5.1 What an install reads and writes

A slot's size is a partition-table entry, not data. No install path reads,
writes or zero-fills a slot: there is no `mkfs`, `Format=`,
`CopyBlocks=` or zero-fill on root A, root B or either verity slot, and
`sgdisk --zap-all` only rewrites the GPT. Each copy (`dd_with_progress`) reads
exactly the live medium's partition, which `Minimize=best` already sizes to
the payload (measured on 0.2.0: the root partition is 1,382,285 EROFS blocks
= 5,661,839,360 bytes, exactly its size; the verity partition is exactly its
44,593,152-byte hash tree).
The 0.2.0 tree rebuilt with `mkfs.erofs -zlz4hc,9` (the 0.3 setting) is
3,436,441,600 bytes (3.2 GiB) with a 27,070,464-byte verity tree, so an
erase install of a 0.3-sized image reads and writes about 3.7 GB in all.

| Path | Read from the medium | Written to the target |
|---|---|---|
| Erase | ESP up to its last used cluster (0.2.0: 156 MiB of 1 GiB), root, verity, var (about 100 MiB) | the same, plus the GPT |
| Install alongside / reinstall | root and verity | the same, plus `mkfs` of var and XBOOTLDR (metadata only) and the UKI copied into XBOOTLDR |
| Update (any slot) | chunks not already on the running root | the payload and its verity tree into the inactive pair; the slot's tail is never touched |
| Portable USB setup | nothing | var grown and slot B + B-verity created in place by `systemd-repart` (no data written, §5.2) |

Rules:

- **Verity-sealed root and hash tree are copied densely** (no
  `conv=sparse`). dm-verity hashes every data block: a zero block that a
  sparse copy skips keeps the target's old bytes (an earlier install, on a
  reinstall or a reused disk) and fails verification on first read. Verified
  on files: an 8 MiB zero run copied with `conv=sparse` onto a stale target
  fails `veritysetup verify`; the dense copy passes. A compressed EROFS has
  almost no zero blocks (0.2.0's root had none at 8 MiB granularity), so a
  dense copy costs nothing measurable. ext4 (dev) is dense too: it trusts
  zeroed inode tables and journal blocks.
- **`conv=sparse` only for vfat and btrfs** (`SPARSE_SAFE_FSTYPES`), which
  never read their free space. The ESP copy stops at the last allocated FAT
  cluster (`vfat_used_bytes()`); a FAT12 or unreadable superblock copies the
  whole partition.
- **Discard before copy, where supported.** Every partition the installer
  has just created is `blkdiscard`ed first when `lsblk DISC-MAX` is non-zero,
  so an SSD/NVMe drops the previous system's blocks under the unused slot
  space. Correctness never depends on it: discarded blocks need not read back
  as zeros. Most USB sticks and every HDD report no discard and are skipped;
  a failure or the 300 s timeout only logs. A kept var (`retain` reinstall)
  is never discarded.
- (unit) `tests/test_installer_copy_bytes.py`, written to fail on the old
  code: dense dd by default; a real `dd` of a payload with a zero run over a
  stale file leaves no stale byte and writes nothing past the payload; the
  FAT32 used-extent; erase discards all six new partitions before copying
  and copies under 4 GiB; a `retain` reinstall never discards var.

### 5.2 Slots B and C on a portable USB, not in the flashed image

The release image no longer contains slot B (`16-root-b.conf`,
`17-root-b-verity.conf` removed from `mkosi.profiles/release/mkosi.repart/`).
Image writers copied it as 6 GiB of zeros; a flash now writes about 4.5 GB
(ESP, root A, A-verity, var). The live session never needed it: the UKI
finds root A and A-verity by the roothash PARTUUID halves, and nothing on
the boot path looks for an `_empty` partition. Erase, coexist and reinstall
already lay out both slots themselves.

"Keep using this USB drive" (`prepare_portable_partitions()`) runs
`systemd-repart` with `live-repart.d` and
`--include-partitions=root,root-verity,var` when the medium has no slot B.
Root A on a flashed medium is minimized to the payload it shipped with and
can never grow, so portable setup makes two full-size update slots and the
update engine never needs A again:

- `10-root.conf` and `15-root-verity.conf` hold only `Type=`, so the existing
  A and A-verity match them first (repart pairs same-type definitions in file
  order) and are never resized, relabelled or rewritten;
- `16-root-b.conf` / `17-root-b-verity.conf` and `18-root-c.conf` /
  `19-root-c-verity.conf` create `_empty` slots B and C at
  `SYSTEM_SLOT_BYTES` / `SYSTEM_SLOT_VERITY_BYTES` (no data written);
- `20-var.conf` grows var to at least 15 GiB (`COEXIST_MIN_VAR_BYTES`).

The update engine (`system_update.py` `_inactive_pair`) writes the next
update to the other of the two largest slots (`_pick_target_pair`). On a
two-slot install that is the other slot, as before. On a portable USB the
first update goes from A to B, then B and C alternate; A and A-verity stay
as they are and are not reclaimed. Boot counting and rollback are unchanged:
the target is never the running slot, so the previous good release is A
until the second update and then the other of B and C. A trial boot that
falls back to A sends the next update to the empty one of B and C. Root and
verity slots are paired in partition-number order on the running root's
disk; repart appends B, B-verity, C, C-verity in that order.

A medium that already has slot B (dev images, older releases) gets
`--include-partitions=var` only. When repart cannot fit the slots, portable
setup fails with "use a drive of 64 GB or more" instead of the old silent
`check=False`, which left a 100 MiB var. The exact need is about 42.4 GB:
ESP 1 GiB, A and A-verity about 3.2 GiB, two slots 20.25 GiB and var
15 GiB. A 32 GB stick would leave var about 5 GiB, under the floor, so it is
refused; a 48 GB stick gets var about 20 GiB and a 64 GB stick about
35 GiB. The message says 64 GB because that is the next common size.

The size is checked before anyone confirms (2026-12-17, after a test VM e2e
planned portable setup on a too-small stick and only failed at execute):
`portable_media_status()` compares the stick with
`portable_required_bytes()` (every partition but var, slots B and C with
their verity slots when the stick has no slot B, var at
`COEXIST_MIN_VAR_BYTES`, plus `COEXIST_FREE_SPACE_MARGIN_BYTES`, all from
the installer constants live-repart.d mirrors) and reports
`drive-too-small`. Step 1 then shows **Keep using this USB drive** disabled
with "This USB drive is too small to install on. Use one of at least 64
GB.", and `CreatePortablePlan` refuses with `PORTABLE_DRIVE_TOO_SMALL`. The
threshold is the real need, not 64 × 10⁹ bytes: many sticks sold as 64 GB
hold slightly less, and a 48 GB stick works. systemd-repart still decides
at execute time; when the size can't be read the option stays offered.

Acceptance:

- (unit) `tests/test_installer_portable_slots.py`, written to fail on the old
  code: no `_empty` partition in the release repart definitions; the
  live-repart slot B and C sizes and the var floor equal the installer
  constants and A/A-verity definitions only carry `Type=`; the slots are
  created only when missing; a too-small drive fails with the 64 GB
  message; erase from a medium without slot B still lays out both slots.
- (unit) `tests/root1/test_system_update.py` `TargetSlotTests`: a portable
  USB updates A to B, then C, then B, and never targets A again, also after
  a fallback to A; two-slot installs with 6, 10 and 12 GiB slots alternate;
  a portable transfer targets slot B and the UKI prune keeps the running A.
- (image) `scripts/test/portable-repart-image.sh` runs the builder's
  `systemd-repart` (the OS's 262) on sparse image files laid out like the
  flashed release: 64 GB and 48 GB sticks get two 10 GiB slots and two
  128 MiB verity slots, var of at least 15 GiB, and root A/A-verity keep
  their PARTUUIDs and sizes; 40 GB and 32 GB sticks are refused; a medium
  that already has slot B only grows var.
- (build) a release image boots live and runs portable setup; `sfdisk -d`
  shows the four `_empty` slots, the first update lands in slot B and the
  second in slot C.

### 5.3 The update's chunk cache on var

desync writes every chunk the running root cannot seed into
`/var/cache/appmage/chunk-store` before placing it in the target slot.
From 0.3 that cache is persistent on var and is not counted against the
per-account cache budget. A release that shares little with the running
one (0.2 to 0.3, uncompressed to lz4hc EROFS) needs about its whole payload
there, about 3.4 GB.

- Before the download, `start_update` checks that the filesystem holding
  the cache has the check-time `desync info` estimate
  (`downloadBytesEstimate`, else the whole payload) plus 1 GiB
  (`CHUNK_STORE_MARGIN_BYTES`) free. Otherwise the update fails before any
  transfer with "Not enough free space to download this update: it needs
  X GB free on the system data partition and Y GB is free."
- When finalize reports the update staged and verified, the engine empties
  the cache (the folder stays). The next update seeds from the running root,
  so those chunks are never read again. A failed finalize keeps them, so a
  retry downloads nothing twice.

Acceptance: `tests/root1/test_system_update.py` `ChunkStoreTests`.

### 5.4 A backup GPT short of the end of the disk

Decided 2026-12-17, after a test VM coexist e2e failed with sgdisk "Could not
create partition 6": its Windows fixture is a 40 GiB image on a 64 GiB disk,
so the backup GPT header (and the last usable sector) sits at 40 GiB. The same
happens when people clone Windows onto a bigger SSD. The plan had counted
free space to the end of the disk; sgdisk can only place partitions up to the
last usable sector.

- `inventory()` reports `gptBackup` for each disk, read from the primary GPT
  header: `ok` (backup header on the last sector), `misplaced` (short of the
  end), `beyond-end` (the table describes a larger disk) or `null` (no GPT,
  or unreadable). `estimatedFreeBytes` still counts to the end of the disk.
- **Coexist**: on a `misplaced` disk the plan's first change is
  `{"action": "relocate-backup-gpt"}`, and the free space it offers is the
  space after the move. Execute, after its identity checks and before the
  shrink check or any partition is created, runs `sgdisk -e` (it moves only
  the backup header and entry array; no partition entry or partition data
  changes), rereads the table and checks the header is now at the end.
  A disk that is still `misplaced` at execute while the plan has no
  relocation is `TARGET_CHANGED`. A `beyond-end` disk is refused at planning
  with `PARTITION_TABLE_DAMAGED`; nothing is written into such a table.
  The review needs no extra line: nothing the person owns moves or changes.
- **Erase** writes a new GPT (`sgdisk --zap-all`, then `-o`), which puts the
  backup header at the end; no change needed.
- **Reinstall** recreates partitions only in the space its deleted AppMageOS
  partitions held, inside the usable range; it neither needs nor does the
  move.

Acceptance: (unit) `tests/test_installer_gpt_backup.py`, written to fail
before the change; (e2e) `just test-installer-e2e coexist dev` passes on the
test VM fixture with Windows untouched and still listed in the boot menu.

### 5.5 Which root the initrd opens: the boot disk only

Decided 2026-12-17, after a test VM reinstall e2e booted the USB stick next to a
same-version install and mounted the **installed** root as the live system
(`findmnt /` = `/dev/vda4`); the installer then refused the disk as the
running system's source.

**Cause.** An installed root carries the stick's root PARTUUID. Dev pins
`root=PARTUUID=deadbeef-a000-…` (installerd `expected_root_partuuid()`);
release derives the root and verity PARTUUIDs from the root hash (§5,
`10-root.conf`/`15-root-verity.conf`), so the same version gives the same
UUIDs. In systemd 262 both paths resolve a global
`/dev/disk/by-partuuid/<uuid>` link: `root=PARTUUID=` directly, and
`systemd-veritysetup-generator` turns `roothash=` into
`/dev/disk/by-partuuid/<first 128 bits>` (data) and `<last 128 bits>` (hash)
([veritysetup-generator.c `determine_device()`][vg]). udev gives a link
claimed by two partitions to either of them, and systemd starts the mount as
soon as the first claimant appears. The same can happen the other way round:
an installed system started with a stick plugged in.

**What systemd already offers, and why it isn't enough.**
`systemd-gpt-auto-generator` and the `/dev/disk/by-designator/` links
(v258+) do restrict root to the boot disk, but (a) `gpt-auto` turns itself
off when `roothash=` is set ([gpt-auto-generator.c][ga]), and release needs
the UKI's signed `roothash=` as its integrity anchor; (b) udev's `blkid`
builtin finds the boot disk only through `LoaderDevicePartUUID`
([udev-builtin-blkid.c][ub]), which is the boot loader's ESP, not
necessarily the partition the UKI came from. systemd-stub (v257+) sets
`StubDevicePartUUID` to the partition the UKI itself was loaded from, and
sets `LoaderDevicePartUUID` only when no boot loader did
([stub.c][st], [export-vars.c][ev], NEWS v257).

**Decision.** The initrd restricts the root, usr and verity partitions to the
boot disk with one udev rule and one helper, both initrd-only
(`mkosi.initrd.include`):

- `61-appmage-boot-disk.rules`, after `60-persistent-storage.rules` made the
  links: for a partition of type root, root-verity, usr or usr-verity
  (x86-64), it asks `appmage-boot-disk-filter %k`; on `hide` it removes that
  partition's `disk/by-partuuid/<uuid>` link (`SYMLINK-=`, verified with
  `udevadm test` on systemd 262) and sets `APPMAGE_NOT_BOOT_DISK=1`. The link,
  and the `.device` unit `sysroot.mount` / `systemd-veritysetup@root.service`
  wait for, then only ever name the partition on the boot disk.
- The boot disk is the disk holding the partition named by
  `StubDevicePartUUID`: the ESP of an erase install or a stick, the XBOOTLDR
  of a coexist install (the boot menu may be another system's ESP). Every
  layout keeps root on that disk. The decision needs only the partition's own
  disk, so it doesn't depend on which disk the kernel finds first: a root on
  any other disk is hidden.
- Fallback without `StubDevicePartUUID`: `LoaderDevicePartUUID`; a partition
  is hidden when the loader's disk is present and holds the same PARTUUID.
  Otherwise a copy on a removable disk is hidden when a non-removable disk
  holds the same PARTUUID. With neither variable (no EFI boot) nothing is
  hidden. These fallbacks depend on which disks have appeared, so they are
  best effort; our own stub always sets `StubDevicePartUUID`.
- A/B: both slots (and both verity slots) live on the boot disk and are never
  hidden; the update's new UKI names the other slot as before.
- `appmage-initrd-var-unlock` finds var on the same boot disk
  (`StubDevicePartUUID`, then `LoaderDevicePartUUID`).
- After switch-root the host's own udev rules apply; the rule is not shipped
  in the host. Nothing after switch-root opens root by PARTUUID.

Rejected: a generator (runs before any disk is probed, so it can't pick a
disk); changing link priority (a race: the first claimant still starts the
mount); dropping `roothash=` for gpt-auto (loses the signed root hash, and
uses the loader's ESP); giving each install its own root PARTUUID (dev's
UKI pins one, release's is the hash).

**Installer.** When the running system's root is on the chosen disk,
planning refuses with `INSTALLER_RUNNING_FROM_TARGET` (erase, coexist and
reinstall), not the generic `TARGET_NOT_ELIGIBLE`, and the page says that
AppMageOS is running from this drive and to restart from the stick.

Acceptance: (unit) `tests/test_boot_disk_filter.py` (fake sysfs/efivars,
fails on the pre-fix initrd, which has no rule) and
`tests/test_installer_error_codes.py`; (e2e) `just test-installer-e2e
reinstall-encrypted` on a post-fix image with `IT_UNPIN_TARGET_ROOT` unset:
every re-entry passes `_it_assert_live_root_on_medium` (live root on the
stick), and the reinstall plans are accepted.

[vg]: https://github.com/systemd/systemd/blob/v262/src/veritysetup/veritysetup-generator.c
[ga]: https://github.com/systemd/systemd/blob/v262/src/gpt-auto-generator/gpt-auto-generator.c
[ub]: https://github.com/systemd/systemd/blob/v262/src/udev/udev-builtin-blkid.c
[st]: https://github.com/systemd/systemd/blob/v262/src/boot/stub.c
[ev]: https://github.com/systemd/systemd/blob/v262/src/boot/export-vars.c

## 6. Supported-install floors

0.2 installs keep their slots for life: no update changes their partition
table. Every payload must fit the smallest slot of every supported install.

| Release line | Root slot floor (bytes) | Verity slot floor (bytes) | Source |
|---|---|---|---|
| 0.2.0 | 5,661,839,360 | 44,593,152 | 0.2.0 release image, root A and A-verity (`sfdisk -d`) |

The release root must also stay under 90% of the root floor
(5,095,655,424 bytes). A row is removed only when that release line stops
being supported. Installs made from this definition have 10 GiB/128 MiB slots
(12 GiB/256 MiB on 0.3 pre-releases) and add no tighter row.

A portable USB made from 0.3 or later adds no row: it keeps the flashed
image's minimized root A, but updates alternate between its two 10 GiB
slots B and C (§5.2), so no payload is ever written to A.

## 7. Missing-from-image fixes

- **WhatsApp bridge.** `apps/whatsapp-bridge/bun.lock` is committed (migrated
  from its `package-lock.json` with the same versions), and `build-os.sh`
  installs its production dependencies with the same
  `bun install --frozen-lockfile --production` loop as system-ui-server and
  user-session-server. Its unit runs `/usr/bin/bun`, the runtime the image
  ships (there is no `/usr/bin/node` in the image; `WhatsAppBridgeManager`
  already spawns the bridge with bun).
- **Custom packages.** `.runtime/custom-packages/` is an image input
  (`PackageDirectories=`). `mkosi.custom-packages/image-allowlist.json`
  pins every package file that may enter an image: file name, package name,
  version and sha256. `scripts/check-custom-package-allowlist.py` runs in
  `build-os.sh` before mkosi and **fails the build** on any package file in
  that directory that is not on the list, or whose metadata or digest does
  not match. Adding an entry is the approval record; it needs maintainer
  sign-off.
  - The list holds the WebKitGTK `2.54.3-1.4` and `appmage-librice 0.4.3-2`
    pair that the WebKit workflow approved for local admission
    (`scripts/just/webkit-admission.py` pins the same digests; a test keeps
    the two in step).
  - The `2.54.3-1.5` candidate is **not** on the list, so a build with it in
    the directory fails.
  - An entry marked `"required": true` names a package that `mkosi.conf`
    lists and no Arch repository provides (today `python-pyclip`, built from
    a pinned AUR PKGBUILD by `just build-custom-package python-pyclip`). The
    check also fails when that file is missing, before pacman would.

Acceptance:

- (unit) the allowlist check passes for an empty directory and for the listed
  pair, and fails for an unlisted file, a digest mismatch and a `.PKGINFO`
  version mismatch.
- (build) a clean image links WhatsApp from Unified Chat.

## 8. Version

The next image is `0.3.0-alpha.1` (`mkosi.version`). 0.2.0 is released and
tagged. This build is a pre-release of 0.3, and `-alpha.N` is the
internal-build channel of [Release Engineering §1](release-engineering.md).
SemVer orders it above 0.2.0 and below 0.3.0, and OS updates are ordered by
the channel's `releaseSequence`, not by parsing this string. The version
label `AppMageOS_0.3.0-alpha.1` fits the 36-character GPT name, and it is
lower case, as boot-counted UKI names require. Moving to 0.3 also turns the
release-profile agent app coverage gate back from a warning into a failure,
as `build-os.sh` already intends for 0.3.
