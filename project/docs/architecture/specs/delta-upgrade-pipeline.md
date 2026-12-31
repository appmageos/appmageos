---
title: Delta Upgrade Pipeline
description: How AppMageOS ships OS upgrades as small, resumable, verifiable deltas instead of full-image redownloads, using systemd-sysupdate against our erofs/UKI/GPT/dm-verity architecture.
guide: architecture
version: 0.2.0
last_updated: 2026-12-29
maturity: preview
document_stage: draft
---

# Delta Upgrade Pipeline

**Status:** architecture FROZEN 2026-09-07 (external review round-trip,
see "Frozen decisions" below) -- release-profile-only. Implementation in
progress. Original design written the night of 2026-09-06 during
real-hardware bring-up; §4/§6/§8 below were
corrected the following day after a design review surfaced a real,
previously-hit blocker (see "Frozen decisions" §2) and two real bugs in
the original signing plan (§3, §5 below). Historical sections below
that predate the review are kept for context but §4/§6/§8 supersede
them where they conflict.

## Frozen decisions (2026-09-07, do not redesign without demonstrated incompatibility)

1. **Insyde NVRAM remediation** is triggered only when: AppMageOS
   boot registration was previously completed, the boot files still
   exist on disk, but the AppMageOS NVRAM entry is now missing. Vendor/
   firmware detection (DMI vendor + Insyde) only *selects which
   remediation instructions to show* (the vendor's own documented "Select an
   UEFI File as Trusted for Executing" firmware feature), never a
   blanket "this vendor is broken" flag -- a healthy machine of that vendor must
   never be falsely flagged.
2. **A/B root selection is purely hash-derived, no GPT priority/tries
   attributes.** `systemd-repart`'s `Verity=data`/`Verity=hash` +
   `VerityMatchKey=` pairs a root partition with its verity partition
   *at build time only*, deriving the root partition's PARTUUID from
   the first 128 bits of the resulting root hash and the verity
   partition's PARTUUID from the last 128 bits -- do not set explicit
   `UUID=` in the repart config, let repart derive them. At *runtime*,
   `VerityMatchKey=` plays no role at all: the UKI's own signed
   `roothash=` kernel-cmdline parameter is the sole root-slot selector.
   `systemd-veritysetup-generator` derives both PARTUUIDs from the two
   halves of that hash and constructs `/dev/mapper/root`, which
   `systemd-fstab-generator` then mounts as `/sysroot` -- no `root=`
   parameter needed or wanted alongside `roothash=` (mkosi's own UKI
   assembly already knows this). Physical partition slots are treated
   as **reusable capacity**, not permanent "A"/"B" identities --
   `systemd-sysupdate`'s `_empty` label marks a slot as available for
   reuse rather than deleting/repartitioning it each cycle.
   **This is what resolves the specific blocker documented in
   `mkosi.profiles/release/mkosi.repart/10-root.conf`**: that earlier
   attempt had two identically-`Type=root` partitions with no verity
   pairing at all, so `sysroot.mount` genuinely was ambiguous. Once
   every root partition is verity-paired and uniquely hash-identified,
   and the currently-booted UKI's `roothash=` names exactly one pair,
   there is no ambiguity left to resolve via GPT attribute bits.
   Do **not** transplant ChromeOS's GPT `priority`/`tries-left` bit
   scheme here -- that's a different vendor's verified-boot firmware
   mechanism, not part of the Discoverable Partitions Spec, and would
   introduce exactly the second, independently-drifting state machine
   this design specifically avoids.
3. **Single rollback counter, attached to the UKI only**, via
   `systemd-boot`'s own boot-counting filename convention
   (`AppMageOS-<version>+<tries-left>-<tries-done>.efi`) and
   `systemd-bless-boot` clearing the counter once our own
   `boot-complete.target` is reached (must require genuine desktop
   readiness -- critical session/desktop stack up -- not merely
   `multi-user.target`). Because root-slot selection is a pure function
   of whichever UKI's `roothash=` is currently active, a UKI fallback
   to an older release automatically selects that release's
   corresponding root+verity pair -- there is no separate root-partition
   counter to keep in sync, and thus no way for the two to drift. The
   only way UKI and root/verity could ever mismatch is a release
   pipeline bug (publishing a UKI whose embedded `roothash=` doesn't
   match the root/verity artifacts shipped in the same release) --
   guard this with a release CI gate (see §8.1), not runtime logic.
4. **Do not use `.roothash.p7s`.** The root hash is already embedded in
   the Secure-Boot-signed UKI and inherits trust from that signature.
   `systemd-sysupdate`'s actual HTTP artifact authentication mechanism
   is `SHA256SUMS` + `SHA256SUMS.gpg` (GPG-signed manifest, every
   downloaded payload checked against its listed SHA-256). `.p7s` is a
   different systemd sidecar-signing mechanism for a scenario we don't
   have (verifying a roothash independent of any UKI); using it here
   would be duplicating trust we already have for free.
5. **Two independent signing key domains, never shared:**
   - **AppMage Update Signing Key** -- signs `SHA256SUMS` only. Answers
     "did AppMage publish these update artifacts?"
   - **AppMage Secure Boot EFI Key** -- signs `EFI/systemd/
     systemd-bootx64.efi`, any AppMage-owned `EFI/BOOT/BOOTX64.EFI`
     fallback copy, and every AppMageOS UKI. Answers "is firmware
     allowed to execute this EFI executable?" **systemd-boot itself
     must be signed, not just the UKI** -- firmware executes
     `systemd-bootx64.efi` *before* the UKI, so an unsigned loader
     breaks the Secure Boot chain regardless of UKI signing.
   Different compromise domains, different rotation requirements --
   never reuse one private key for both.
6. **Secure Boot enrollment must explicitly add the AppMage certificate**,
   not assume `sbctl enroll-keys --microsoft` does it (that flag only
   handles Microsoft's own certificates, preserving Windows'
   verification -- correct and still required, but insufficient alone).
   Use `sbctl`'s custom-certificate enrollment path (`--custom` /
   equivalent) for our own key, in addition to `--microsoft`, so the
   firmware's `db` ends up trusting Microsoft + AppMage together. Do not
   have AppMage take over `PK`/`KEK` on arbitrary consumer PCs during
   the technical preview -- bad enrollment can render a device
   unbootable, and this isn't a mistake to make at scale before we've
   validated the flow thoroughly.
7. **Defer `desync` completely for the first release of this.** Use
   `systemd-sysupdate`'s native HTTPS transport + its own
   `SHA256SUMS`/`SHA256SUMS.gpg` verification path. Fronting it with
   `desync` would mean reconstructing artifacts locally and feeding
   them to sysupdate as local `regular-file` sources -- which do **not**
   receive sysupdate's own HTTP authentication/integrity verification,
   meaning we'd have to reimplement that security boundary ourselves.
   Not worth the risk until bandwidth savings actually justify it.
8. **`/var` forward-compatibility rule for this release**: persistent
   schema changes must remain backward-compatible with the immediately
   previous release -- additive fields/tables/optional keys only, old
   readers tolerate unknown data, new readers tolerate missing data. No
   destructive migrations (they'd make rollback unsafe -- the whole
   point of A/B is that rolling back root must not corrupt or lose
   `/var`). A full versioned-migration framework is explicitly deferred
   past this release.
9. **`EFI/BOOT/BOOTX64.EFI` ownership policy** (Debian's own approach):
   absent → install our fallback there; already ours → update it;
   foreign (as on every machine we've tested against real Windows so
   far) → preserve completely, never touch it.
10. **Never**: modify Windows Boot Manager's NVRAM entry, modify
    Windows' BCD to chainload anything, modify Microsoft's own EFI
    files, write vendor-private NVRAM variables (e.g. Insyde's
    undocumented `PhysicalBootOrder`), or delete Windows' boot entry as
    a workaround. (Exception, already done and unrelated to any of the
    above: repairing BCD damage our *own* installer's shrink code
    caused via a since-fixed partition-GUID bug -- that's fixing our
    own damage to Windows' own reference to its own partition, not
    chainloading or repointing anything.)
11. **Amended 2026-09-07 (was "release-profile only" -- narrowed to
    "verity + signing are release-profile only"):** A/B root slots and
    `systemd-sysupdate`'s staging/boot-counting/`systemd-bless-boot`
    orchestration are now **shared** between dev and release, to avoid
    split-brain between the two profiles never exercising the same
    update machinery day to day. Only what genuinely *cannot* be shared
    stays release-only:
    - **dm-verity itself** (`Verity=data`/`Verity=hash` +
      `VerityMatchKey=` in the repart config, and the resulting
      hash-derived PARTUUIDs) -- a writable root can't be verity-sealed
      by definition, so dev never gets this, full stop.
    - **The two signing keys and Secure Boot enrollment** -- no reason
      for dev to need either.
    - **Root-slot selection at boot is therefore mechanically
      different between the two profiles**, as a direct, unavoidable
      consequence of the verity difference above, not a design choice:
      release selects the active root purely by the currently-booted
      UKI's embedded `roothash=` (no ambiguity possible, see item #2);
      dev has no hash to select by, so it uses an explicit
      `root=PARTUUID=<active-slot>` on its own UKI's cmdline instead,
      updated by whatever tool performs the slot switch. This one
      difference is intentionally isolated to the release profile's
      repart config and boot-selection wiring -- everything else
      (partition creation, sysupdate transfer definitions, boot
      counting, bless-boot, the installer's own A/B provisioning code)
      is common code, not duplicated per-profile.
    `just write`/`just sync` are unaffected either way -- they patch
    whatever is currently mounted as `/`, regardless of how many root
    slots exist on disk or how the active one was selected.
    Installer code must also never let a dev install silently overwrite
    a release install's already-signed `systemd-bootx64.efi` with an
    unsigned one on a shared ESP -- know what you're replacing before
    replacing it.

Implementation order: (A) installer/GPT layout + boot infrastructure,
(B) sysupdate A/B root+verity staging + automatic rollback, (C) update
manifest signing/verification, (D) Secure Boot signing + enrollment UX,
(E) diagnostics/tests including the abbreviated-vs-full-device-path
cold-boot NVRAM test on the Insyde test laptop. Do not redesign these areas mid-
implementation unless an actual systemd/tooling incompatibility is
demonstrated -- stop at that specific issue and report the exact
constraint and evidence rather than introducing a silent workaround.

## 1. Why this is the right moment to design this

Tonight's real-hardware work exercised the install path end to end twice
(erase-install on the desktop, coexist-install on an Insyde test laptop, the latter
needing a new XBOOTLDR partition). Both machines are now
real, persistent AppMageOS installs, not throwaway live sessions. The
question that naturally follows "we can install it" is "how do these two
machines ever get a newer AppMageOS without us manually re-flashing a
pendrive again" -- that's this document.

## 2. What we already have that this can build on directly

This is not a greenfield problem. Tonight's fixes (and the existing
architecture before tonight) already put AppMageOS very close to what
upgrade tooling wants:

- **Root is already an immutable, read-only erofs image** (`root-x86-64`,
  GPT type `4f68bce3-e8cd-4db1-96e7-fbcaf984b709`), not a live mutable
  filesystem apt/pacman writes into in place. There is no "in-place
  package upgrade" model to preserve or migrate away from -- the whole
  root is already meant to be replaced wholesale, which is exactly the
  precondition every image-based update system (OSTree, sysupdate, A/B
  Android-style updates) requires.
- **`/var` is already a separate, persistent partition** (GPT type
  `4d21b016-b534-45c2-a9fb-5c16e091fd2d`), untouched by root replacement.
  State (installed AI settings, user accounts via systemd-homed, Incus
  VMs, containers, browser profiles) already lives somewhere an OS
  upgrade wouldn't need to touch.
- **Boot is already systemd-boot + UKI**, with Boot Loader Specification
  "type 2" auto-discovery (any `.efi` dropped into `/EFI/Linux/` on the
  ESP or an XBOOTLDR partition is found and listed automatically, newest
  by version sort). `bootctl status` already reports "Boot counting"
  and "One-shot entry control" as loader features -- systemd-boot
  already has the primitives an A/B rollback scheme needs, we're just
  not using them yet.
- **We already use the Discoverable Partitions Specification** for
  root/var/xbootldr (GPT type GUID alone is enough for
  `systemd-gpt-auto-generator` to mount things correctly, confirmed
  live tonight for the new XBOOTLDR partition -- zero fstab entries
  anywhere). Sysupdate's whole A/B model is *also* GPT-attribute-based
  on the same partition table. This is the same mechanism, not a
  parallel one to reconcile.
- **`mkosi.version` is already the single source of truth for the
  version string**, stamped into `/etc/os-release` at build time
  (`scripts/build-os.sh`) -- exactly the version identifier an update
  tool needs to compare against.
- **OSPortal is already the canonical external distribution point**
  for release/subsystem artifacts (see `osportal-url-resolution.md`,
  `release-build-provenance-and-development-isolation.md`) -- there is
  already exactly one function every component calls to find it
  (`OSSupernet.getPortalUrl()`). An update server is not a new concept
  to introduce, it's a new *use* of an existing one.

The practical implication: this is not "design an update system from
scratch." It's "wire up two purpose-built, already-mature systemd
components (`systemd-sysupdate` + `casync`) against infrastructure we
already have," in the same spirit as tonight's XBOOTLDR fix -- reach for
the spec-defined, upstream-maintained answer instead of inventing one.

## 3. The two pieces, and why both (not just one)

### systemd-sysupdate -- the A/B slot manager

- Owns the *decision and activation* layer: "is there a newer version
  available, stage it into the inactive slot, verify it, atomically
  flip GPT attributes to make it the new active slot on next boot."
- Works natively against GPT partitions (exactly our root-x86-64 /
  xbootldr layout) AND against loose files in a directory (exactly our
  UKI-on-XBOOTLDR layout) -- both resource types we already have, via
  one tool, driven by small declarative `.conf` "transfer definition"
  files (one per resource: root partition, UKI).
- Treats a whole update as one transaction: every resource's transfer
  must succeed before *any* GPT attribute gets flipped. No
  half-updated system is reachable from a failed update -- it's exactly
  the same "either everything lands or nothing does" property tonight's
  atomic-sgdisk fix (commit `6b47e80`) established for partition writes,
  applied one level up.
- systemd-boot already understands the resulting boot-counting/rollback
  primitives (`tries-left` in the UKI filename, `bootctl
  set-oneshot`/`set-sysfail`) -- a new slot that fails to reach a
  healthy boot automatically falls back to the previous one on its own,
  no custom rollback logic for us to write.
- The other half is ours: systemd-boot does not remember an entry that it
  started through `set-oneshot`, so `default @saved` would start the
  previous release again at the next plain start. After its first good
  boot the new release writes `LoaderEntryLastBooted` itself
  (`mark_boot_result` -> `appmage_disk_protection.remember_started_entry`).
  It runs in the new release, so updates staged by 0.3.0 are covered. An
  entry picked in the boot menu later is remembered as before.
  When the firmware refuses the write, the update still counts as installed
  and the note `startEntryPending` stays in the transaction: the update
  engine tries again while that release runs, after 1 minute, then at
  growing waits of up to an hour, and at each later start of it, until the
  write succeeds. Later updates are not held up, and the person sees no
  message.

### casync -- the efficient transport underneath it

- sysupdate decides *what* needs fetching; casync is what actually
  fetches it *efficiently*. Naive "redownload the whole 6GB+ erofs image
  every update" is the one thing this entire design exists to avoid.
- casync chunks a data stream with content-defined (rolling-hash)
  boundaries -- NOT fixed-size or file-boundary chunks. This is the
  detail that actually matters for us: erofs images from consecutive
  AppMageOS builds share the overwhelming majority of their bytes
  (unchanged packages, unchanged assets), and content-defined chunking
  means a small change early in the image doesn't shift every
  subsequent chunk's boundary and force a full re-chunk -- exactly the
  failure mode that would make a naive fixed-block diff scheme
  (rsync-style) far less effective across image rebuilds.
- The receiving machine only ever downloads chunks it doesn't already
  have (by content hash) from its *currently installed* image -- not
  just "diffed against the previous release," but diffed against
  whatever chunks already happen to exist locally, which also lets
  multiple machines on the same LAN or multiple slots on the same
  machine share cached chunks for free.
- casync is explicitly designed to pair with sysupdate for this exact
  purpose (both are systemd-project tools, built for each other) --
  this is not us gluing together two unrelated projects. (Note:
  systemd itself doesn't actually hard-wire casync as sysupdate's one
  blessed backend -- it's moving toward pluggable backends generally.
  Doesn't change anything below; see the tool-choice correction after
  this section.)

**Tool choice, corrected after further research: `desync`, not
`casync` itself.** `desync` is a Go reimplementation of casync -- not
a competing design, a from-scratch rewrite of the exact same
content-defined chunking format (same index files, chunk stores,
archives; genuinely interoperable, not "pick one"). Three concrete
reasons it's the better fit for us specifically, same architecture
throughout this document either way:
- **Native S3/GCS support.** casync only does local/HTTP; desync talks
  to S3 directly. We already decided OSPortal's chunk-store hosting
  should be object storage (section 3, "server-side storage") --
  desync matches that decision exactly instead of needing an HTTP
  shim bolted in front of a bucket.
- **Speed**: parallel chunking, byte-identical output to casync, up to
  10x faster.
- **Deployment**: a single static Go binary, no C toolchain dependency
  wherever chunking runs in CI.
- Precedent: RAUC (a real, established embedded OTA update framework)
  already supports desync as an alternative to casync in production --
  this isn't an unproven substitution.
Everywhere else in this document that says "casync" describes the
*architecture* (content-defined chunking paired with sysupdate), which
desync implements identically -- read those as "casync-format chunking
via desync" going forward, not a document-wide find/replace.

**Server-side storage: object storage, not disk.** A/B's disk-space
cost lives entirely on the client's local disk (root has to physically
be on the device it boots from -- no way around that for either slot).
That is a completely separate concern from where OSPortal itself hosts
casync chunk stores, which is just content-addressable blob storage --
a natural, zero-downside fit for an S3-compatible object store rather
than disk on a cloud instance. casync doesn't care whether its remote
store is a plain HTTP server in front of a local disk or one in front
of an object bucket; this was already implicitly compatible with the
design, just worth stating explicitly so it's a real decision (use
object storage for the OSPortal-side chunk store) rather than an
accident of whatever the release host happens to have mounted.

**Rejected alternative: OSTree/rpm-ostree.** OSTree's git-like
content-addressable object store versions individual *files*, which is
the right model for a distro built around a mutable, file-level package
manager transitioning to image-based delivery (Fedora Silverblue's own
history). AppMageOS never had that problem -- root has been a single
erofs blob from day one, there's no per-file package boundary to
preserve meaning for. Adopting OSTree would mean restructuring our
already-correct erofs-image model to fit a tool solving a problem we
don't have, and OSTree's per-file HTTP delivery is explicitly worse for
CDN-style distribution than casync's chunked stream (per the research
above) for exactly our "distribute whole immutable images" shape.

## 4. What actually needs to change on our side

1. **Provision two root-x86-64-shaped slots at install time, not one.**
   Every install (erase or coexist) currently creates exactly one root
   partition sized to the current image. Needs to become two
   same-sized slots (A/B) from the start -- `execute_erase_install`/
   `execute_coexist_install` in `appmage-installerd.py` are the two call
   sites, same pattern as tonight's XBOOTLDR addition. **Only the
   partition-table entry for slot B needs to exist at install time --
   it stays empty (no data copy, no install-time cost) until the first
   real update actually writes to it.** Creating an empty GPT entry is
   effectively free; the reason to create it at install time at all
   (rather than "just add it later, when the first update needs it")
   is that adding a partition to an already-relying-on-it disk is a
   repartition operation with the exact real risk tonight's Insyde laptop
   failure and earlier GPT-recovery work both demonstrated -- doing it
   once, during the repartitioning work the installer is already doing
   anyway, avoids introducing a second risky moment down the line
   rather than avoiding it.
   Slot sizing should NOT be an exact fit to today's root image
   (currently ~5.8GiB) -- provision real headroom (1.5-2x, so roughly
   9-12GiB per slot) so several releases' worth of incremental root
   growth land inside the existing slots without ever needing another
   repartition. This is the same "always leave growth room" principle
   `run-vm.sh`'s own `DISK_HEADROOM` already uses elsewhere in this
   codebase, not a new idea. When root growth eventually exceeds even
   that headroom (a real, unavoidable limitation of any fixed-size A/B
   scheme, not something architecture can fully avoid -- Android/
   ChromeOS hit the same wall and handle it the same way), the correct
   behavior is a clear "this update needs more space than your
   installed slots have -- reinstall required" error, never a silent
   failed write.
2. **XBOOTLDR (already added tonight) holds multiple UKI versions, not
   just one.** This already works today for exactly this reason --
   BLS auto-discovery finds every `.efi` there and boots the newest by
   version sort. Update tooling just needs a retention policy (keep N
   most recent + always the currently-booted one) so it doesn't grow
   unbounded; sysupdate has this built in.
3. **`/var` needs a real compatibility contract, not just "leave it
   alone."** Root gets replaced wholesale; `/var` (accounts, AI
   settings, container/VM state, browser profiles) does not. This means
   every schema `/var` holds that root-side code reads (settings JSON
   versions, database schemas, etc.) needs an explicit forward-
   compatibility story -- old `/var` data must keep working when a
   newer root boots against it. This is a real design question this
   doc does NOT resolve yet; needs its own follow-up analysis before
   implementation, since it's the one place "atomic root swap" doesn't
   automatically make everything safe.
4. **A build-side artifact pipeline**: mkosi needs to produce, per
   release, both the versioned erofs root image (already does) AND a
   casync-chunked/indexed form of it (`.caibx`/chunk store, in casync's
   own terminology) published to OSPortal, plus small `.conf` transfer-
   definition files describing where to find root and UKI updates. This
   is new build tooling, not a change to the image itself.
5. **A client-side trigger + policy.** Something needs to decide *when*
   to check OSPortal for updates and whether to auto-apply or prompt --
   this is genuinely new product surface (a settings panel, a
   background timer unit) layered on top of `systemd-sysupdate` doing
   the actual mechanical work. Kept deliberately out of scope for this
   design pass; the mechanism underneath needs to be right first.

## 5. What tomorrow's implementation pass should tackle, in order

1. Prototype the two-slot root partition layout on ONE already-installed
   real machine (the desktop, since its disk is simpler/fully AppMageOS-
   owned) -- confirm `systemd-sysupdate` can actually see and manage
   GPT-attribute-based A/B root slots against our real erofs images,
   before touching the installer's partition-creation code at all.
2. Get one real, manual end-to-end update working by hand (build a new
   image, casync-chunk it, serve it locally, point sysupdate's transfer
   config at it, let it stage+activate+reboot) BEFORE wiring any of it
   into the installer or a background service. Same "prove it manually
   first" discipline that made tonight's XBOOTLDR fix and GPT recovery
   trustworthy rather than guessed.
3. Only then: update `appmage-installerd.py`'s partition-creation code
   to provision the second slot at install time, and design the actual
   `/var` compatibility contract (item 4.3 above) before shipping this
   to either real machine.

## 5.5 Minimum disk size, grounded in real measured numbers

Not invented -- pulled from what's actually measured elsewhere in this
repo (`var-partition-sizing.md`, the current dev build's real root
image size, tonight's own `COEXIST_MIN_VAR_BYTES`/`COEXIST_XBOOTLDR_BYTES`):

| Component | Today (single root) | With A/B |
|---|---|---|
| Root image (measured, current dev build) | ~5.8GiB x1 | ~5.8GiB x2 (+ headroom, see 4.1) |
| `/var`, whole-disk install (`var-partition-sizing.md`'s hard-won floor) | 30GiB | 30GiB, unchanged -- not duplicated |
| `/var`, coexist install (`COEXIST_MIN_VAR_BYTES`) | 4GiB | 4GiB, unchanged |
| ESP | ~150MiB (own) or reused (coexist) | unchanged -- never duplicated |
| XBOOTLDR (`COEXIST_XBOOTLDR_BYTES`, added tonight) | 1GiB | 1GiB, needs to hold 2+ UKI generations |
| **Whole-disk install floor** | ~36GiB | **~45GiB** |
| **Coexist install floor** (`root+MIN_VAR+XBOOTLDR`) | ~11GiB | **~17GiB** |

### 5.5.1 Are these numbers actually reasonable? A real competitive check.

Researched 10 real immutable/atomic operating systems' own published or
measured sizes (2026-09-06) rather than asserting the numbers above are
fine in a vacuum:

| OS | Architecture | OS payload size | Total min/recommended disk |
|---|---|---|---|
| **AppMageOS (ours, with A/B)** | erofs root, A/B | ~5.8GiB | ~45GiB (whole-disk) / ~17GiB (coexist) |
| VanillaOS | ABRoot (explicit A/B -- closest analog) | ~1.8GiB ISO | **50GiB required** for ABRoot |
| Fedora Silverblue/Kinoite | OSTree, atomic | ~4.7GiB (proxy) | 20GiB min, **60GiB+ recommended** |
| openSUSE MicroOS | btrfs snapshots + transactional-update | -- | 10GiB min, **60GiB recommended** |
| Endless OS | OSTree-based | 16GiB+ (full installer) | 32GiB (basic) / **64GiB+ (full)** |
| NixOS | Generations (rollback via history, not A/B) | -- | 15-30GiB desktop, store often 35GiB, **80GiB+** during updates |
| SteamOS 3 (Holo) | A/B + dm-verity (Valve, production) | **~10GiB** (current) | 16GiB+ recommended |
| Android (A/B) | Real A/B, seamless updates | 2-4GiB system.img | +"a couple GiB" reserved for slot B |
| ChromeOS Flex | Single-partition, Google-controlled | **~1.5GiB** | 16GiB device minimum |
| Fedora CoreOS | Container-host only, no desktop | -- | 8GiB min, ~10GiB default |
| Talos/Bottlerocket | Container-host only, no desktop | <100MiB (Talos) / 2GiB (Bottlerocket) | not comparable -- no desktop, no apps |

**Conclusion: not bloated -- if anything, lean.** Our OS payload
(5.8GiB) is smaller than SteamOS's current build (10GiB) and Fedora
CoreOS's minimum (8GiB), despite shipping a full desktop, browser, and
app ecosystem that CoreOS/Talos/Bottlerocket don't carry at all. Our
total A/B-adjusted floor (~45GiB whole-disk) sits at or below every
comparable production A/B/atomic *desktop* system's own stated number
-- VanillaOS explicitly requires 50GiB for the literal same
architecture we're adopting; Silverblue and MicroOS both recommend
60GiB. Only the systems smaller than us (ChromeOS Flex, CoreOS, Talos,
Bottlerocket) aren't real comparisons -- they're headless or
single-purpose, with no desktop environment or general app ecosystem to
carry. Sources: VanillaOS install docs, Fedora Discussion/Magazine,
openSUSE Wiki, Endless OS support docs, NixOS Discourse, Steam
Community release notes, AOSP partitions/A/B docs, ChromeOS Flex
support docs, Fedora CoreOS Discussion, Talos/Bottlerocket docs and
GitHub discussions (all retrieved 2026-09-06).

The coexist number is the one worth surfacing honestly in the installer
UI -- going from ~11GiB to ~17GiB minimum free space directly reduces
how little free space someone can have on their Windows disk and still
get a coexist install, and that's happening specifically so their
install becomes safely rollback-able, not a hidden cost.

## 6. Open questions, not yet answered

- Exact retention policy for old UKI/root slots (how many kept, disk
  space budget) -- needs real numbers once we know actual per-release
  image size and update frequency.
- ~~Whether subsystem packages... go through this same pipeline~~ --
  The 0.3 root includes Android host integration. [Box providers](linux-boxes.md)
  manage the Android guest images and Wine runtime independently of root updates.
  Neither uses the host extension update channel.
- Whether the coexist-install path (sharing a disk with Windows, XBOOTLDR
  now 1GiB) has enough room for multiple UKI generations
  under real update cadence, or whether that size needs revisiting once
  we have real update-frequency data.
- ~~Signing/verification story~~ -- researched 2026-09-06, see section 8.
  The mechanism is now well understood; the one genuinely unresolved
  product decision (self-signed + manual key enrollment vs. Microsoft's
  UEFI CA shim-signing program) is called out explicitly there.

## 8. Release signing

> **Superseded 2026-09-07 by "Frozen decisions" items 4-6 at the top of
> this document.** This section (written 2026-09-06) still describes a
> `.roothash.p7s` sidecar signature and a single signing key -- both
> corrected: no `.roothash.p7s` (trust already flows from the
> Secure-Boot-signed UKI's embedded `roothash=`), and two independent
> signing keys (Update key for `SHA256SUMS`, separate Secure Boot EFI
> key for `systemd-bootx64.efi` + every UKI), not one. Kept below for
> the parts that still hold (pipeline shape, key custody principles,
> the Secure Boot enrollment UX walkthrough) -- read alongside the
> frozen decisions, not instead of them.

Three distinct layers of trust, each with its own signature -- this is
not one signing step, and conflating them is the easiest way to get
this wrong.

1. **UEFI Secure Boot verifies the UKI itself.** The whole `.efi` file
   (kernel + initrd + cmdline + os-release, already bundled together
   the way we build UKIs today) is signed as a standard PE binary via
   `sbsign` (or `ukify`'s own signing integration). Firmware checks
   this signature against keys enrolled in its `db` before running
   anything at all. This is exactly what already defeats the classic
   attack of pulling a disk, editing the initrd, and reinserting it --
   the whole bundle is one signed unit.
2. **The UKI's own (already-signed) cmdline carries the dm-verity root
   hash** -- one hash representing a Merkle tree over the entire erofs
   root partition. Because that hash lives inside the cmdline, and the
   cmdline is inside what layer 1 already verified, it inherits trust
   for free -- no separate signature needed for this value specifically.
   The kernel then enforces block-level integrity of the *entire* root
   filesystem against that hash at runtime; any tampering becomes an
   I/O error immediately, not a silent corruption.
3. **`systemd-sysupdate`'s own convention for update payloads
   specifically**: a 4-file bundle per release -- `image.root.raw`
   (data), `image.root.verity` (the Merkle tree), `image.root.roothash`
   (plain hash text), `image.root.roothash.p7s` (a PKCS#7 signature
   *over the roothash*, using our own release key, separate from
   layer 1's UKI signature). This is what actually matters for
   updates: sysupdate verifies a downloaded candidate's signature
   independently, before ever staging or booting it -- real defense in
   depth, not "reboot into it and hope."

### 8.1 Pipeline integration

- **Build**: `ukify`/mkosi already assembles the UKI and already has
  native dm-verity support (per research above) -- the new steps are
  signing the UKI (`sbsign`), computing the root partition's verity
  tree + roothash (`veritysetup format`), and signing the roothash
  (`openssl cms`/`smime` -> the `.p7s` file).
- **Publish**: all of the above, plus the existing casync chunk store,
  go to OSPortal alongside what's already published today -- no new
  distribution channel, just more files at the existing one.
- **Client**: the base image ships our **public** certificate only
  (obviously never the private key) so `systemd-sysupdate` can verify
  every signature fully offline, with no network trust dependency at
  verification time.

### 8.2 The one real unresolved decision: how our key gets into firmware

Two real options, a genuine product trade-off, not a technical
unknown:

- **Self-signed + manual enrollment**: users run `sbctl enroll-keys`
  (or equivalent) once to add our public key to their firmware's trust
  store. Same approach NixOS and many systemd-boot-based Arch setups
  already use. Zero cost to us, but real friction for anyone who wants
  Secure Boot enabled -- an extra manual step most consumer OS installs
  don't require.
- **Microsoft UEFI CA shim-signing program**: same path Fedora/Ubuntu
  use, so it works out of the box on stock consumer PCs with Secure
  Boot already enabled and no user action -- both real machines
  installed on tonight (the desktop, the Insyde laptop) fall into exactly this
  category. Real cost and process to go through Microsoft's own
  signing program, not something we control the timeline of.

Not deciding this now -- flagging it as the one piece of this whole
design that's a genuine business/product call, not an engineering one.

### 8.3 Key custody is the actual hard part, not the mechanism

Whoever holds the private signing key can get every installed
AppMageOS machine to trust an update signed with it. This needs a
dedicated, tightly-controlled signing step -- physically or logically
separate from the build machine that produces the (unsigned) image --
not something invoked casually from inside `build-os.sh` on a
developer's own machine. Build artifacts should be produced unsigned
first; a separate, more restricted signing service applies signatures
before anything reaches OSPortal. Concrete key-storage mechanics
(HSM, offline root key + short-lived signing key, etc.) are
implementation detail for whoever owns that infrastructure decision,
not resolved here.

### 8.4 Key enrollment for the near-term self-signed path

AppMage Pvt Ltd is already incorporated (removes one real blocker for
the eventual Microsoft shim-signing path in 8.2), but that path still
costs real money (EV code-signing cert, ~$450-550+/year with mandatory
HSM-backed key storage, on a 459-day max certificate lifetime as of
Feb 2026) and requires going through the community `shim-review`
process. Until that's funded, we ship self-signed, same pattern NixOS
and Arch's own systemd-boot/Secure-Boot setups already use --
`sbctl` is the shared, well-established tool, not something to
reinvent.

**Two enrollment mechanisms exist; only one applies to us right now.**
MOK (Machine Owner Key) enrollment -- what Ubuntu/Fedora/openSUSE use
for things like out-of-tree kernel module signing -- requires a
Microsoft-signed `shim` to already be present, since the shim is what
actually reads the MOK list at boot. We don't have that yet (that's
gated on 8.2's funded path), so MOK isn't available to us right now.
What IS available: direct `db` (the firmware's own trusted signature
database) enrollment via `sbctl enroll-keys`.

**The one detail that must never be gotten wrong, given our whole
reason for existing includes Windows coexistence**: the plain form of
`sbctl enroll-keys` can WIPE Microsoft's own keys out of `db`, breaking
Windows' own Secure Boot verification on every dual-boot machine. The
safe form, `sbctl enroll-keys --microsoft` (appends our key alongside
Microsoft's rather than replacing them), is non-negotiable -- this
flag is not optional for us the way it might be for a Linux-only
install.

**Correction (found live the same night, on the Insyde laptop): a genuinely new,
previously-untrusted key cannot be enrolled with zero firmware
interaction, by design.** An earlier draft of this section claimed most
firmware supports fully in-OS enrollment -- that overstated it.
Secure Boot's whole security model depends on NOT letting arbitrary
running software silently add new trusted keys; enrolling one requires
the firmware to already be in a receptive state (full "Setup Mode," or
a specific "enroll key from file" firmware menu item), and getting into
that state requires at least one manual trip into the firmware setup
screen. `sbctl enroll-keys` only succeeds once that state is already
true -- it does not itself get a normally-enforcing Secure Boot system
into that state.

**Revised UX plan**: this can still be ONE guided one-time action, not
"disable Secure Boot and leave it off" (confirmed live: disabling
Secure Boot entirely is what actually let the Insyde laptop boot, since our UKI
is completely unsigned right now -- Secure Boot correctly refusing an
unsigned binary is not a bug, it's the feature working as designed).
The realistic flow: (1) the installer detects Secure Boot is enabled
and our key isn't yet trusted, and shows clear, specific instructions
for that machine's firmware to enter Setup Mode / the enroll-key menu
-- this one step genuinely cannot be automated away; (2) once back in
the OS with firmware now receptive, the installer runs
`sbctl enroll-keys --microsoft` itself, no further manual key-file
handling needed; (3) writing the new `PK` re-arms Secure Boot
enforcement on most firmware automatically, so the end state is Secure
Boot back ON, trusting both us and Windows -- not permanently
disabled. Website instructions remain useful as the detailed reference
for specific OEM firmware menus (these vary a lot across
manufacturers), but the installer should drive the user through the
one unavoidable manual step rather than pointing at a doc page and
hoping.

## 7. Concrete end-to-end mechanics (added after a design walkthrough)

Written after the Insyde laptop boot failure the same night --
several points below exist specifically because of that lesson: a
clean *file-level* verification is not proof of a working update.

### 7.1 Release pipeline, step by step

1. `scripts/build-os.sh` builds the erofs root image as it already
   does today, stamping version from `mkosi.version` + git-derived
   `BUILD_ID` -- unchanged.
2. NEW: run the built erofs image through `casync make` to produce a
   chunk store (`.castr`) + index file (`.caidx`). The index is small
   (an ordered list of chunk hashes); the chunk store is the actual
   deduplicated data.
3. `scripts/publish-release.sh` publishes BOTH the existing full erofs
   image (still needed for fresh installs -- casync/sysupdate only
   ever update an *already-installed* prior version, they're not a
   replacement for the installer) and the new `.castr`/`.caidx` pair,
   to the same OSPortal-hosted location as today.
4. Per-resource "transfer definition" `.conf` files (one for the root
   partition, one for the UKI) are static, not regenerated per
   release -- they're baked into the built image itself under
   `/usr/lib/sysupdate.d/` via `mkosi.extra`, and just declare "root
   updates come from this OSPortal URL pattern, compare versions like
   this." The only thing that changes per release is which versions
   OSPortal is actually serving at that URL, which is what step 3
   already publishes.

### 7.2 What an already-installed machine actually does

1. `systemd-sysupdate.timer` (ships with systemd; we only need to
   enable it) fires periodically, running `systemd-sysupdate update`.
2. It reads its baked-in transfer files and does one cheap HTTPS
   request against OSPortal to see what versions currently exist,
   comparing against the running system's own `/etc/os-release`
   version.
3. If newer: a disk-space pre-flight check runs FIRST (see 7.4) --
   mirrors the GPT `--verify` pre-flight check added tonight for the
   installer's own partition resize (commit `6b47e80`); an update that
   fails partway from running out of space must never be discoverable
   only after something is already broken.
4. The new root image is fetched via casync into the **inactive slot
   only**, chunk by chunk, skipping every chunk it can prove (by
   content hash) it already has from the currently-installed image.
   The active, currently-booted slot is never touched by any of this.
5. The freshly-written inactive slot is integrity-checked (hash /
   dm-verity) before anything else happens.
6. Only then does sysupdate flip GPT partition attributes marking the
   new slot bootable-next, with systemd-boot's own boot-counter set to
   a small number of "tries left."
7. A reboot is required to actually switch -- root cannot change under
   a running system. Until the user reboots, the system keeps running
   the old, known-good slot exactly as before; the new one is staged
   but inert.
8. **The step that boot failure makes non-negotiable**: after reboot, the
   new slot must actually *prove* it boots successfully -- reach a
   real target, pass a basic post-boot health check -- within its
   allotted tries, or systemd-boot automatically falls back to the
   untouched old slot with zero user action. A successful `casync`
   download and a clean hash check are necessary but were proven
   tonight to be NOT sufficient evidence of a working boot; the
   rollback mechanism must gate on an actual observed successful boot,
   not on "the files are correctly in place."

### 7.3 UX

- Fully background and silent through download/verify/stage -- no
  interruption, resumable if network drops mid-chunk.
- Once staged and verified, a quiet notification: "Update ready --
  restart to apply," with "restart now" or "later." Never forced.
- If a staged update turns out to fail its post-boot health check (see
  7.2.8), the fallback is automatic and silent from the user's
  perspective except for a follow-up notification: "That update didn't
  apply successfully and was automatically reverted." No manual
  recovery, no bricked machine, no support call.
- A manual "Check for updates now" affordance in Settings, for people
  who don't want to wait for the timer.

### 7.4 Disk space safety

- A/B costs a **permanent** second full root-partition's worth of
  space, whether or not an update is in progress -- this must be
  reserved at install time (not addable later without another risky
  partition resize) and should be an explicit, visible trade-off in
  the installer UI, not a hidden line item -- especially on a coexist
  install, where it directly competes with the other OS's disk space.
- XBOOTLDR (1GiB) needs to hold at least 2 UKI
  generations for rollback to mean anything; comfortable at today's
  ~156MiB per UKI, worth monitoring as the UKI grows over time.
- A pre-flight free-space check must run before any update download
  starts (see 7.2.3), covering both the inactive root slot's space and
  wherever casync stages its own chunk cache (needs confirming exactly
  where that lives -- likely `/var/tmp` or a dedicated cache
  directory -- before implementation).

### 7.5 Honest efficiency assessment

Bandwidth-wise this is close to optimal for our shape of data:
content-defined chunking means a small change between two releases
doesn't force a full re-chunk or re-download of unrelated bytes, and
it's built by the same project specifically to pair with sysupdate.
Disk-space-wise it is **not** free -- a single-slot, in-place
binary-patch scheme would use less permanent disk space, but sacrifices
exactly the property that would have mattered on the Insyde laptop: with only
one slot, a failed or interrupted update has no untouched fallback to
revert to. Given that boot failure happened the same night this was designed,
the disk cost of guaranteed rollback reads as clearly worth paying, not
a theoretical nicety.
