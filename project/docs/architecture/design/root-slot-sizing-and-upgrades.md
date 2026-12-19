---
title: Root slot sizing and upgrades
description: What 0.2 installs have on disk, what the update engine needs from a payload, the size limit every future update must meet, EROFS compression, and the recommended 0.3 slot sizes.
guide: architecture
version: 0.1.0
last_updated: 2026-12-13
maturity: concept
---

# Root slot sizing and upgrades

Analysis only, 2026-12-13. Nothing was built and no machine was changed.

## Answers

1. **Can 0.3 give new installs bigger root slots?** Yes. The slot size and the
   payload size are separate things. A slot can be bigger than the image
   written into it: dm-verity covers only the data blocks recorded in the hash
   tree, and every update into the 6 GiB slot B already writes a smaller image
   into a bigger partition. Two conditions apply: the shipped payload must
   stay a minimized EROFS image, and the installer, not the image's own
   partition table, must decide the target slot sizes (§5).
2. **Will 0.2 installs still upgrade?** Yes, as long as every payload stays
   within the slots 0.2 installs already have. These installs never get
   bigger slots, because nothing in the update path changes the partition
   table. The limit is **5,399.5 MiB of root and 42.5 MiB of verity** (§3).
   0.3 with EROFS compression is expected at about 3.5 GiB or less, which is
   well inside it.

## 1. What a 0.2 install has on disk

### Image layout (`dist/release/appmageos-release_0.2.0.raw`, `sfdisk -d`)

| # | Label | Size (bytes) | Size | Source |
|---|---|---|---|---|
| 1 | `esp` | 1,073,741,824 | 1,024 MiB | `mkosi.profiles/release/mkosi.repart/00-esp.conf` (fixed 1G) |
| 2 | `AppMageOS_0.2.0` (root A, EROFS) | 5,661,839,360 | **5,399.5 MiB** | `10-root.conf:16` `Minimize=best` |
| 3 | `root-x86-64-verity` (A verity) | 44,593,152 | **42.5 MiB** | `15-root-verity.conf:14` `Minimize=best` |
| 4 | `_empty` (root B) | 6,442,450,944 | 6,144 MiB | `16-root-b.conf:14-15` `SizeMinBytes=SizeMaxBytes=6G` |
| 5 | `_empty` (B verity) | 67,108,864 | 64 MiB | `17-root-b-verity.conf:22-23` fixed 64M |
| 6 | `var` (btrfs) | 105,906,176 | 101 MiB, grows | `20-var.conf` `GrowFileSystem=yes`, `Minimize=best` |

**Slot A gets the minimized image size, not a fixed size.** B is fixed at
6 GiB. The order is ESP, A, A-verity, B, B-verity, var, and var is last and
takes the rest of the disk.

### What the installer writes to the target

- **Erase install** clones the live medium's partition table and contents
  whole-disk (`mkosi.extra/usr/lib/appmage/appmage-installerd.py:2922`), fixes
  the backup GPT (`:2932`), then runs repart with
  `/usr/lib/appmage/installer/repart.d/20-var.conf` (`Type=var`,
  `GrowFileSystem=yes`) to grow only var to the end of the disk (`:2944`).
  The result is the table above, with var taking the rest of the disk.
- **Coexist install** creates root A at the live root's exact size
  (`source["rootBytes"]`, `:618-627`, used at `:3308`). It creates A-verity at
  the live verity size plus up to 2 MiB of slack, rounded down to whole MiB
  (`:2590-2593`), so 44 MiB. It creates B at `COEXIST_ROOT_B_BYTES = 6 GiB`
  (`:118`) and B-verity at `COEXIST_ROOT_B_VERITY_BYTES = 64 MiB` (`:125`).
  Var gets the rest of the user's chosen space, at least 4 GiB, and XBOOTLDR
  gets 1 GiB.
- **Reinstall** recreates A at `max(existing A, live root)` (`:3419`) and
  recreates B at its existing size (`:3443-3446`).

So every 0.2 release install has **A = 5,661,839,360 bytes, A-verity ≥
44,593,152 bytes, B = 6 GiB and B-verity = 64 MiB**. 0.1.0 installs predate the
B slots (2026-09-07) and cannot use the A/B engine at all. The engine
fails with "no inactive root/verity slot found" (`system_update.py:266-267`).

### Test laptop (read-only check, 2026-12-13)

`lsblk` and `sfdisk -d` on the test laptop show a **dev** image install: ext4
`AppMageOS_0.2.0` at 6 GiB with fixed UUID `deadbeef-a000-…`, `_empty` B at
6 GiB, a 1 GiB ESP, var at 464 GiB, and no verity partitions. That matches
`mkosi.profiles/dev/mkosi.repart/10-root.conf` and `11-root-b.conf`. It is not
a release install, so the release numbers above come from the shipped 0.2.0
image and the installer code. A dev image never takes a release update
(`system_update.py:398-403`).

## 2. How an update is written into the inactive slot

We do **not** use systemd-sysupdate for OS updates. It is disabled
(`mkosi.extra/usr/lib/systemd/system-preset/23-appmage-sysupdate.preset:10-16`)
because it has no chunked or delta source. The AppMageOS UpdateEngine
(`mkosi.extra/usr/lib/appmage/appmage_dbus_server/system_update.py`) does the
work:

- **Choosing the target.** The engine picks the root and verity partitions
  labelled `_empty`. If there are none, it picks the root/verity of that GPT
  type that is not the running pair, found from the `roothash=` PARTUUID
  halves (`:233-272`). It does not care where a slot sits on the disk or what
  it is called; only the GPT type, the label and the PARTUUID matter.
- **Size check before writing** (`:406-412`). If the slot is smaller than
  `manifest.root.payloadSize`, the update fails with "The installed update
  slot is too small for this release. Reinstall required." If the verity
  slot is smaller than `manifest.verity.size`, it fails with "The verity slot
  is too small for this release." `payloadSize` is the built image's
  root-partition size (`scripts/package-os-update.sh:130`,
  `blockdev --getsize64` on the minimized EROFS partition). The upgrade e2e
  `undersized-slot` scenario covers this refusal
  (`scripts/test-upgrade-e2e.sh:19,323-343`).
- **Writing.** desync reconstructs the image from `root.caibx` chunks
  straight onto the inactive block device. The verity tree is written to the
  verity slot. Finalize then sets the partitions' **PARTUUIDs and labels**
  with `sgdisk -u/-c` (`appmage-os-update-finalize:182-184`). That is the only
  partition-table change: no resize, no create, no delete.
- **The A slot after the first update.** A 0.2 install runs from A, so
  0.2 → 0.3 writes into **B (6,144 MiB)**. The next update (0.3 → 0.3.x/0.4)
  writes into **A**, which is still exactly the 0.2.0 image size
  (5,399.5 MiB). After that, updates alternate between the two. So over
  time, the smaller slot binds.

systemd-sysupdate's own partition target behaves the same way. It writes into
existing partitions labelled `_empty` (or the oldest version), refuses
payloads larger than the partition, and never grows or recreates partitions.
`repart.d(5)` says definitions only "create and initialize new partitions or
… grow existing ones", and partitions are "never shrunk, moved or deleted".
Growing needs free space right after the partition. On a 0.2 disk each root
slot is followed by its verity partition, and var fills the end, so even
systemd-repart has no room to grow a slot.

## 3. The limit every future update must meet

| Limit | Bytes | MiB | Applies to |
|---|---|---|---|
| Root payload (slot A on 0.2 installs) | **5,661,839,360** | **5,399.5** | every update after the first, for as long as 0.2 installs are supported |
| Verity tree (A-verity on 0.2 erase installs) | **44,593,152** | **42.5** | same |
| Root payload into B (first 0.2 → 0.3 update) | 6,442,450,944 | 6,144 | the 0.2 → 0.3 update only |
| Verity into B-verity | 67,108,864 | 64 | same |

The verity partition is also size-bound, and the engine checks it separately.
With the same hash settings (4 KiB blocks, sha256), a root no larger than A
gives a hash tree no larger than A's own 42.5 MiB, so the root limit implies
the verity limit. The check still has to look at both numbers, because
changing the hash block size or salt would break that link.

New 0.3 installs can have bigger slots, and a 0.2 install keeps its own. The
**binding constraint is the smallest slot on any supported install**: 0.2.0's
5,399.5 MiB A slot. This limit stays as long as 0.2 is supported, unless 0.2
installs are re-laid out (§6).

## 4. EROFS compression

- **Today: not compressed.** `10-root.conf` has no `Compression=` line, and
  `image-size-cleanup-proposal.md` §0 confirms from `dump.erofs -s` that the
  superblock has no compression feature. Measured on the 0.2.0 tree:
  5,400 MiB uncompressed, 3,504 MiB with `mkfs.erofs -zlz4` (proposal D3).
- **repart support.** `Compression=` and `CompressionLevel=` were added in
  **systemd 257** (`repart.d(5)`, "Added in version 257"). For EROFS the
  values are `lz4`, `lz4hc`, `lzma`, `deflate`, `libdeflate` and `zstd`. The
  build uses mkosi's tools tree (`mkosi.conf:32,40-41`, Arch snapshot
  2026-11-30, systemd 26x), so this is available. The host's Ubuntu
  systemd 255 is not used for image builds. Extra mkfs options can be passed
  with `SYSTEMD_REPART_MKFS_OPTIONS_EROFS` if needed.
- **dm-verity.** Compatible. Verity hashes the blocks under the filesystem,
  whether or not they are compressed. Pairing by roothash/PARTUUID does not
  change.
- **Kernel.** The kernel shipped on the test laptop (`7.3.6-arch1-2`) has an `erofs.ko`
  with lz4, lzma (`z_erofs_lzma_*`), deflate and zstd decompressors, which
  means `EROFS_FS_ZIP`, `ZIP_LZMA`, `ZIP_DEFLATE` and `ZIP_ZSTD` are on. The
  release uses the same kernel package.
- **Initrd.** `mkosi.conf:189` includes `fs/erofs` in
  `KernelModulesInitrdInclude=`, and mkosi pulls in module dependencies.
  lz4 is the only one of these decompressors the kernel commonly builds as a
  separate module, so check on the first compressed build that the release
  initrd mounts the root (a boot test plus `just check-boot-budget`).
- **0.2's update engine.** Unaffected. It copies raw blocks and never reads
  the filesystem. The 0.3 kernel is the one that mounts the 0.3 root.
- **Delta updates.** Compression changes the bytes for every compressed
  cluster a change touches, so desync chunk reuse between releases drops.
  The desync store already zstd-compresses chunks, so an uncompressed EROFS
  is not downloaded raw today, and the download saving from in-image
  compression is smaller than the 1.9 GiB disk saving. The 0.2 → 0.3 update
  is effectively a full download either way: the cleanup reshuffles the
  tree, and an uncompressed 0.2 seed shares almost nothing with a compressed
  0.3. Before deciding, measure the desync delta between two consecutive
  compressed builds (proposal D3 asks for the same). `lz4hc` gives
  near-lz4 read speed with a better ratio. `lzma` is smaller but costs CPU
  time on low-end CPUs that lack AVX2, which we still support.

## 5. Recommendation

1. **Slot sizes for new 0.3 installs:** root A = root B = **10 GiB**, A-verity
   = B-verity = **128 MiB**. (A 10 GiB data device needs about 81 MiB of
   sha256 hash tree.) The whole A/B cost is about 20.3 GiB, up from about
   11.5 GiB. That is about 3× today's compressed payload, and room for
   uncompressed growth if compression is ever dropped.
   - Keep the **built image minimized** (`10-root.conf` `Minimize=best`) so
     that `payloadSize`, USB flash time and the 0.2 limit stay tied to the
     real content. Do not set `SizeMinBytes=` on the image's A partition:
     `package-os-update.sh:130` would then publish a 10 GiB `payloadSize`,
     and every 0.2 install would refuse it.
   - Make the **installer** own the target slot sizes, with one constant used
     by erase, coexist and reinstall. Coexist and reinstall already lay out
     the GPT themselves and copy partitions one by one. Erase install has to
     change from a whole-disk clone to the same per-partition layout, since
     a cloned A cannot grow (A-verity follows it). Raise `MIN_TARGET_BYTES`
     (`appmage-installerd.py:40`, now 20 GiB) to about 32 GiB.
   - The image's own `16-root-b.conf` and `17-root-b-verity.conf` can stay at
     6G/64M for live and USB-persist use, or go to 10G/128M. Either way, the
     installer's constant decides what installs get.
2. **Payload rule, enforced at build time:** every release payload must have
   root ≤ the smallest A/B slot on any supported install, **and** verity ≤
   the smallest verity slot. Today that is 5,661,839,360 and 44,593,152
   bytes. Change `scripts/check-image-size-budget.sh` from "90% of this
   image's own `_empty` slot" (`:27,62`) to a fixed **supported-install
   floor** table in the repo (start with the 0.2.0 numbers). Check both the
   root and the verity partition against it, keep the 90% margin (about
   4,860 MiB of root), and fail the release build otherwise. Remove a floor
   only when that release line stops being supported.
3. **0.2 → 0.3 with compression:** fits easily. About 3.5 GiB, minus the
   cleanup, goes into the 6 GiB B slot, and later updates into the
   5,399.5 MiB A slot. Even uncompressed after the cleanup (about 4.4 GiB),
   it fits under the 90% gate.
4. **Rebalancing existing 0.2 installs: possible, but not recommended for
   0.3.** With compression, 0.2's slots have years of headroom. If it is ever
   needed, the only workable route is a later **0.3.x engine step** (0.2's
   engine cannot do it). It would run while the system boots from B, so that
   A is idle:
   1. Shrink the var btrfs online by about 10.2 GiB (`btrfs filesystem
      resize`).
   2. Shrink var's GPT entry from its end and tell the kernel (BLKPG resize).
   3. Create a new `_empty` root and verity pair in the freed space at the
      end of the disk.
   4. Delete the old A and A-verity, leaving a 5.4 GiB hole that is wasted
      or reused later.

   This works because the engine finds slots by type, label and PARTUUID,
   not by position.

   **Risks:**
   - The partition table of the live system disk is rewritten while var is
     mounted. A bug, or power loss between steps, can leave a disk that does
     not boot. The backup GPT covers torn writes, not logic errors.
   - btrfs shrink can fail with ENOSPC on a full var, and takes minutes.
   - The old A can be deleted only after the next boot has been blessed.
   - Three root partitions must never exist at the same time as an
     unlabelled `_empty`, or the engine's fallback could pick the wrong one.
   - The step is a one-time migration that cannot be tested on a VM alone.
     It would need the real-target upgrade e2e and power-loss scenarios.

   An initrd step is no safer. var is not mounted there, but the same GPT
   edits and btrfs relocation are still needed, and a failure there blocks
   booting entirely.
