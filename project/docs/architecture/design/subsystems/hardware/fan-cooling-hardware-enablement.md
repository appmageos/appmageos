---
title: Fan/cooling hardware enablement
description: Why firmware-only fan curves aren't enough on an immutable OS, and the layered design for closing the gap without guessing on unknown hardware.
status: draft
date: 2026-08-25
guide: architecture
version: 0.1.0
last_updated: 2026-08-25
maturity: concept
---

# Fan/cooling hardware enablement

## Why this exists

The earlier swap/OOM/governor/thermal pass deliberately deferred real
fan-curve control, reasoning that firmware/EC handles safe fan curves on
"the vast majority of hardware" and that a per-model tool like
`nbfc-linux` needs calibration a generic build can't ship blind. That
reasoning missed something real: **AppMageOS is immutable.** On Ubuntu,
a user whose laptop's EC fan curve is broken or overly conservative
(confirmed firsthand: a gaming laptop needed `nbfc-linux`,
matched to that exact model, running fans too low under real load
otherwise) can `git clone` and `make install` their way out of it. On an
erofs root with no persistent `/usr`, there is no equivalent escape
hatch -- "your cooling isn't right, go compile a GitHub project" isn't a
real answer for a consumer OS. Hardware enablement for this is our
responsibility, not something to defer indefinitely to firmware.

## Layered design

### 1. Kernel/firmware control first

Let ACPI/WMI/vendor platform drivers (`acer-wmi`, `thinkpad_acpi`,
`dell-smm-hwmon`, `asus-wmi`, etc. -- already in mainline `linux`, no
extra package) handle fan control wherever they expose it. These call
through the vendor's own official WMI/ACPI method interface, not raw EC
port I/O, so they don't hit the kernel-lockdown wall a Secure-Boot-locked
system would raise. This needs an actual audit -- confirm which of these
modules load and expose real `hwmon`/`pwm` control on tested hardware,
not just assume they're present. `thermald` (already added this session)
helps thermal *policy* on Intel by backing off P-states proactively, but
it does not and cannot fix a broken or overly conservative firmware fan
curve -- it's a different layer of the problem, complementary, not a
substitute.

### 2. Ship NBFC support as a versioned hardware-enablement sysext, not a base-image package

AppMageOS already has the real mechanism for exactly this shape of
problem: [[subsystem-extension-identity-and-universal-app-architecture]]
-- `systemd-sysext` images, matched on `ID=appmageos`/`SYSEXT_LEVEL`,
installed under `/var/lib/extensions`, independently versioned and
toggleable from the immutable base, with the same `appmage-dbus-server`
orchestration (atomic downloads, SHA-256-verified artifacts) Android/
Windows integration already uses. A fan-cooling enablement component
fits this exactly: it's optional, hardware-specific, needs to update on
its own cadence (the config database grows independently of OS
releases), and shouldn't bloat or destabilize the base image for
hardware that doesn't need it.

**Packaging note**: `nbfc-linux` is AUR-only, confirmed not present in
official Arch repos (`pacman -Si nbfc-linux` fails on the host's own
synced mirror). Building this sysext means either vendoring/building
from source ourselves as part of the sysext build (real, ongoing
maintenance burden -- tracking upstream, rebuilding on updates) or
finding another prebuilt channel. This is real scope to size before
committing, not a `Packages=` one-liner.

**Coverage is real but partial, and that's fine.** `nbfc-linux`'s
community config database skews toward gaming/high-TDP laptops with
known-bad EC curves (exactly that gaming laptop's category) -- desktops
aren't covered at all (different mechanism, motherboard headers via
`fancontrol`/`pwmconfig`, its own per-board calibration problem, out of
scope here), and mainstream business/ultrabook models are
underrepresented since they less often need it. Unmatched hardware falls
back to today's firmware-only baseline -- not a regression, just no
improvement. Frame this as "closes the gap for a meaningful, specific
subset," not "solves cooling generally."

### 3. Exact DMI allowlist only -- no fuzzy/"similar machine" matching

Match on vendor + model + (preferably) board/product identifiers,
exactly, against the bundled config database. **If there is no exact
known profile, do nothing** -- leave firmware in full control. Wrong EC
writes (the wrong fan curve for the wrong board) are a real hardware risk
and strictly worse than a noisy or under-cooled machine running on
firmware defaults. No approximate/nearest-match fallback, ever.

### 4. Discoverable, not silent

On a confirmed exact match, the profile applies automatically (no manual
step, matching the "immutable OS closes this gap for the user" goal) and
is exposed for inspection -- `os-cfg hardware cooling status` (or
equivalent; naming TBD against however `os-cfg`'s existing `hardware`
surface is shaped) reporting exactly what's controlling fans right now:
firmware-only, a matched NBFC profile (which one), or a WMI/ACPI
in-kernel driver. Both a human and an agent (see
[[os-cfg-agent-automation]]) need to be able to answer "what is
currently managing my cooling" without guessing -- this is exactly the
kind of state `os-cfg`'s existing RPC-discovery/inspection direction
should cover, not a bespoke one-off command.

### 5. Secure Boot posture: investigate first, don't design around an assumption

`nbfc-linux`'s raw EC access and kernel lockdown are genuinely related --
confirmed this only becomes a hard blocker once Secure Boot enforcement
is real. A repo-wide check found **no Secure Boot signing/enforcement
configured anywhere in AppMageOS today** -- so the tradeoff that forced
disabling it on a real Ubuntu install may not currently apply here at
all. That could change (Secure Boot enforcement is a reasonable thing
for AppMageOS to eventually want), so this must be established as its
own fact-finding step, not assumed to stay disabled forever. If/when
Secure Boot enforcement lands, this design needs its own reconciliation:
either the WMI/ACPI in-kernel path (layer 1) covers the affected
hardware, or NBFC's sysext needs a signed-module story, or the tradeoff
gets surfaced explicitly to the user the same way it was on Ubuntu.

## Scope boundary for now

File as its own hardware-enablement task. **Not a blocker for v0.1.5** --
this is real, multi-part scope (kernel driver audit, sysext packaging
decision, DMI database bundling, `os-cfg` surface, Secure Boot posture
check) that shouldn't hold up the current release. The one thing worth
doing before calling real-hardware support "stable" on the test laptop above
specifically: confirm its fans are actually behaving safely today
(not silently under-cooling) before signing off on real-hardware
readiness, independent of when the full NBFC system ships.

## Related

[[subsystem-extension-identity-and-universal-app-architecture]]
(the sysext mechanism this builds on). [[os-cfg-agent-automation]] (the
`os-cfg` discoverability direction the cooling-status surface should
follow).
