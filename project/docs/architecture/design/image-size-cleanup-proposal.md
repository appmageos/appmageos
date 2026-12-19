---
title: Image size cleanup proposal (root / usr)
description: Measured audit of what fills the AppMageOS root image, what can go, what the image definition no longer reproduces, and a build-time size budget guard.
guide: architecture
version: 0.1.0
last_updated: 2026-12-13
maturity: concept
---

# Image size cleanup proposal (root / usr)

Status: **proposal only.** Nothing has been removed and no image has been
built. This document extends an earlier image-size investigation with fresh
measurements. Each change below needs review and, where marked,
a product decision.

## 1. The problem in numbers

| Where | Root size | Free | Source |
|---|---|---|---|
| `default` VM (dev image, ext4) | 5,461 MiB used of 5,960 | **484 MiB** | `df -m /` |
| Test laptop (dev image, ext4) | 5,461 MiB used of 5,960 | **484 MiB** | `df -m /` |
| Remote test VM (dev image, ext4) | 5,369 MiB used of 5,960 | 576 MiB | `df -m /` |
| Last dev build, as built (`dist/dev/appmageos-dev_0.2.0.raw`, 2026-12-01) | 6 GiB ext4 slot | **~118 MiB** (30,284 free 4 KiB blocks) | `debugfs stats` |
| Last release build (`dist/release/appmageos-release_0.2.0.raw`, 2026-12-01) | 5.27 GiB EROFS partition, 5,647 MiB of files | must fit the 6 GiB `_empty` slot B | `sfdisk -l`, extracted with `fsck.erofs --extract` |

All three machines have only about 500 MiB free **because someone deleted
`/usr/share/doc`, `/usr/share/man`, `/usr/include`, `/usr/share/gir-1.0` and
`/usr/share/info` on the live machines by hand** (about 500 MiB). The image
definition doesn't do this for the dev profile, so the dev image as built had
only 118 MiB free (§3, item M1).

Partition sizing (source):

- Dev root slot A: `mkosi.profiles/dev/mkosi.repart/10-root.conf:20` `SizeMinBytes=6G`, ext4, `GrowFileSystem=yes`. Slot B: `11-root-b.conf:22-23` 6G fixed.
- Release root slot A: `mkosi.profiles/release/mkosi.repart/10-root.conf:14-18` EROFS, `Minimize=best`, **uncompressed** (the superblock has no compression feature; `dump.erofs -s`). Slot B: `16-root-b.conf:14-15` fixed 6G. The existing gate `scripts/check-image-size-budget.sh` fails above 90% of slot B, so the limit is **5.4 GiB**.

**Growth already queued for the next build** (declared or deployed since the
2026-12-01 build, measured on the machines):

| Item | Size |
|---|---|
| Orca stack (orca, speech-dispatcher, espeak-ng, brltty, liblouis, python deps; `mkosi.conf:375`) | ~115 MiB |
| tesseract + tesseract-data-eng (`mkosi.conf:236-237`) | ~40 MiB |
| WhatsApp bridge node_modules, if fixed (§3, item M2) | ~52 MiB |
| App, catalogue and plugin growth (studio, agent-contracts, wayfire plugins, wakeword TFLite) | ~25 MiB |
| gdb + elfutils (dev only, `mkosi.profiles/dev/mkosi.conf:46-47`) | ~20-40 MiB |
| **Total** | **~210-230 MiB** |

**What happens on the next build without cleanup:**

- **Release:** about 5,647 + 220 = 5.87 GiB, which is about 98% of slot B. That fails the 90% gate, and real headroom for a future A/B update is gone.
- **Dev:** the ext4 slot would be over-full. The next dev build either fails or ships with no free space.

## 2. Removal candidates (release root, measured on the extracted 0.2.0 tree)

The sizes are apparent sizes from `du` on the extracted release root. The
proposed mechanism is mostly mkosi `RemoveFiles=` in the base `mkosi.conf`, so
dev and release both get it. Release already has
`RemoveFiles=/usr/share/man /usr/include /var/lib/pacman/sync/`
(`mkosi.profiles/release/mkosi.conf:31`).

Recommendation key:

- **remove:** delete the item from the image.
- **exclude:** `RemoveFiles=`, or a build-script prune.
- **move:** to a sysext.
- **keep:** leave it in the image.

### 2.1 Both profiles (production and dev)

| # | Item | Size | Source | Evidence | Recommendation | Risk | Verify after |
|---|---|---|---|---|---|---|---|
| R1 | `@univerjs/*` + `monaco-editor` in `system-ui-server/node_modules` | **207 MiB** | `subsystems/web-runtime/apps/system-ui-server/package.json:29` (`@univerjs/umd`; monaco is its transitive dep), installed by `scripts/build-os.sh:525-528` `bun install --production` | Office loads its own self-contained bundles (`apps/office/src/client/vendor/entry-sheets.js` / `entry-slides.js`, 37 MiB, no top-level imports; `SheetsEngineAdapter.js:59`). The only other references are `src/client/smoke-tests/*` and `components/app-shell/test_umd2.js`. The earlier investigation already suspected this. | **remove**: move `@univerjs/umd` to `devDependencies` (or drop it if the vendor bundles are built elsewhere) and regenerate `bun.lock` | Low-Med: if a bundle rebuild step reads this node_modules, keep it as a devDependency | `bun pm ls --production` has no univer/monaco; Office Sheets + Slides open, edit and save a file under `os-cfg ui`; app qualification for Office |
| R2 | `system-ui-server/src/client/smoke-tests/` + `app-shell/test_umd2.js` | **36 MiB** | copied by `copy_indexed_tree` (`build-os.sh:481`) | No shipped code references them (grep) | **remove** from git, or exclude in `build-os.sh` next to the existing `rm -rf .../tests` (`build-os.sh:482`) | Low | `find /usr/share/appmage -path '*smoke-tests*'` is empty |
| R3 | `/usr/lib/*.a` static archives (largest: `libclamav_rust.a` 86 MiB, `libpython3.14.a` 11, `libglslang.a` 10, `libc.a` 7) | **149 MiB** | pulled in by clamav, python, glslang, glibc packages | Static archives are link-time only and are never loaded at runtime | **exclude**: `RemoveFiles=/usr/lib/*.a /usr/lib/python3*/config-*/*.a` (base conf) | Very low | `find /usr/lib -name '*.a'` is empty; clamscan, freshclam and python start |
| R4 | `/usr/share/doc/*` except `/usr/share/doc/appmage` | **142 MiB** | every package | No runtime use. `doc/appmage/ai-agent` (installed by `build-os.sh:208-210`) **must stay**, because the Assistant reads its `manifest.json` | **exclude**: a post-install prune keeping `doc/appmage` (RemoveFiles globs can't negate, so use `mkosi.postinst`/finalize: `find /usr/share/doc -mindepth 1 -maxdepth 1 ! -name appmage -exec rm -rf {} +`) | Low; license texts stay in `/usr/share/licenses` | `os-cfg docs list` still lists the topics; `ls /usr/share/doc` shows only `appmage` |
| R5 | `/usr/share/gir-1.0` (91), `/usr/share/gtk-doc` (12), `/usr/share/info` (8) | **111 MiB** | GObject-introspection XML and API docs | Runtime introspection uses the typelibs in `/usr/lib/girepository-1.0` (kept); the `.gir` XML is only for building bindings. Already deleted by hand on all 3 machines with no reported breakage | **exclude**: `RemoveFiles=/usr/share/gir-1.0 /usr/share/gtk-doc /usr/share/info` | Very low | python-gobject services (`appmage-dbus-server`, portals) start; `just sync` health |
| R6 | `/usr/share/man`, `/usr/include` on **dev** | ~243 MiB (earlier measurement) | dev profile has no `RemoveFiles` | Already absent on release; deleted by hand on dev machines | **exclude**: move `RemoveFiles=/usr/share/man /usr/include` from the release profile into the base `mkosi.conf` | Low. Nobody compiles on-device; Rust/WebKit builds run in containers (AGENTS §8) | dev image `df /` after build |
| R7 | Foreign-architecture incus agents: `incus-agent.{linux.aarch64,linux.i686,macos.aarch64,macos.x86_64,windows.aarch64,windows.i686}` | **145 MiB** | `incus` (`mkosi.conf:355`) | The host is x86_64 only; Machines runs x86_64 guests. Keep `linux.x86_64` and `windows.x86_64` | **exclude** those 6 files via `RemoveFiles=` | Low; an i686/aarch64/macOS guest VM would run without the incus agent (no exec/file push) | `os-cfg machines` creates and starts a Linux VM and `incus exec` works; Windows-VM smoke if one is in scope |
| R8 | `/usr/bin/podman-remote` (34), `/usr/bin/incus-migrate` (22), `/usr/bin/qemu-system-i386` (27) | **83 MiB** | podman, incus, qemu-system-x86 | No references in repo code (grep). Incus launches `qemu-system-x86_64` only | **exclude** via `RemoveFiles=` | Low | `podman run`, an incus VM start, and `os-cfg machines` qualification |
| R9 | `/usr/lib/firmware/mrvl/prestera` | **71 MiB** | `linux-firmware-marvell` (`mkosi.conf:443`), added for Marvell **WiFi** | Prestera is data-centre switch-ASIC firmware; no laptop or desktop uses it. The WiFi blobs (`mrvl/*.bin.zst`, <1 MiB each) stay | **exclude** `RemoveFiles=/usr/lib/firmware/mrvl/prestera` | Very low | `ls /usr/lib/firmware/mrvl` still has the `usb8*`/`sd8*` WiFi files |
| R10 | Source maps (`*.map`) and `*.d.ts` in shipped `node_modules` (outside R1) | **57 MiB** (43 + 14) | `bun install --production` (`build-os.sh:527`) | Neither is loaded at runtime. Maps only help devtools on prod | **exclude**: post-install `find .../node_modules \( -name '*.map' -o -name '*.d.ts' \) -delete` in `build-os.sh` after line 528 (dev may keep the maps) | Low | session-server, Studio and Office start; `just qualify-app` for a few apps |
| | **Subtotal, high confidence** | **~1,000 MiB** (release) / **~1,240 MiB** (dev, with R6) | | | | | |

### 2.2 Product decisions (larger trade-offs)

| # | Item | Size | Source | Evidence | Recommendation | Risk | Verify after |
|---|---|---|---|---|---|---|---|
| D1 | `/usr/share/locale` beyond our UI languages | **213 MiB** (keep set `en*`, `es*`, `ar`, `hi`, `ta` = 21 MiB of 244) | every package | The UI languages are en/es/ar/hi/ta (`system-ui-server/src/client/i18n/`); our UI is web, so the gettext catalogues mainly affect GTK dialogs, CUPS, polkit text and CLI messages | **exclude** other `/usr/share/locale/*` in a post-install prune. Make the keep-list a single source shared with the i18n language list | Med: a user who sets a non-listed system locale gets English from GTK/CLI parts | Settings → language switch for each of the 5 languages; the polkit prompt is translated in `ar`/`hi`/`ta` |
| D2 | Noto **Serif** CJK (7 weights) | **174 MiB** | `noto-fonts-cjk` (`mkosi.conf:226`) | CJK isn't a UI language; Sans CJK remains for browser fallback. Sans CJK in weights other than Regular and Bold is another 87 MiB if trimmed | **exclude** `NotoSerifCJK-*`; optionally Sans CJK except Regular and Bold | Med: serif CJK web pages fall back to sans (still readable); lighter weights get synthesised | Browser renders a zh/ja/ko test page; `fc-match serif:lang=ja` |
| D3 | **Compress the release EROFS root** (e.g. `Compression=lz4` in `release/mkosi.repart/10-root.conf`) | **−1,896 MiB** measured: the 0.2.0 tree packs to 5,400 MiB uncompressed (matching the real partition) and 3,504 MiB with `mkfs.erofs -zlz4` (default cluster size); lz4hc/lzma would be smaller and slower | release repart | Root is currently stored uncompressed | Decide together with the delta-update design (`delta-upgrade-pipeline.md`); desync chunk reuse across releases gets worse when files are compressed | Med: CPU cost on reads (lz4 is cheap); delta-update efficiency | Boot time (`just check-boot-budget`), desync delta size between two builds |
| D4 | ClamAV signature baseline `/usr/share/appmage/security/signatures` | 108 MiB | `build-os.sh:220-223` | Earlier decisions kept it for the offline seed. `main.cvd` (85 MiB) is duplicated into `/var` by freshclam after the first update | **keep** for now; option: ship only `daily`/`bytecode` and seed `main` on first network | Med: no offline AV until the first download | — |

### 2.3 Measured and kept (the standard set)

| Item | Size | Why it stays |
|---|---|---|
| `/usr/lib/firmware` (rest, `.zst`) | ~470 MiB | Real hardware breadth. nouveau requests **both** GSP 535 and 570 (`modinfo -F firmware nouveau`), so neither can be pruned. iwlwifi has many API versions but gives a small win for a real risk |
| `/usr/lib/modules/7.3.6-arch1-2` | 159 MiB | kernel |
| `libLLVM` (165), `libgallium` (53), Vulkan ICDs | ~300 MiB | Mesa (radeonsi/llvmpipe), required |
| WebKitGTK + JSC | 128 MiB | the shell |
| `bun-avx2` + `bun-baseline` | 205 MiB | Both are needed: baseline is for Atom/Goldmont CPUs without AVX2 (`build-os.sh:225-236`). A future single-binary option needs upstream support |
| `llama` runtime | 101 MiB | local AI engine (`build-os.sh:238-244`) |
| `appmage-wakeword-server` (28), `local-speech-server` (28) | 57 MiB | The two binaries are different (compared with `cmp`). They could be merged later, but that is outside this audit |
| rclone (105), restic (48), the old VPN client (42), incus (30+77 incusd), podman (45) | ~350 MiB | Required features (cloud, backup, mesh, Machines, containers) |
| Noto (non-CJK, 119), Noto Sans CJK, emoji, DejaVu, Liberation, JetBrains Mono, Nerd symbols | ~250 MiB | UI and browser fallback; covers Latin, Arabic, Devanagari and Tamil |
| Python 3.14 + `__pycache__` (44) | 114 MiB | dbus, installer and storage servers. The pycache must stay because `/usr` is read-only |
| `/usr/share/i18n` (17), `/usr/lib/locale` (4) | 21 MiB | small; keeps `localedef` possible |
| Orca / speech-dispatcher / brltty | ~115 MiB | accessibility |

### 2.4 Expected result

| | Release | Dev |
|---|---|---|
| Today (0.2.0 build) | 5,647 MiB | ~5,880 MiB (6 GiB slot, 118 MiB free) |
| + queued growth (§1) | +220 | +240 |
| − high-confidence items (§2.1) | −1,000 | −1,240 |
| **After §2.1** | **~4,870 MiB (79% of the 6 GiB slot B)** | **~4,880 MiB (~1.1 GiB free)** |
| − D1 locales, D2 serif CJK (decision) | −387 | −387 |
| **After §2.1 + D1 + D2** | **~4,480 MiB (73%)** | **~4,490 MiB (~1.5 GiB free)** |

EROFS compression (D3) applies to the release partition only, on top of these
numbers. With lz4, the 0.2.0 tree packs to about 65% of its uncompressed size
(3,504 of 5,400 MiB). After §2.1 that puts the release partition at roughly
3.2 GiB. The dev root is ext4 and is not affected.

## 3. Missing from the image definition

What the dev machines use today that a fresh build of the current tree would
**not** reproduce. Method:

- `pacman -Qq/-Qqe/-Qi/-Ql` and `du -ab -x /usr /etc /opt` on the `default` VM, the test laptop and the remote test VM (read-only, `nice`/`ionice -c3`).
- Diffed against the extracted 0.2.0 release root.
- Every difference traced to `mkosi.conf`, `mkosi.extra/`, `scripts/build-os.sh` or `scripts/install-user-session-server.sh` in the current tree.

User data and per-machine state are excluded:

- the old VPN client and sshd enablement, `default.target`, `serial-getty@ttyS0`
- the `50-device-channel-dev-tickets.conf` test drop-in on `default`

| # | Item | Where used | Evidence | Proposed fix | Risk |
|---|---|---|---|---|---|
| M1 | **Hand-pruned docs** (`/usr/share/doc`, `man`, `include`, `gir-1.0`, `info`, about 500 MiB) | all 3 machines | The dev raw image has them (`debugfs ls`); the machines show 1-3 MiB each; no script in the repo deletes them | §2.1 R4, R5 and R6 (base `RemoveFiles=` + doc prune) | **High if not fixed**: the next dev build has no room |
| M2 | **WhatsApp bridge dependencies** (`@whiskeysockets/baileys`, `qrcode`, `pino`; 52 MiB node_modules) | test laptop, remote test VM (deployed by `just sync`'s `copy_tree`, `sync-all.sh:675`); absent on `default` and in the image | `install-user-session-server.sh:72` rsyncs the bridge with `--exclude node_modules`, and `build-os.sh:525` installs production deps only for `system-ui-server` and `user-session-server`. `bridge-server.js:214` imports baileys dynamically, so a fresh image can't link WhatsApp. The bridge has no `bun.lock` (only `package-lock.json`). Also, `appmage-whatsapp@.service` uses `ExecStart=/usr/bin/node`, which does not exist in the image (the manager spawns it with bun instead) | Commit a `bun.lock` for `whatsapp-bridge` and add it to the `build-os.sh:525` loop. Fix the unit's ExecStart to `/usr/bin/bun` or delete the unused unit | Med: +52 MiB; Unified Chat WhatsApp is broken on clean images until fixed |
| M3 | **WebKitGTK candidate** `webkitgtk-6.0 2.54.3-1.5` (test laptop) / `-1.4` (remote test VM) + `appmage-librice 0.4.3-2` | test laptop, remote test VM, installed 2026-12-13 by the WebKit workflow (WEBKIT-WEBRTC) | Intentionally out of image. **But** `.runtime/custom-packages/` currently holds `webkitgtk-6.0-2.54.3-1.4` + `appmage-librice`, and `mkosi.conf` `PackageDirectories=.runtime/custom-packages` prefers it, so **the next image build would silently ship the 1.4 candidate** | Decide before the next build: either promote it deliberately (and record it in `webkitgtk-6.0/README.md`) or move the files out of `.runtime/custom-packages` for the build | **High** (unreviewed WebKit in the image) |
| M4 | `appmage-meshd` binary, `appmage-meshd.service` + enable link | `default` only (mesh spike / `scripts/just/mesh-bench.sh`) | Not owned by any package; not in `build-os.sh` or `mkosi.extra` | Intentional per-machine experiment. Add it to the build only when the mesh spike is accepted | Low |
| M5 | Orca stack, tesseract, socat, erofs-utils | `default` (orca, tesseract installed by hand; tesseract files are not even pacman-owned), all machines (erofs-utils) | All are now declared (`mkosi.conf:236-241, 371, 375`) | Nothing to add; it is counted as queued growth in §1 | Low |
| M6 | Wayfire plugins `libappmage-capture.so`, `libappmage-a11y.so`; user units `appmage-browser`, `appmage-clipboard-history`, `appmage-file-index` (+ wants links), `oom-protect` drop-ins, `greetd` token-order drop-in; `/usr/lib/appmage/wakeword/libtensorflowlite_c.so` | all 3 | Not in the 0.2.0 image, but all are in the current build path (`install-user-session-server.sh:79-84`, `mkosi.extra/...`, tracked in git) | Nothing to add | Low |
| M7 | `just sync` allowlist vs build path | — | Every target written by `scripts/sync-all.sh` is produced by `mkosi.extra`, `build-os.sh` or `install-user-session-server.sh`. Those that aren't (`appmage-framework-desktop`, `appmage-autostart.py`, `appmage-live-installer.service`, `appmage-incus-socket-monitor`, `sudoers.d/zz-*`, `appmage-gateway.service`, `appmage-app-host@`) are only **removals** of obsolete files (`sync-all.sh:760, 969, 1115`) | Nothing to add | — |
| M8 | Kernel, firmware, sysexts | all 3 | Same kernel `7.3.6-arch1-2` and identical firmware tree on all machines and in the image; `/var/lib/extensions` is empty everywhere | Nothing to add | — |
| M9 | **Backup binaries left in `/usr`** (`shell.bak-*`, `shell.prev*`, `appmage-streamd.pre-*`, `libappmage-remote.so.pre-ws`/`.ws-preview`, a unit `.bak`) | `default` 31 MiB (63 files), test laptop 29 MiB (57), remote test VM 12 MiB (52) | Manual live-debug leftovers; not owned, not from the build | Not for the image. Clean them on the machines under a sync reservation, and make future manual backups go to `/var/tmp` rather than `/usr/bin` | Low; frees 12-31 MiB per machine now |
| M10 | Dangling `/usr/share/factory/etc/systemd/system/multi-user.target.wants/home-appmage-.config.mount` | all 3 (dev image, 2026-12-01) | It points at a unit that no longer exists | Confirm it is gone in the next build | Very low |

## 4. Guard: build-time size budget

`scripts/check-image-size-budget.sh` already exists (called from
`build-os.sh:567`), but it has these gaps:

1. It runs **after** the image is sealed, so a full dev slot is only reported, not prevented.
2. For dev it only **warns**.
3. It prints one number, with no per-directory report, so growth is invisible until it overflows.
4. It uses `sudo losetup`/`mount`, against the privilege rule in AGENTS.md.
5. 90% of 6 GiB still let the release reach 88%.

Proposal:

1. **Committed budget file** `mkosi.size-budget.json`:
   - total root caps per profile (e.g. release ≤ 5.0 GiB, dev ≤ 5.3 GiB);
   - per-directory caps for the volatile trees: `/usr/share/appmage`, `/usr/share/appmage/web-runtime/apps/*/node_modules`, `/usr/lib/appmage`, `/usr/lib/firmware`, `/usr/share/fonts`, `/usr/share/locale`, `/usr/share/doc`, `/usr/bin`, `/usr/lib/incus`.
2. **Pre-seal check** in a `mkosi.finalize` script. It sees the complete root before repart writes partitions, with no loop devices and no sudo.
   - It writes `.runtime/build-manifests/<profile>-size-report.json`: the top 40 directories at depth 3, plus every file over 20 MiB with its owning package from the pacman database before `CleanPackageMetadata`.
   - It compares the report with the budget and with the previous build's report.
   - It **fails the build for both profiles** when a cap is exceeded, printing the directories that grew the most.
3. **Post-build check without sudo**, replacing the loop mount:
   - Partition offsets come from `sfdisk -J`.
   - Release: EROFS size from `dump.erofs -s`, compared with slot B.
   - Dev: ext4 free blocks from `debugfs -R stats "<img>?offset=…"`, with a hard minimum of 1 GiB free.
4. `just image-size-report <raw>`: the same report for any built image, extracted read-only with `fsck.erofs --extract` or `debugfs rdump`. It also makes the investigation repeatable.
5. Every `RemoveFiles=` line and prune step carries a one-line reason comment, so each removal is explained.

Verification for the guard:

- Lower a cap in a scratch budget copy and confirm the build fails before repart with a readable report.
- Restore the cap and confirm the build passes and the post-build check reports the slot percentage.

## 5. Suggested order

1. Decide M3 (WebKit candidate in `.runtime/custom-packages`) before **any** build.
2. Land R3, R5, R6, R7, R8 and R9 (pure `RemoveFiles=` lines in `mkosi.conf`), plus R2, R4 and R10 (build script prunes).
3. Land R1 (`package.json`/lockfile) with an Office qualification run.
4. Fix M2 (WhatsApp bridge deps).
5. Add the guard (§4).
6. Decide D1, D2 and D3; then rebuild dev and check `df /` and the size report against §2.4.

Track this with the earlier image-size investigation rather than opening
a parallel task.

## Measurement note

- Release figures come from the 0.2.0 release root partition, carved from `dist/release/appmageos-release_0.2.0.raw` and extracted with `fsck.erofs --extract` (5,647 MiB).
- The EROFS compression test ran `mkfs.erofs` on that extracted tree in the scratch area; no image was built.
- The image root also ships `/AGENTS.md` (714 bytes); that is intentional and was not counted.
- Machine figures come from `just run --instance <n> -- …` read-only commands on 2026-12-13, run while the instances were reserved by other agents for tests. Only read-only, low-priority (`nice`, `ionice -c3`) commands were used.
