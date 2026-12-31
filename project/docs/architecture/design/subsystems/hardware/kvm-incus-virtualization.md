---
title: KVM/incus virtualization enablement
description: Why incus over plain LXC or hand-rolled QEMU, real size/graphics/embeddability numbers, and the permissions wiring needed for it to actually work.
status: active
date: 2026-08-25
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: concept
---

# KVM/incus virtualization enablement

## Decision

Incus, not plain LXC or hand-rolled QEMU. incus unifies
LXC system containers and real QEMU/KVM-backed VMs under one daemon, one
REST API, one CLI, one image/storage/network model. Raw QEMU alone (what
our own `run-vm.sh` already hand-rolls) has no image distribution,
management API, or storage/network abstraction. Plain LXC alone has no
VM support, no image server, no REST API -- building a UI on it means
building the whole management layer ourselves. incus is official Arch
`extra` (not AUR), governed by the Linux Containers project (the
continuation after Canonical stepped back from LXD's open governance in
2023) -- multi-maintainer, roughly monthly releases.

## Overhead and footprint (real numbers, not estimated)

- `incus` (7.1.0-2, Arch `extra`): **327.94 MiB installed**, but that's
  the gross dependency closure (`lxc`, `lxcfs`, `dnsmasq`, `cowsql`,
  `raft`, `sqlite`, `libcap`, `acl`, `ebtables`, `libuv`, plus its
  declared `qemu-base`/`qemu-chardev-spice`/`qemu-hw-display-virtio-vga`/
  `qemu-hw-display-virtio-gpu`/`qemu-hw-usb-redirect`/`qemu-audio-spice`),
  not the marginal cost -- several of those overlap with what a
  networked desktop OS already carries. The QEMU pieces are a minimal,
  targeted device set, not the full `qemu-desktop` bundle.
- incus's VM backend *is* real `qemu-system-x86_64` -- there's no way to
  get real VM support without it. KVM-accelerated CPU/memory overhead is
  near-native (hardware virtualization extensions do the work; virtio
  paravirtualized devices, incus's default, keep I/O overhead low). The
  real cost is structural: a VM needs its own kernel+init+userspace boot
  (low seconds vs. sub-second for an LXC container sharing the host
  kernel) and its own memory floor (hundreds of MB minimum vs. tens of MB
  for a minimal container).
- `cowsql`/`raft` (clustering) come along even though v1 doesn't use
  clustering -- can't be excluded, they're part of the single `incus`
  package on Arch.

## Graphics and embeddability

- VM console: SPICE + virtio-vga by default (`incus console <name>
  --type=vga`) -- literally the same infrastructure `run-vm.sh` already
  hand-builds (`-display spice-app`, `virtio-vga-gl`). GPU passthrough
  (`gpu` device type: physical/mdev/SR-IOV) is supported for real
  hardware-accelerated guests.
- Container graphics: DRI render-node device passthrough for
  GPU-accelerated userspace -- the same access shape Waydroid already
  uses.
- Embedding: local Unix-socket REST API (TLS optional, for remote) --
  identical integration shape to the Podman API socket App Center
  already talks to. Same typed-RPC-over-socket client pattern applies
  directly, no new architecture needed. incus's own web UI streams VM
  consoles over a WebSocket-bridged SPICE protocol, worth reusing/
  adapting for an in-WebView console rather than requiring a separate
  SPICE client app.

## Permissions wiring (what "fully usable" requires)

Confirmed and wired in this pass, not assumed:

- **`/dev/kvm` access**: `kvm` group. Added to the live account
  (`sysusers.d/appmage-live.conf`) and to every real account created via
  `appmage-userctl` (low-risk, broadly useful -- just device access, not
  daemon control).
- **incus daemon control**: `incus-admin` group grants full,
  unrestricted control over the daemon (root-equivalent for container/VM
  management) -- gated alongside `wheel`, the same admin-equivalent trust
  boundary used everywhere else in this repo (PolicyKit rules,
  `sudoers.d/wheel`), not given to every account.
- **A machine's display**: only the accounts that manage machines can open it
  ([Sockets](../../../specs/privilege-elevation-and-root-execution.md#sockets)).
- **Nested virtualization**: `kvm_intel`/`kvm_amd nested=1` via
  `modprobe.d` -- AppMageOS itself commonly runs as a guest (our own
  dev-loop, or any virtualized deployment) and still needs to run
  KVM-accelerated guests inside it.
- **Storage pool + network bridge**: `incus admin init` is normally a
  manual first-run step -- without it, `incus launch` fails with "no
  storage pool found" until someone remembers to run init by hand. Made
  automatic and idempotent instead: `appmage-incus-init` runs as an
  `ExecStartPost` on `incus.service` (only actually starts once, checks
  whether a storage pool already exists first, no-ops on every
  subsequent start).
- **Socket-activated, not always-running**: `incus.socket` enabled (not
  `incus.service` directly) -- the daemon only starts, and only pays any
  real cost, the first time something actually talks to the socket.

## Disks

A machine keeps its disk when it stops, unless it was made as a throwaway one
([Machines](../web-runtime/machines-app.md#862c-a-machine-keeps-its-disk)).

`appmage-incus-init` makes the storage pool: 20 GiB in a file that takes space only as it fills. Machines shows
its use and makes it larger ([Shared storage](../web-runtime/machines-app.md#862d-shared-storage)).

## Parts of a virtual machine

The image names every program and QEMU module that a device offered by Machines needs. Arch packs QEMU's devices
one by one, so a device can be offered while its part is missing: the TPM needs `swtpm`, a USB device
`qemu-hw-usb-host`, Secure Boot the firmware of `edk2-ovmf`, 3D graphics
`qemu-hw-display-virtio-vga-gl` and `qemu-ui-egl-headless`, a fast shared folder `virtiofsd`.

- **One list:** `system-ui-server/src/server/helpers/machine-parts.js` holds each device with its package, its
  file and the sentence for a person.
- **In the image:** `scripts/check-machine-parts.py` (build, `just sync`, `scripts/test-all.sh`) reads the devices
  out of the code that makes instances and fails when one has no entry, or its package is not in `mkosi.conf`.
  `mkosi.finalize` runs it with `--root` on the finished tree, where every file has to exist.
- **At run time:** the availability resolver answers `feature:machineTpm`, `machineUsb`, `machineSecureBoot`,
  `machineGraphics` and `machineScreen` from the same list
  ([Availability](../../../specs/first-run-experience-and-connectivity.md)). Create, start, reset and
  connecting a USB device ask it before they change anything; the dialog shows the answer at the switch. When
  the machine engine itself isn't here, nothing is known about its parts and nothing is refused.

Without `virtiofsd` Incus shares folders over the slower 9p, so a folder is never refused for it.

## Related

[The engine under Machines](machines-engine-decision.md) compares Incus 7.8, libvirt and QEMU for each need
of our own development.

`run-vm.sh` (the existing hand-
rolled QEMU pattern this replaces for anything beyond our own dev-loop).
