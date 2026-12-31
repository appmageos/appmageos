---
title: AppMageOS Container and Virtualization Support
description: One release image detecting its own hypervisor/container environment at runtime, instead of separate build-time profiles per target; container distribution as a genuinely different output format, not a variant of the bootable image.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: planned
document_stage: draft
---

# 1. Product Decision

Three mkosi profiles going forward: `dev`, `release`, `container`. The existing
`vm`/`hyperv`/`vmware`/`virtualbox` profiles (each building a separate image that
ships exactly one hypervisor's guest-agent package) collapse into `release` --
one image ships every guest agent, and each one's own systemd unit decides at
runtime, on that specific boot, whether to actually start. Maintaining and
distributing four extra hypervisor-specific images was never buying anything a
runtime condition can't: nothing about AppMageOS itself differs across
hypervisors, only which guest-integration daemon should be running.

`container` is not a variant of this decision -- it exists because the
*distribution format* is fundamentally different (a plain rootfs, no
bootloader/partition table/kernel/initrd), not because containers need
different feature selection. See §4.

# 2. Runtime Environment Detection

No virtualization/container detection exists anywhere in the codebase today
(confirmed 2026-08-29: zero hits for `systemd-detect-virt`/
`ConditionVirtualization` across `mkosi.extra/`, and `PlatformCapabilityService.js`
-- the one existing "platform state" framework, backed by `appmage-rootctl`'s
`platform-watch`/`platform-state`, which the client subscribes to via
`platform-state-changed` -- only ever covered disk/power state, never
virtualization or container-ness). This needs building, not wiring up.

Two layers, matching the two things that actually need to know:

1. **systemd unit gating** (guest agents, the container-specific `/etc` seed
   unit -- see §3) uses systemd's own `ConditionVirtualization=` directly.
   No custom code needed here; it already resolves the specific hypervisor
   name (`qemu`, `kvm`, `vmware`, `microsoft`, `oracle`) as well as the
   generic/specific container values (`container`, `docker`, `lxc`,
   `systemd-nspawn`) and `wsl`. This is the correct, already-built primitive
   for "should this specific daemon start on this specific boot."

2. **Application-level awareness** (the desktop shell deciding whether GPU-
   dependent UI, local login, etc. make sense to even attempt -- see §5) needs
   `PlatformCapabilityService`/`appmage-rootctl` extended with an equivalent
   check, surfaced the same way disk/power state already is: `appmage-rootctl
   virt-state` (a thin wrapper around `systemd-detect-virt --vm` /
   `--container` internally, not a reimplementation of its detection logic)
   returning `{ kind: "none" | "vm" | "container", name: string | null }`,
   folded into the existing `platform-state` payload rather than a parallel
   service.

# 3. Hypervisor Guest Agents

Source checkpoint (2026-10-21): `release`'s `Packages=` includes
`qemu-guest-agent`, `open-vm-tools`, `virtualbox-guest-utils-nox`, and `hyperv`
together. The redundant one-agent VMware/VirtualBox/Hyper-V profiles were
removed. Each agent's systemd drop-in declares its exact hypervisor rather
than generic `vm`; QEMU admits qemu/kvm, VMware vmware, VirtualBox oracle and
Hyper-V microsoft. Bare-metal and container boot compatibility must still be
verified on actual artifacts, not inferred from these declarations alone.

`just check-package-profiles` validates the shared compatibility/clipboard
packages, release guest-agent inclusion, exact service conditions and retained
defaults. Its isolated regression fixtures reject removed packages, duplicate
VM compatibility packages, wrong conditions and lifecycle regressions. This
source gate is not proof of guest-tools operation on every hypervisor.

`console=ttyS0`'s dev-profile-only scoping (done 2026-08-29, see
`mkosi.profiles/vm/mkosi.conf`) is the same idea already applied to a kernel
command-line concern instead of a systemd unit; this section is the same
principle applied to the guest-agent daemons themselves.

# 4. Container Distribution Format

mkosi supports non-disk output formats (a plain directory or tar, and OCI in
current versions) built from the same `mkosi.extra` application tree used for
the bootable image -- this is the `container` profile's actual job: produce
that tree without anything that only exists for the bootable-disk path
(`systemd-repart` GPT partitioning, EROFS squashing, UKI/kernel/initrd
generation, `Bootable=yes`).

Two distinct downstream packaging steps consume that same tree differently:

- **LXC/LXD/Incus** (system containers -- full systemd as PID 1, much closer
  to a lightweight VM than a typical Docker container; no kernel/bootloader of
  its own, uses the host kernel): package as an Incus image (`metadata.yaml` +
  the rootfs), consumed via `incus image import`/`lxc image import`. Storage
  persistence is Incus's own concern, not `appmage-live-storage-prepare`'s
  live-vs-persistent tmpfs logic, which doesn't apply here.
- **Docker/Podman (OCI)**: `FROM scratch`, copy the rootfs in. Podman has
  first-class support for running systemd as PID 1 inside a container
  (`--systemd=always`) for the same "small VM" experience as an LXC system
  container; Docker can too but needs more manual cgroup/mount setup
  (`/sys/fs/cgroup`, tmpfs `/run`/`/tmp`). Without that, the entrypoint is a
  single foreground process instead -- a real product decision (does a
  containerized AppMageOS instance even make sense as anything other than
  "systemd + the full service graph," given how much of it -- VoipService,
  AIAgentService, the desktop shell -- depends on that service graph?).
- **WSL**: same rootfs-tarball shape as the LXC path (`wsl --import`), Linux
  kernel provided by WSL2's own lightweight VM, not the container runtime --
  closer to "VM-shaped" than "container-shaped" despite the packaging
  similarity to the OCI path. Needs its own verification pass once the base
  rootfs exists; not assumed identical to LXC/Docker behavior.

# 5. What Doesn't Work Headless/Containerized, and What To Do Instead

**GUI boot** (`greetd` → `wayfire` → Xwayland) needs real DRM/KMS. A container
shares the host kernel and cannot load its own display driver; this only
works via GPU device passthrough (Incus supports this for system containers)
or not at all. Practical default: don't attempt local GUI boot in the
`container` distribution's default configuration -- **remote sessions are the
primary access path**, using the existing `RemoteSessionService` (already
built, already used for osportal remote access), not a new mechanism.
`ConditionVirtualization=container` can gate `greetd`/`wayfire` off entirely
in that image variant, same mechanism as §3.

**User seeding** (`appmage-default-user`/`appmage-firstboot`) hard-depends on
`systemd-homed`. AppMageOS homes are homed `subvolume` homes (btrfs, no
loop device or dm-crypt; [Disk Encryption and Home Storage](disk-encryption-and-home-storage.md)),
which still need a btrfs `/home` that a rootless Docker/Podman container may
not have. Two options, not yet decided between: (a) a `directory` homed
storage backend for the container path, or (b) skip homed entirely for containers and seed a
plain passwd/shadow user instead, accepting the loss of homed's other
features (per-user resource limits, portable home directories) there. Needs a
decision before implementation, not just an implementation.

**Backup/sync** -- checked directly (2026-08-29): the backup mechanism itself
(`appmage_storage_server/backup.py`) is plain file-based (D-Bus/homed-backed,
not btrfs-command-based); the 15-subvolume layout in
`persistent-storage-backup-sync-security-foundation.md` is a NOCOW-tuning and
backup-boundary *organizational* scheme sitting on top of it, not something
the backup logic shells out to `btrfs` for directly. So backup/sync should
mostly survive running against plain directories in a container (no real
btrfs available) -- the NOCOW performance tuning and NOCOW itself simply
wouldn't apply, which is a performance-only concession, not a correctness
break. Needs a real end-to-end test against an actual container once one
exists, not just this static-analysis conclusion.

# 5a. A Box's own ports

A Box's control and debug ports are closed to everything but its own service.

The Android Box keeps Android's debug bridge secured (`ro.adb.secure=1`, `ro.debuggable=0`) and connects no debugger
by itself (`configure_waydroid_cfg.py`, applied to a new Box and once to one an earlier version made). The managed
firewall drops connections from this computer to its debug port, TCP 5555, which also covers Linux Boxes: theirs start
on the host. In the other direction, what a Box, Android or a virtual machine reaches on this computer is in
[Guests of this computer](firewall-and-supernet-routing-policy.md#guests-of-this-computer). `GUEST_CONTROL_PORTS` in `appmage_dbus_server/firewall.py` lists such ports; add a guest's here when it
has one. A developer who attaches a debugger adds an outbound rule that allows port 5555 in Settings > Firewall, and
allows the computer inside Android.

# 6. The initrd `/etc` Setup Is a Non-Issue, Not a Port Target

`appmage-initrd-etc-setup.service` (mounts the raw `var` partition, ensures
`/var/lib/appmage` is a btrfs subvolume, bind-mounts a writable `/etc` over
the read-only EROFS root) is gated on `initrd-root-fs.target`/
`initrd-switch-root.target` -- both pure initrd-sequence targets that don't
exist in a container's systemd run at all (no kernel boot, no `switch-root`).
It will never fire in a container, needs no `ConditionVirtualization` guard,
and -- critically -- there is nothing to build in its place: a container's
`/etc` is just baked into the image with no read-only-root/writable-overlay
split to reconcile, so the entire problem this unit exists to solve doesn't
exist there. Confirmed, not assumed: don't spend implementation effort here.

# 7. Explicit Non-Goals (for now)

- GPU passthrough setup/configuration tooling for Incus (a real feature, but
  a separate task from getting a headless container working at all).
- Podman/Docker rootless mode specifically (assume rootful/privileged for the
  first working version; rootless is strictly harder and should be a
  follow-up once privileged works).
- Making every runtime (Android Boxes, Wine Boxes, remote-desktop
  signaling) work inside a nested container -- scope this spec to the base OS
  service graph (VoipService, AIAgentService, the web-runtime backend, remote
  sessions) first.
