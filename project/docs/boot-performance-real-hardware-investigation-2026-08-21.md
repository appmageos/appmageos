---
title: AppMageOS Real-Hardware Boot Performance Investigation
description: Evidence and open questions from diagnosing boot and login latency on physical hardware.
guide: architecture
version: 1.0.0
last_updated: 2026-08-21
maturity: concept
---

# AppMageOS real-hardware boot performance investigation

**Date:** 2026-08-19 / 2026-08-21
**Status:** Root cause confirmed for one of three problems; two still open, seeking outside research help.

## Purpose of this document

We build a Linux-based, systemd/mkosi-based OS (AppMageOS, Arch-based,
booting via UKI + systemd-boot) that installs to a bootable USB flash
drive. Boot performance in our own QEMU-based dev/test environment is
excellent (boot-to-login-screen under 15 seconds, even cold). Boot
performance on real physical hardware is unacceptable: **48.96s just to
reach the login screen, then another 141s (2m21s) from successful login
to a usable desktop** -- roughly 3 minutes total, versus <15s in the VM
on the exact same disk image.

This document lays out everything we found investigating this gap: hard
timing data pulled from the machine's own persisted systemd journal, one
fully root-caused problem with supporting evidence, and two other
problems that are still open with strong-but-unconfirmed leads. We're
sharing this externally to get a second research pass, particularly on
the two open problems, since we suspect there's a body of prior art
(mainstream distro engineering, systemd upstream discussions, embedded/
live-USB Linux performance work) we haven't fully connected yet.

## Environment

- **Real hardware**: a real laptop (AMD platform -- `SP5100 TCO timer`
  watchdog visible in kernel logs), booting the installed OS directly off
  a USB pendrive (no VM, no qcow overlay -- this is the literal physical
  device).
- **VM baseline**: the identical disk image / identical physical pendrive
  booted directly in QEMU (`-drive file=/dev/sdX,format=raw`, no
  snapshot/overlay), for comparison.
- **Distro/build**: Arch Linux base, `mkosi`-built, `systemd-boot` +
  UKI (Unified Kernel Image), `systemd-repart` for partitioning,
  `systemd-homed` for user home management, `wayfire` (wlroots-based)
  as the compositor via `uwsm`, a custom desktop shell
  (`appmage-desktop-shell.service`, a WebKitGTK-based process) as the
  actual desktop UI.
- Two build profiles exist: `release` (root filesystem packed read-only
  as EROFS, `Minimize=best`) and `dev` (root filesystem as writable
  ext4, for live-patching during development). The pendrive tested was
  running the **dev** profile; user separately confirmed the same
  overall slowness was also observed on a `release`-profile build two
  days prior.
- systemd version on the image: **261** (Arch, bleeding-edge). systemd
  version on the host machine's own daily-driver Ubuntu install (same
  physical laptop, for comparison): **255**.

## Methodology

Real-hardware boot timing is hard to instrument live (no easy serial
console, no `just guest-run` equivalent against bare metal). Instead we:

1. Booted the pendrive on real hardware, used it normally (logged in,
   opened/closed the desktop, restarted background services a couple of
   times to test an unrelated recovery workaround), then powered off.
2. Physically connected the same pendrive to a Linux host afterward,
   mounted its partitions read-only, and read the **persisted systemd
   journal** off `/var/log/journal` on the `var` partition (btrfs) --
   this captured the entire real-hardware boot with real wall-clock
   timestamps, since `/var` is a real writable partition, not tmpfs.
3. Cross-referenced timestamps against `systemd-analyze`'s own
   self-reported firmware/loader/kernel/initrd/userspace breakdown
   (present as a single `Startup finished in ...` journal line).
4. Directly inspected the booted UKI file's PE section headers via
   `readelf -S` to get byte-accurate sizes of its embedded kernel,
   initrd, and microcode blobs.
5. Compared kernel module availability/timing against the exact same
   physical hardware running a different, known-working OS (the host
   machine's Ubuntu installation) to separate "real hardware is
   inherently slow" from "our OS/config is slow on this real hardware
   specifically."

## Problem 1: ~28 second firmware/bootloader handover (CONFIRMED ROOT CAUSE)

### Symptom

`systemd-analyze`'s own summary line from the real-hardware boot:

```
Startup finished in 7.505s (firmware) + 27.988s (loader) + 1.393s (kernel)
+ 6.117s (initrd) + 5.956s (userspace) = 48.961s.
```

The **loader** stage -- UEFI/bootloader handover, entirely before our
kernel starts executing -- is 27.988s: more than 4x the firmware stage,
and more than 4x kernel+initrd+userspace combined. This happens before
the kernel exists, so it's invisible to journald and to every VM test
we've run (QEMU/OVMF firmware handover is near-instant).

### Root cause (confirmed via direct binary inspection)

The booted UKI file (`EFI/Linux/appmageos-dev-<kernel-version>.efi`) is
**306 MB**. `readelf -S` on its PE sections breaks that down as:

```
.linux    16.4 MB   -- kernel image, normal size
.initrd  259.4 MB   -- 85% of the entire UKI
.ucode    17.2 MB   -- combined Intel+AMD microcode, a bit heavy but minor
```

Our own build config (`mkosi.conf`, comment dated 2026-08-18 -- already
in the repo before this investigation, from separate earlier work)
documents the underlying mechanism precisely:

> `systemd-stub` unconditionally TPM-measures the *entire* UKI into PCRs
> before the kernel even starts, on any machine with a TPM present
> (virtually every modern laptop, fTPM/PTT-enabled by default), and this
> cost scales with UKI size, independent of storage medium (confirmed
> via upstream `systemd#30473`; explains why the ~1min real-hardware
> boot delay also reproduced on a direct QEMU *disk* boot, not just slow
> USB). There is no config knob to disable this measurement -- UKI size
> is the only lever.

This matches everything we observed: the cost is pre-kernel (matches the
"loader" stage specifically), scales with blob size (we have a
concretely oversized blob), and is invisible in ordinary QEMU testing
(QEMU's software TPM, `swtpm`, measures instantly regardless of size,
unlike physical TPM silicon actually doing real cryptographic work per
byte).

### Why the UKI is this large

`mkosi.conf`'s `KernelModulesInitrdInclude` setting controls which kernel
modules get bundled into the initrd portion of the UKI:

```
KernelModulesInitrdInclude=(fs/erofs|fs/btrfs|drivers/virtio|drivers/block|drivers/ata|drivers/scsi|drivers/nvme|drivers/usb|drivers/mmc|gpu/drm/i915|gpu/drm/xe|gpu/drm/amd/amdgpu|gpu/drm/nouveau|gpu/drm/virtio|gpu/drm/qxl|gpu/drm/vmwgfx|gpu/drm/vboxvideo|gpu/drm/hyperv)
```

This intentionally includes **every GPU vendor's driver simultaneously**
(Intel `i915`/`xe`, AMD `amdgpu`, Nvidia `nouveau`, plus every
virtualization vendor: `virtio`, `qxl`, `vmwgfx`, `vboxvideo`,
`hyperv`) -- because AppMageOS targets "arbitrary unknown real hardware,"
this breadth is deliberate, not accidental. But real GPU drivers
(especially `amdgpu` and `i915`) pull in large firmware blobs as module
dependencies, and bundling firmware for every vendor at once multiplies
that cost. We believe this firmware bundling is the dominant contributor
to the 259MB `.initrd`, though we have not yet broken down exactly which
files inside it account for how many bytes.

**Important prior context** (from the same `mkosi.conf` comment,
dated 2026-08-18): an earlier version of this config had *no* module
filter at all (`MODULES=()`-style, everything included), which produced
an even larger 499MB UKI and was scoped down to the current regex
specifically to reduce size. The current 306MB is already an improvement
over a worse prior state, not the original unoptimized baseline.

### What we need help with

- Concrete techniques mainstream distros/embedded Linux projects use to
  ship broad real-hardware GPU/driver support **without** bundling every
  vendor's firmware into a single boot-critical blob that must be
  cryptographically measured in full before boot can proceed. Ideas we
  have NOT yet evaluated: deferring non-boot-critical GPU firmware
  loading to after switch-root (only Plymouth's early KMS splash
  actually needs a GPU driver pre-root, not full 3D/video acceleration
  support); splitting firmware into a separate, unmeasured/optionally-
  measured partition or systemd `sysext`; whether `systemd-stub`/UEFI
  measured boot has any officially sanctioned way to exclude specific
  UKI sections from PCR measurement that we've missed; whether
  `xz`/`zstd` initrd compression settings materially change the
  *measured* size (i.e. does TPM measurement happen on compressed or
  decompressed bytes -- if compressed, better compression directly cuts
  this cost; if decompressed, it doesn't).

## Problem 2: ~90 second silent gap between login authentication and session creation (STRONG LEAD, NOT YET CONFIRMED)

### Symptom

From the real-hardware boot's persisted journal, exact consecutive lines:

```
17:55:14.215  greetd: pam_unix(greetd:session): session opened for user alice(uid=1000)
17:56:44.583  systemd-logind: New session '4' of user 'alice' with class 'user' and type 'tty'.
```

**90.4 seconds, zero journal lines in between.** Not slow-but-logged --
completely silent. User confirmed this does not scale with data volume
(home directory was empty, nothing installed beyond the base OS at the
time), which argues against an I/O-throughput explanation and toward a
fixed-cost wait or timeout.

### Leading hypothesis

90 seconds is systemd's `DefaultTimeoutStartSec=90s` almost exactly. We
found multiple real, independent upstream bug reports matching this
shape closely:

- `basecamp/omarchy#2592`, "Slow boot on systems without TPM hardware
  (90 second delay)": `tpm2.target` waits the full default unit-start
  timeout for `/dev/tpm0`/`/dev/tpmrm0` device units that never appear.
- A CachyOS forum thread, "~90s boot delay on TPM-less hardware -
  cryptsetup.target waits on dev-tpm0.device/dev-tpmrm0.device" -- same
  shape, implicates anything ordered after `cryptsetup.target`.
- `systemd/systemd#40485`, "Boot loop when TPM2 is enabled due to
  Esys_NV_Extend() timing out" on real hardware (Thinkpad T480,
  **systemd 259+**) -- explicitly states this worked fine on systemd 258
  and broke after upgrading to 259.

Our own journal shows `systemd-pcrextend` (which calls `Esys_NV_Extend()`
internally) firing successfully on every login (`Extended NvPCR index
'login'`), so this device does exercise the TPM2 PCR-extend path on every
session, against **real physical TPM hardware** -- unlike QEMU's
`swtpm`, which is in-process and effectively instant. AMD fTPM
specifically is called out across these threads as more prone to this
than a discrete TPM chip.

**Critically, this laptop's TPM is not itself faulty or slow**: the exact
same physical machine, running its normal Ubuntu install (systemd 255),
shows `/dev/tpm0`/`/dev/tpmrm0` bound instantly with zero TPM-related
delay anywhere in `dmesg` or `systemd-analyze blame`, and boots to
`graphical.target` in 32 seconds total. **systemd 255 (Ubuntu, unaffected
version range) vs. systemd 261 (our image, inside the reported-affected
259+ range) is the clearest differentiator we've found.**

We also confirmed our image enables more TPM-related machinery than a
default install typically would:

```
sysinit.target.wants/systemd-tpm2-setup.service
sysinit.target.wants/systemd-tpm2-setup-early.service
sockets.target.wants/systemd-pcrlock.socket
sysinit.target.wants/cryptsetup.target
```

### What we need help with

- Whether `systemd#40485` (or a related, possibly-not-yet-filed variant)
  is understood well enough upstream to have a known workaround short of
  downgrading systemd entirely -- e.g. a specific unit to mask, a kernel
  cmdline flag, a `tpm2-tools`/firmware setting.
- Whether AMD fTPM specifically (vs. a discrete/dTPM) has documented
  quirks with `Esys_NV_Extend()` under recent systemd that we should
  search for by that specific combination.
- Whether disabling `systemd-pcrlock`/reducing our TPM2 unit surface
  (since we may not actually need measured-boot PCR policy enforcement
  for our current milestone) is a safe, low-risk mitigation, or whether
  it just moves the failure elsewhere.
- We have NOT yet run `systemd-analyze critical-chain`/`blame` live
  during this exact window on real hardware (only inferred "something is
  silent here" from journal absence) -- if there's a faster/better live
  diagnostic technique than what we've used so far, that would help us
  confirm before proposing a fix.

## Problem 3: ~44 second silent gap between compositor-ready and first desktop-shell connection (OPEN, NO STRONG LEAD YET)

### Symptom

```
17:56:51.208  systemd: Reached target Startup of XDG autostart applications.
17:56:53.787  bun: shellModes: [ "login", "lock", "desktop", "terminal" ],
17:57:35.567  bun: [Session] Connection opened uid=undefined appId=user-session-server total=1
```

44.4 seconds between the Wayland compositor (`wayfire`) being fully up
and our WebKitGTK-based desktop shell process actually establishing its
first IPC connection to the backend session server. One log line at
+2.6s, then silence for ~42s more.

### Theories investigated and ruled out (or not fully explained)

- **Many-small-files-over-slow-USB theory**: our `/usr/share/appmage`
  web-runtime tree is 26,765 discrete files; the pendrive's USB bridge
  chip negotiates USB 3.0 SuperSpeed (5Gbps, confirmed via `lsusb -t`)
  but is bound to the legacy `usb-storage` driver (Bulk-Only Transport),
  not UAS -- BOT requires 5 sequential USB transactions per read with
  zero command queueing, which would be brutal for tens of thousands of
  small file opens. **However**, our `release` build profile already
  packs `/usr` as a single read-only EROFS image
  (`Format=erofs, Minimize=best`) at build time -- the standard
  immutable-distro pattern -- and the user confirmed the *same*
  slowness was observed on a `release`-profile boot two days before this
  investigation, not just the writable-ext4 `dev` profile tested live
  here. So the filesystem-format theory alone does not fully explain it.
- **Data-volume theory**: ruled out for the same reason as Problem 2 --
  user confirmed home directory was empty and nothing beyond the base OS
  was installed, yet the gap was still present. This argues against pure
  I/O-volume as the explanation and toward either a fixed wait/timeout
  (unconfirmed whether related to Problem 2's TPM mechanism, though the
  timing windows don't overlap) or a genuinely CPU/single-thread-bound
  cold-start cost (WebKit process spawn, JIT warmup, first paint) that
  doesn't depend on file count.
- Not yet checked: whether this app's runtime state
  (`XDG_CONFIG_HOME=/var/lib/appmage/users/<uid>/config`,
  `XDG_CACHE_HOME=/var/cache/appmage/users/<uid>`, both on the writable
  `var` btrfs partition regardless of build profile) is the actual hot
  path here, separate from anything under the (possibly-erofs) `/usr`.

### What we need help with

This is the least-understood of the three problems. We would value:
- Prior art on WebKitGTK cold-start cost specifically on real hardware
  vs. virtualized/paravirtualized GPU (our compositor uses real KMS/DRM
  on hardware vs. virtio-gpu in the VM baseline -- we have not ruled out
  that GPU driver/shader-cache cold-start, not storage I/O at all, is the
  actual dominant cost here).
- Whether `strace -f -tt` or `perf trace` across this exact window on a
  future real-hardware boot is the right next diagnostic, or whether
  there's a more targeted WebKitGTK-specific profiling approach (e.g.
  `WEBKIT_DEBUG` environment variables, GTK inspector) that would
  isolate JIT/shader-compile/IPC-handshake cost faster.

## Secondary findings (real, hardware-specific, but not explaining the big gaps)

Found while sweeping the full boot's `journalctl -p warning` output
(458 lines total on this one boot):

1. **`agetty` crash-looping 38x on `ttyS0`** (`failed to get terminal
   attributes: Input/output error`). Our kernel cmdline
   (`console=ttyS0` in `mkosi.conf`) is hardcoded for every build
   profile, including ones meant to run on real hardware -- real
   hardware doesn't have a working serial port there, so `agetty` fails
   and respawns repeatedly through the whole boot. Wasted churn, not
   confirmed to meaningfully affect the timings above.
2. **`xdg-desktop-portal-gtk` hits `start-limit-hit`** after repeatedly
   failing with `cannot open display` -- it's trying to open an X11
   display on a Wayland-only session and crash-loops until systemd gives
   up on it entirely.
3. **`wireplumber` can't create its state directory**: error path is
   literally `/.local/state/wireplumber` (missing leading path
   component) -- `$HOME` is unset/empty in that service's environment,
   so audio settings never persist across boots.
4. Several kernel modules udev tries to autoload in the **initrd**
   specifically fail with "No such file or directory"
   (`snd-hda-codec`, `btmtk`, `phy_package`, `ccp`, `intel_rapl_common`,
   `gf128mul`, `i2c-hid`, `sparse-keymap`). Cross-checked: most of these
   *do* exist in the full root filesystem, just not in the deliberately
   minimal initrd module set (by design, per the same `mkosi.conf`
   comment referenced in Problem 1 -- initrd only needs enough to find
   and mount root). These are almost certainly harmless noise (the real
   drivers load fine post-switch-root), but flagging in case they turn
   out to matter for something we haven't connected yet -- e.g. `ccp`
   (AMD Cryptographic Coprocessor, which backs AMD fTPM operations) not
   being available in the *initrd* specifically caught our attention
   given Problem 2's TPM focus, though the timing windows involved don't
   overlap (this happens in the first ~130ms of boot).

## External review (2026-08-21) and refined next steps

Shared this document externally for a second opinion. Three corrections
came back, all independently verified against our own image before
accepting them:

**Problem 1 fix, refined**: agreed on root cause, but the concrete action
is to remove the entire `gpu/drm/...` clause from
`KernelModulesInitrdInclude` rather than trying to selectively trim
firmware within it. Rationale: AppMageOS doesn't need graphics to find
and mount root; Plymouth's splash already renders via the generic
`simpledrm` framebuffer (`plymouth.use-simpledrm=1` is already in our
kernel cmdline), and Wayfire only needs a real GPU driver after
switch-root, by which point the full, unpruned, all-vendor module+
firmware set is already available from the normal root filesystem
package install -- nothing about real-hardware driver *coverage*
changes, only where it lives relative to the TPM-measured boundary.

**Problem 2, much sharper target found**: verified directly against our
image -- `systemd-pcrlogin@1000.service` exists exactly as described,
`After=tpm2.target systemd-pcrnvdone.service`,
`RequiresMountsFor=/var/lib/systemd/nvpcr`,
`ConditionSecurity=measured-os`, running
`systemd-pcrextend --graceful --login=%i`; `user-runtime-dir@.service`
explicitly orders after it (comment: "Order after the user record
measurement (started by logind before this unit)..."). This is a single,
surgical, testable unit -- much better than masking `tpm2-setup`/
`pcrlock`/`cryptsetup.target` broadly as originally proposed.
`systemd#40485` is demoted from "leading explanation" to "related TPM
evidence" -- it's a broader NvPCR/TPM failure class, not necessarily this
exact boundary.

**Problem 3, reopened**: our claim that packing `/usr` as EROFS should
have mitigated the small-file theory was wrong -- EROFS is still a
random-access filesystem with normal per-file inode lookups; packing
format doesn't turn thousands of `openat()` calls into one sequential
read. More importantly, **our own VM baseline was never a fair
comparison**: neither `scripts/boot-pendrive.sh` nor `scripts/run-vm.sh`
sets `cache=`/`aio=` on their `-drive` arguments, so QEMU defaults to
`cache=writeback`, which serves reads through the **host page cache**.
Confirmed by reading both scripts directly -- this is a real gap in our
methodology, not a hypothetical one. The "VM boots in under 15 seconds"
number this whole investigation has been measured against may itself be
an artifact of host-side caching, not evidence that virtualization (or
our OS) is actually fast under fair I/O conditions.

### Next real-hardware session: exact commands staged, in order

**1. Confirm/deny Problem 2 (do this first -- one experiment away from
being closed):**

```bash
# after one slow real-hardware login:
systemctl show systemd-pcrlogin@1000.service \
  -p Result -p ExecMainStartTimestamp -p ExecMainExitTimestamp -p ActiveEnterTimestamp
journalctl -b -u systemd-pcrlogin@1000.service -o short-monotonic

# if that unit's span is ~90s, then A/B test:
sudo systemctl mask systemd-pcrlogin@.service
sudo reboot
# time login again -- if it drops from ~90s to a few seconds, Problem 2 is closed.
```

**2. Problem 1 fix, ready to build and measure before even booting it:**

Remove the `gpu/drm/...` alternation from `KernelModulesInitrdInclude` in
`mkosi.conf:78`, rebuild, then check the new UKI's `.initrd` section size
via `readelf -S` before booting at all -- confirms the size win
independent of any hardware test.

**3. Problem 3, three controlled experiments, in order:**

```bash
# a) rule host page cache in/out of the VM baseline:
#    add cache=none,aio=native to the -drive line in boot-pendrive.sh/run-vm.sh
#    and re-run the existing VM boot-timing capture -- if the VM suddenly
#    gets much slower, our whole VM-vs-hardware comparison was contaminated.

# b) isolate WebKit/GPU init cost from the AppMage web-runtime bundle itself:
#    point appmage-desktop-shell at a trivial about:blank/tiny embedded HTML
#    page instead of the real desktop bundle, same compositor/session otherwise.
#    Fast connect (~1-3s) => WebKit/GPU init is innocent, app bundle is the cost.
#    Still slow => WebKit/GPU cold-start itself is the cost.

# c) if (b) points at the app bundle, get real syscall timing instead of
#    inferring from journal silence:
strace -ff -ttT -o /var/log/appmage-shell.trace <desktop-shell launch>
#    -T is the important flag -- shows per-call wall time, will surface a
#    single long poll()/connect()/futex()/DRM ioctl or a storm of small
#    openat()/read() calls immediately.
```

## Real-hardware validation results (2026-08-21, after the fixes above)

Built a new image (UKI dropped from 306MB to 143.9MB by removing real-
vendor GPU drivers from the initrd, `virtio-gpu` kept for VM-loop
consistency, `systemd-pcrlogin@.service` left untouched per plan), burned
it to the physical pendrive, and tested three real boots: live installer,
first login after a persistent install, second login.

**Problem 1: confirmed fixed, not just theorized.** Loader stage across
all three real boots:

```
27.988s (original baseline)  ->  14.289s / 14.234s / 14.208s (new build)
```

A ~49% cut, tracking almost exactly the ~53% UKI size reduction. Total
pre-userspace boot time (firmware+loader+kernel+initrd) dropped from
48.96s to ~34-36s. This is now closed -- real, measured, on the actual
target hardware.

**Important framing correction**: "should be under 5s like Ubuntu" does
not hold up against a direct on-machine comparison. `systemd-analyze` on
this exact laptop's daily-driver Ubuntu install (systemd 255, no
TPM-measured UKI at all) shows `10.120s (firmware) + 11.338s (loader) =
21.458s` combined pre-kernel time -- our new build's combined
firmware+loader is `~6.5s + ~14.2s = ~20.7s`, essentially the same,
marginally better.

**Methodology caveat, more important than the numbers themselves**: both
figures are contaminated by an interactive boot-menu wait. The user has
to manually select which OS to boot on this machine (dual-boot with
Windows) -- `systemd-analyze`'s "loader" stage timer runs from firmware
handoff until the kernel actually starts executing, so however long that
manual selection takes gets counted as part of "loader" time on *both*
systems. Neither the 14.2s nor the 11.3s number is a clean measurement
of actual bootloader overhead -- both include unknown, human-variable
reaction time. The menu itself is reported to present quickly on both
systems; the wait is in the human, not the software. A real
apples-to-apples number needs either a non-interactive/zero-timeout boot
path (scripted default-entry selection) or measuring from menu-render to
kernel-start rather than from firmware-handoff to kernel-start.

**Problem 2: did not reproduce on this build.** `systemd-pcrlogin@1000`
started within ~50-170ms of session-open on both login boots, not ~90s.
Not yet established whether the smaller UKI incidentally changed
something that avoided whatever triggered the original gap, or whether
the original 90s gap was more conditional than first understood (e.g.
tied to a specific systemd/TPM state that didn't recur here). Worth
re-testing on a future boot before fully closing this out -- one clean
non-reproduction isn't the same as a confirmed fix, since we changed
Problem 1's variable (UKI size) at the same time and never isolated
Problem 2 in a controlled A/B the way originally planned.

**Problem 3: still open**, no new data collected against it directly
this session (the three staged experiments -- VM cache=none re-test,
trivial-page test, strace -- were not run against real hardware yet).

**New problem found, tracked separately**: after a persistent install
and reboot into normal login, the desktop shell (WebKitGTK,
`appmage-desktop-shell.service`) crashed outright ~103 seconds after
login (`Main process exited, code=exited, status=1/FAILURE`), then
auto-recovered via its own `Restart=on-failure`. Reproduced on both
post-install login sessions. The shell's own log
(`~/shell-desktop.log`) pins the exact mechanism: at the crash moment,
`libinput` itself logs `client bug: timer ... scheduled expiry is in the
past (-1199ms), your system is too slow`, immediately followed by
`wayland: error in client communication` and the shell's own `Lost
connection to Wayland compositor` -- a dead Wayland socket is fatal for
a GTK app. `wayfire` itself never restarted (continuous in its own log)
-- only the shell's connection to it broke. This, plus the independent
evidence of journald itself being blocked from writing to disk for
~44-47s (kernel audit() timestamps landing ~44s late), point at one
underlying event -- system-wide resource starvation severe enough to
simultaneously miss kernel-scheduled timers, stall disk writes, and
break a live Wayland connection -- not three separate bugs. Root cause of
*what triggered the starvation itself* is still open; leading candidates
are kernel-level btrfs post-resize housekeeping following the persistent
install's partition resize (117MB -> 51.6GB) -- **verified this is not
our own code re-triggering or backgrounding anything**: growth is a
single synchronous, blocking step in the installer (`apply_portable_profile()`),
and the boot-time script that runs on every subsequent boot
(`appmage-initrd-etc-setup`) has zero repart/growth calls at all, so if
this is the cause it would be purely kernel/filesystem-internal delayed
work, not anything our scripts are doing repeatedly -- and/or
the already-known Xwayland `xwm`/`window-rules` error-retry
flood (present in the same log, same window) burning CPU as a
contributing feedback loop.

## Summary table

| # | Symptom | Duration | Status | Confidence |
|---|---|---|---|---|
| 1 | Firmware→kernel handover | 27.988s → **14.2-14.3s on real hardware** | **FIXED, confirmed on real hardware.** UKI 306MB → 143.9MB (dropped real-vendor GPU drivers from initrd), loader stage cut ~49%, tracking the UKI size cut almost exactly | Confirmed |
| 2 | Login auth → session created | 90.4s → **~50-170ms on real hardware, this build** | **Did not reproduce**, not yet confirmed as fixed vs. coincidentally avoided -- `systemd-pcrlogin@.service` was left untouched, but Problem 1's UKI-size change happened at the same time, so this isn't a clean isolated A/B yet | Unresolved -- needs a controlled re-test |
| 3 | Compositor ready → shell connects | 44.4s | Still open, no new real-hardware data collected against it this session (three staged experiments not yet run against hardware) | Low until experiments run |
| 4 (new) | Desktop shell crashes ~103s post-login, ~44-47s real I/O stall (journald itself blocked from writing) | Recurring on both post-install logins | Root cause of the *crash* confirmed (shell exit + `Restart=on-failure`); root cause of the *I/O stall itself* not yet identified | Effect confirmed, cause open |

## What would help most from outside research

1. For Problem 1: known techniques to keep broad real-hardware GPU
   support without paying full TPM-measurement cost for every vendor's
   firmware on every boot.
2. For Problem 2: anything more specific than what we found on
   `systemd#40485` / AMD fTPM + recent systemd + `Esys_NV_Extend()` --
   ideally a known workaround, not just other reports of the same
   symptom.
3. For Problem 3: whether WebKitGTK cold-start on real GPU hardware
   (vs. paravirtualized) is a known, documented cost class we should be
   looking at instead of storage I/O.
