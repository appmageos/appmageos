---
title: EROFS root compression measurement (lz4hc vs lz4 vs uncompressed)
description: Host-only measurement of determinism, desync delta cost, image size and cold read speed of the release EROFS root built uncompressed, with lz4 and with lz4hc, from the 0.2.0 root tree.
guide: architecture
version: 0.1.0
last_updated: 2026-12-19
maturity: implemented
---

# EROFS root compression measurement

Status: **measured on the build host, no image build.** This answers a
question before 0.3: does `Compression=lz4hc` in
`mkosi.profiles/release/mkosi.repart/10-root.conf` make reads slow, or break
desync chunk reuse between releases? It also partly covers the acceptance item
"the desync delta between two consecutive compressed builds is measured"
in [image-size-and-partition-layout.md §3](../specs/image-size-and-partition-layout.md).

## 1. Short answer

- **Compression does not break the chunks.** A realistic next release costs a
  client about the same download either way: **208 MB uncompressed, 220 MB
  lz4hc, 224 MB lz4.** That is 7.3–7.8 % of the store.
- **mkfs.erofs is deterministic** with a fixed UUID and timestamp, and that
  includes multithreaded lz4hc.
- **Cold reads are not slower.** Reading the app-start file set is about 20 %
  faster with lz4hc and about 28 % faster with lz4, because less is read from
  disk. A cold full-tree read ranges from 6 % faster (lz4) to 20 % slower
  (lz4hc, one sample taken while the host was at 93 °C).
- **The real delta problem is EROFS layout, not compression.** Most of every
  delta (about 75–150 MB) comes from metadata churn. Inline file tails sit
  between the inodes, so one size change rewrites inode block addresses across
  the whole metadata area. Building the image with `-E^inline_data` cut a JS-only
  delta from **78 MB to 3.3 MB** in the uncompressed image.
- **Recommendation:** keep lz4hc. Next, test `-E^inline_data` on the lz4hc
  image (see §7, pending), and set a fixed `SOURCE_DATE_EPOCH` and `Seed=`.

## 2. Method

Everything ran on the build host without sudo, VMs or an image build. Every
step ran under `nice -n 15` with at most 4 threads, and a heat watchdog paused
the work at ≥ 93 °C until the host was back below 80 °C.

- **Source tree:** the root partition of `dist/release/appmageos-release_0.2.0.raw`
  (GPT partition 2, byte offset 1,074,790,400, uncompressed EROFS, 106,573
  inodes). It was extracted with `fsck.erofs --offset=… --extract`, without root.
  Ownership is not preserved, so every file is owned by the build user.
  Permissions are kept, except that every file has `u+w`. Xattrs are not
  preserved. This does not affect the chunk and speed comparisons. It does
  change the inode bytes from a real build, so absolute sizes differ slightly
  from a real build (uncompressed came out at 5,658,357,760 bytes against the
  real partition's 5,661,839,360).
- **Tools:** `mkfs.erofs`, `fsck.erofs` and `dump.erofs` 1.9.4 came from the
  repo's own pinned Arch tools tree (`mkosi.tools/`, snapshot 2026-11-30).
  These are the same binaries the release build uses. The host's own
  erofs-utils 1.7.1 was **not** used, so the results are not just indicative.
  desync came from `.runtime/cache/desync-bin`, run with the default chunk size
  `16:64:256` KiB, as `scripts/package-os-update.sh` uses it.
- **mkfs arguments:** systemd-repart 262 (`src/shared/mkfs-util.c`) runs
  `mkfs.erofs -U <uuid> [--quiet] [-z<alg>,level=<n>] <node> <root>`. It does not
  pass `-T`, `--workers` or `-C`. Extra options can be added only through
  `SYSTEMD_REPART_MKFS_OPTIONS_EROFS`. The measurement used that command line
  plus a fixed `-U` and `-T 1764547200`, the equivalent of a fixed mkosi
  `Seed=` and `SOURCE_DATE_EPOCH`. Our `mkosi.conf` sets **neither** today.
  The variants were: uncompressed; `-zlz4hc,level=9` with `--workers=1` and
  `--workers=4`; and `-zlz4 --workers=4`. The default physical cluster is one
  4 KiB block, which is also the minimum, so a smaller pcluster is not an
  option.
- **Next release tree:** a hard-link copy of the base tree with these changes
  (`scripts/make-next.py` in the work directory):
  - 167 web-runtime JS files rewritten, 30.98 MB in total, with a 23-byte
    comment inserted at byte 200. These are all of our own JS files over
    20 KB, then the largest vendor and node_modules bundles.
  - 10 binaries in `/usr/bin` (rclone, podman, netbird, incus, …, 291 MB
    in total), each with 4 KiB appended.
  - One new 50 MiB random file added, and `NotoSansCJK-Bold.ttc` (20 MB)
    deleted.
  - 200 small files under `/etc`, each with one comment line appended. This
    is a content change, which is stricter than `touch`: with a fixed `-T`,
    a touch alone would not change the image.
- **Delta:** both images were chunked into separate stores. The download is
  the set of chunks in the next index that are not in the base index; a client
  seeds from its installed root, so it already holds those. The figures are
  the zstd-compressed `.cacnk` bytes, as served. The "store" figure is the
  unique compressed size of the next image, which is what a full desync
  download costs.
- **Read speed:** before each run, the image's page cache was dropped with
  `posix_fadvise(DONTNEED)`, and `fincore` confirmed 0 cached bytes. The image
  was then read by `fsck.erofs --extract` into tmpfs, which is userspace read
  and decompress. Plain `fsck.erofs` without `--extract` skips the data blocks
  of uncompressed files, so it is not a fair test and was discarded. The image
  lived on the internal SATA SSD. The kernel erofs driver is faster than this
  userspace path, so only the ratios carry over.

## 3. Determinism

| Build pair (same tree) | sha256 equal | desync chunks shared |
| --- | --- | --- |
| uncompressed, fixed `-U`/`-T`, twice | **yes** | 100 % (84,268) |
| lz4hc, `--workers=1`, twice | **yes** | 100 % (51,271) |
| lz4hc, `--workers=4`, twice | **yes** | 100 % |
| lz4hc `--workers=1` against `--workers=4` | **yes** (identical image) | 100 % |

Multithreaded lz4hc compression gives the same image as single-threaded. The
real build uses mkfs.erofs's default of 8 workers, which was not run because of
the 4-thread heat limit. Since 1 and 4 workers give identical output, 8 is
expected to as well.

Caveat: these results hold only for the mkfs step with a fixed UUID and
timestamp. Without `-T`, mkfs keeps each file's own mtime and switches inodes
to the extended format. That build differed from the fixed-`-T` build in 5.35 %
of its chunks. Whole-build reproducibility (package installs,
generated files and mtimes) is still not verified. The cheapest next steps are
to set `SOURCE_DATE_EPOCH` and `Seed=` in mkosi, then run
`scripts/check-erofs-determinism.sh`.

## 4. Delta cost (what a client downloads for the next release)

| Format | Image size | Store (full download, zstd) | New chunks | **New bytes downloaded** | % of store | Raw bytes not in seed |
| --- | --- | --- | --- | --- | --- | --- |
| Uncompressed | 5,658 MB | 2,652 MB | 5,024 / 78,240 | **207.7 MB** | 7.83 % | 412.5 MB |
| lz4hc level 9 | 3,433 MB | 2,994 MB | 3,793 / 49,763 | **219.9 MB** | 7.34 % | 309.2 MB |
| lz4 | 3,666 MB | 2,989 MB | 3,822 / 53,099 | **223.5 MB** | 7.48 % | — |

The compressed formats cost 12–16 MB (6–8 %) more per update. There is one
more cost: a **full** desync download (a fresh install through the store) is
13 % larger with lz4hc (2,994 MB against 2,652 MB), because zstd compresses raw
data better than it compresses lz4 output.

### 4.1 Where the delta comes from (one change category at a time)

Each category was applied on its own to the base tree:

| Change | Uncompressed | lz4hc |
| --- | --- | --- |
| 167 JS files, +23 B near start (31 MB) | 78.4 MB | 77.0 MB |
| 10 binaries, +4 KiB appended | 152.1 MB | 159.5 MB |
| +50 MiB random file, −20 MB font | 142.9 MB | 130.7 MB |
| 200 config files, +9 B each | 113.6 MB | 129.2 MB |

The content itself is small: about 50 MB for the random file, under 10 MB for
the JS, and almost nothing for the appends and configs. Yet every category
costs 77–160 MB, in **both** formats. The cause is EROFS layout. Small files and
the tails of larger ones are stored inline in the metadata area, between the
inodes, which spreads that area over hundreds of MB. When any file changes
size, its data moves. Every later inode then gets a new block address (and
sometimes a new nid, which changes the directory entries), so nearly every
chunk of the metadata area changes.

### 4.2 Layout experiment (uncompressed, JS-only change)

| mkfs option | Image size | JS-only delta |
| --- | --- | --- |
| default (inline data) | 5,658 MB | 78.4 MB |
| `--MZ` (separate metadata zone) | 5,658 MB | 46.1 MB |
| **`-E^inline_data`** (no inline tails) | 5,877 MB (+219 MB) | **3.3 MB** |

`-E^inline_data` keeps the inodes compact and moves the file tails into data
blocks. It reduces the JS-only delta by 96 %, at a cost of 219 MB of
uncompressed image size (4 KiB block padding per small file; with compression
this cost should mostly disappear, but that is not measured yet).

## 5. Size and build cost

| Format | Image bytes | MiB | vs uncompressed | mkfs wall / user CPU |
| --- | --- | --- | --- | --- |
| Uncompressed | 5,658,357,760 | 5,396 | — | 36–42 s / 1 s |
| lz4 (`--workers=4`) | 3,665,772,544 | 3,496 | −35.2 % | 29–32 s / 54–60 s |
| lz4hc level 9 (`--workers=4`) | 3,433,005,056 | 3,274 | **−39.3 %** | 110–122 s / 374–406 s |
| lz4hc level 9 (`--workers=1`) | identical | 3,274 | −39.3 % | 383 s / 297 s |

lz4hc is 222 MiB (6.4 %) smaller than lz4, and it takes about 6 CPU-minutes
per image instead of 1. The bigger build cost is heat: on this host, every
4-thread lz4hc build reached the 93 °C pause point.

## 6. Cold read speed (userspace, ratios only)

App-start set: `apps/system-ui-server`, `desktop-shell` and `browser`, 479 MB
logical. The full tree is 5,650 MB logical.

| Format | Raw image `cat` | Full tree extract: wall / user / sys | App set extract: wall / user / sys |
| --- | --- | --- | --- |
| Uncompressed | 12.2–12.5 s (≈460 MB/s) | 16.7 s / 0.9 / 9.3 (338 MB/s) | 2.37–2.81 s / 0.3 / 1.4–1.7 (170–200 MB/s) |
| lz4hc | 7.2–7.5 s | 20.0 s* / 4.5 / 10.2 (282 MB/s) | 2.02–2.13 s / 0.55 / 1.3 (225–237 MB/s) |
| lz4 | 7.6–8.6 s | 15.5–15.8 s / 4.1–4.4 / 8.7–9.3 (360 MB/s) | 1.84–1.87 s / 0.53 / 1.2 (256–260 MB/s) |

\* There is a single valid sample, taken while the host was at 93 °C and
probably throttling. The second sample was paused by the heat watchdog and is
discarded.

- **Time relative to uncompressed:** for the app set, lz4hc takes 0.80× and
  lz4 0.72×. For the full tree, lz4 takes 0.94× and lz4hc 1.20× (this lz4hc
  figure is the one heat-affected sample).
- **Decompression CPU:** about 3.5 s of user CPU per 5.4 GB, roughly 1.5 GB/s
  on one core in userspace. lz4hc and lz4 cost the same here: they write the
  same LZ4 stream. The kernel decompresses in place, per page and in parallel,
  so in-kernel reads should do better than these numbers.
- The disk reads 39 % fewer bytes. On a slower boot medium (USB stick, eMMC)
  that gap favours compression more than it does on this SATA SSD.

## 7. Recommendation

**Keep lz4hc level 9.** It is the smallest image, it is deterministic (including
multithreaded builds), it reads like lz4, and its update delta is within 6 % of
uncompressed. Plain lz4 saves only build time, not reads or deltas. A smaller
pcluster is not possible, because the default is already one block. Dropping
compression would give back 2.2 GB of image for about a 12 MB smaller update.

Next steps for the delta (each needs approval before it changes the
build):

1. **Test `-E^inline_data` with lz4hc** (pending; stopped so the host could be
   used for other work). Build base and the JS-only tree, then base and the
   full next tree, and measure the image size and the delta. In the build it
   would go in as `SYSTEMD_REPART_MKFS_OPTIONS_EROFS=-E^inline_data` (mkosi
   `Environment=`), because repart passes no other mkfs options. Then check
   that the release initrd mounts it and that boot time stays within
   `just check-boot-budget`.
2. **Set `SOURCE_DATE_EPOCH` and a fixed `Seed=`** in the release config, then
   run `scripts/check-erofs-determinism.sh` for end-to-end determinism.
3. Optional: `--MZ` combined with `-E^inline_data`, and the lz4hc `--MZ` runs,
   which were not run.

## 8. Heat during the run

The build host is a laptop. During the run the CPU averaged about 87 °C with a
peak of 97 °C, and the heat watchdog paused the work 19 times; other load was
running at the same time. Even one nice'd mkfs thread raised the CPU from 80 °C
to 93 °C within about a minute, so lz4hc's extra CPU time matters on small
build machines.

## 9. Raw data

The measurement scripts (`measure.sh`, `readspeed.sh`, `attribution.sh`,
`layout.sh`, `make-next.py`, `watchdog.sh`) and their result files (per-image
hashes, sizes, timings and desync chunk lists) were kept outside the
repository. The extracted trees, images and stores, about 25 GB, were deleted
afterwards.
