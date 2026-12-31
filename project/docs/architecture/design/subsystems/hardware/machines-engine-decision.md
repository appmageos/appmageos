---
title: The engine under Machines
description: Incus, libvirt or QEMU started by us, compared for each need of our own development, with what is missing today and the smallest additions that close it.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: concept
document_stage: draft
---

# The engine under Machines

**Requirement.** AppMageOS must be good enough to develop AppMageOS on: test systems with graphics, installers with
Secure Boot and a security chip, containers and image builds, all in Machines. The question is whether Incus stands in
the way, and whether starting QEMU ourselves, with LXC and other formats below a layer of our own, would be better.

**Decision.** Keep Incus as the only manager of virtual machines and system containers, and Podman for app containers.
Incus starts the same `qemu-system-x86_64` we would start. Of the options our test tools give QEMU, most are settings of
Incus, and the others can be passed through it (`raw.qemu`, `raw.qemu.conf`, `raw.qemu.qmp.*`). What holds us back
today is not the abstraction: two small packages are missing in our image, the storage pool is too small, and our own
code uses little of what Incus offers.

A second manager, or a QEMU launcher in the product, is not needed for any requirement found here.

## 1. What this rests on

| Source | Version, date |
|---|---|
| Incus source and documentation | tag `v7.8.0`, commit `b2f925d31`, 2026-12-17 |
| Packages of our image | Arch snapshot 2026/12/20: Incus 7.8.0-1, QEMU 11.1.4-1, virglrenderer 1.3.0-2, edk2-ovmf 202611-1, libvirt 12.10.0-2 (not in the image) |
| Our code | `machines-daily` at `6d27e99e3`, on `next-0.4` |
| QEMU and Mesa documentation | [virtio-gpu](https://www.qemu.org/docs/master/system/devices/virtio/virtio-gpu.html), [Venus](https://docs.mesa3d.org/drivers/venus.html), read 2026-12-24 |

The image already carries Incus 7.8.0, so "would a newer Incus do it" is answered by the version we ship. Native-context
graphics came with 7.3.

Everything below comes from reading source, documentation and package contents. **No virtual machine was started for this
document.** The proofs in section 7 are NOT RUN, except the disk format check.

## 2. What our own tools give QEMU, and how Incus does it

Tools read: `run-vm.sh`, `cold-boot-vm.sh`, `vm-debug-boot.sh`, `boot-pendrive.sh`, `remote-vm/appmage-remote-vm-run`,
`just/remote-vm.sh`, `just/instance-*.sh`, `lib/vm-tpm.sh`, and the small boot capture scripts.

"Native" is a setting or call of Incus. "Raw" is a QEMU setting passed through Incus. "Product" says whether Machines
offers it now.

| What we use | QEMU option | Incus 7.8 | Product |
|---|---|---|---|
| Acceleration, processor | `-accel kvm -cpu host` | Native, always. No software emulation as a fallback | Yes |
| Nested machines | `-cpu host` | Native: on unless `security.nesting=false` | Yes |
| Memory, cores, name | `-m -smp -name` | Native: `limits.memory`, `limits.cpu` | Yes |
| Machine type | `q35`, `smm=on`, `vmport=off` | Native: q35, chosen by Incus; more by raw | Yes |
| Firmware with own variables | two `pflash` drives | Native, one variable store for each machine | Yes |
| Secure Boot, keys not enrolled (Setup Mode) | secboot firmware and an empty store, S3 off | Native: `security.secureboot=true`. The packaged store is empty, so a machine starts in Setup Mode | Switch only, state not explained |
| Secure Boot, enforced from the first start | store with keys | Native: `initial.secureboot.*` puts certificates in; variables can be read and changed later | No |
| Security chip | `swtpm`, `tpm-crb` | Native: `tpm` device, also `tpm-crb`. **Needs `swtpm`, which the image doesn't have** | Switch, can't work yet |
| New, empty chip | delete the state | Remove the device and add it again | No |
| Disk as a layer over an image | `qcow2` with a backing file | Native in another form: the image is unpacked once, each machine is a Btrfs snapshot of it | Yes |
| Layer over an image file that stays where it is | `-b image.raw` | Not possible: the image must be imported, which costs one full copy | No |
| Throwaway layer | temporary file | Native: `ephemeral`, or a snapshot that is restored | Yes |
| Enlarge a disk | `qemu-img resize`, `block_resize` | Native: `size` | Yes |
| Whole host drive as disk | `file=/dev/…` | Native: `disk` device with that source | No |
| Second disk, with a chosen serial | `virtio-blk-pci,serial=` | Native volume, `io.bus` `virtio-blk`, `nvme`, `virtio-scsi` or `usb`. Serial comes from the device name; another one by raw | No |
| Installer stick | `usb-storage,removable=true` | Native: `io.bus=usb`. The "removable" mark is not a setting; raw only | No |
| Plug and unplug a stick while running | `drive_add`, `device_add` | Native: disk devices can be added while running | No |
| Installer disc | `-cdrom` | Native: ISO as source | Yes |
| Boot order, firmware's own order | `bootindex`, none | Native: `boot.priority`, or `skip` for each device | Order only |
| Drive cache, slow drive | `cache=`, `aio=`, `block_set_io_throttle` | Native: `io.cache`, `limits.read`, `limits.write` | No |
| Graphics, clientless | `virtio-vga-gl`, `egl-headless` | Native: `gpu` with `gputype=native-context`. VirGL by raw, as we do now | VirGL |
| Several monitors, preferred size | `max_outputs`, `xres`, `yres` | Raw, on `[device "qemu_gpu"]` | No |
| Window on the desktop | `spice-app`, `-spice agent-mouse=off` | Native: SPICE socket. The mouse setting by raw, as we do now | Yes |
| VNC | `-vnc` | Raw. Not needed: the screen is read over SPICE | No |
| Clipboard | `vdagent` channel | Native, always there | Yes |
| Sound | `intel-hda`, `-audio` | Native `virtio-sound` over SPICE; not added when the system is marked as Windows, there by raw | Linux |
| USB device of the computer | `usb-host` | Native: `usb`. **Needs `qemu-hw-usb-host`, which the image doesn't have** | Switch, can't work yet |
| Tablet, keyboard, random numbers | `virtio-tablet-pci`, `virtio-rng-pci` | Native, always there | Yes |
| Network with forwarded ports | `-netdev user,hostfwd=` | Native in another form: bridge with NAT, `proxy` device | At creation |
| Private network between machines | `socket,mcast=` | Native: a bridge network without address translation; NICs can be added while running | No |
| No network | `-nic none` | Native: no NIC | No |
| Cable out, cable in | `set_link` | Native: `attached` on the NIC | No |
| Shared folder | `virtio-9p` | Native: `disk` with a path, virtiofs or 9p | Yes |
| Serial console, in and out | `-serial`, socket | Native: `console` with its log. The guest sees `ttyS0` | Terminal |
| Own kernel command line | keys typed into the boot menu | Native: `kernel.img` or `kernel.uki` in the machine's own volume with `boot.kernel.cmdline` | No |
| Guest commands | QEMU guest agent channel | Native with the Incus agent, which AppMageOS images don't start; SSH works; the QEMU agent channel by raw | SSH |
| Picture of the screen | `screendump` | Native: console screenshot | No |
| Keys, live QEMU questions | `sendkey`, `info …` | Not over the Incus API. Keys go over SPICE; for tests a second monitor socket by raw | No |
| Switch off, reset | `system_powerdown`, `quit` | Native: stop, force stop, restart | Yes |
| Another QEMU binary | `APPMAGE_VM_QEMU` | One for the whole computer (the installed one), not one for each machine | Not needed |

`raw.*` settings are for administrators: a restricted Incus project refuses them unless it is told otherwise. So nothing
an ordinary account needs may depend on them.

## 3. The other needs

| Need | Incus 7.8 | What is missing |
|---|---|---|
| Graphics for several Linux guests at once, AMD and Intel | Native: `native-context`. The computer keeps its card. Needs QEMU 11, virglrenderer 1.1 (AMD) or 1.3 (Intel `i915`), kernel 6.13 | Our code uses VirGL by raw settings. The packaged virglrenderer has the `amdgpu` and `i915` parts, marked experimental; none for Intel `xe` |
| The same on NVIDIA | No native context for NVIDIA in QEMU or virglrenderer. Venus (Vulkan) lists the NVIDIA driver from 570.86; with an Intel processor also kernel 6.16 and `honor-guest-pat=on` | Venus is built into the packages, but Incus has no setting for it: raw. Unproven here |
| A whole card for one machine | Native: `gpu` with `gputype=physical`; also `sriov` and `mdev` | IOMMU switched on at boot, a free second card, a check in Machines before it is offered. Our code has the device, no window for it |
| Graphics on Windows guests | Not with either; only a whole card | – |
| Snapshots | Native, instant on Btrfs. With memory only when `migration.stateful` is on, which excludes a graphics card | Code exists in the provider, no window or command |
| Disk images: qcow2, raw | Native: an image is a small metadata archive plus a qcow2; `POST /1.0/images`. Our own `package-incus-image.sh` makes one | A command and a window |
| VMDK, VDI, VHDX, VHD | `qemu-img`, already in the image, converts them to qcow2 | The same |
| OVA | A tar archive with a description and VMDK disks: unpack, read cores and memory, convert | The same, with size limits on what is unpacked |
| OCI and Docker images | Podman runs them now. Incus can too, with `skopeo` (26.5 MiB) and `umoci` (7.8 MiB) | Nothing. One engine for app containers is enough |
| LXC images | Native: the public image server, or a rootfs archive plus metadata. An LXC container on disk: archive its rootfs | A command |
| Windows 11 | Chip and Secure Boot native; Hyper-V settings are always on; an agent for Windows is in the image. The system must be marked `image.os=Windows`, or Incus treats it as Linux | `swtpm`; the mark; the virtio driver disc, since Windows Setup sees no disk without it; sound by raw; SPICE tools for the clipboard |
| Several accounts | Native: `incus-user` gives each account a restricted project, with its own network and folders of its home only. It allows `gpu` devices, so native-context graphics fits; USB devices are refused by default | Machines uses the administrators' socket; see [User home persistence](../storage/user-home-persistence.md) |

### Image import without `incus-migrate`

`incus-migrate` (22.6 MiB) left the image to save space, and it should stay out. It is an interactive program, reads only
raw, qcow2, VMDK and OVA, and copies through the migration protocol. `qemu-img` and the image call of the Incus API,
both present, cover the same formats and also VDI and VHDX. A converted file must stand alone: Incus refuses one that points
to a backing or data file, and so must our step before it, with the format named and not guessed.

Import needs space for the qcow2, the copy in the image store and the unpacked disk. It must check that first and remove
its own temporary file.

## 4. Three ways compared

| | Incus | libvirt | QEMU started by us |
|---|---|---|---|
| Machine speed | Same QEMU, same KVM | Same | Same |
| Disk speed | On Btrfs always through the computer's cache | Cache mode is free to choose | Free to choose |
| Added to the image | 351 MiB as packaged, about 182 MiB after what we remove; QEMU not counted | 60 MiB, next to Incus or instead of it | 2.3 MiB (`swtpm`) |
| System containers | Yes, full | A basic LXC driver, no images | No: LXC by hand, or none |
| App containers | Podman | Podman | Podman |
| Image server, image cache | Yes | No | To build |
| Snapshots, copies, sizes | Yes, containers and machines alike | Yes, machines | To build |
| Networks with address rules | Yes, and our isolated networks use them | NAT and bridges; rules of another kind | To build; bridges need root |
| Secure Boot, chip | Yes | Yes | Yes, as in our scripts |
| Shared graphics | Native context as a setting | Not in its 12.10 schema; VirGL yes | All, by hand |
| Whole card | Yes | Yes, the most complete | By hand |
| Other computers, clusters | Same API over TLS, clusters | Over SSH or TLS, no clusters | To build |
| Who runs as root | The Incus service. QEMU drops to an account without rights and has a system call filter | The service, or none in session mode, which has fewer network and device functions | Nobody, but bridges, USB, disks and cards then need a root helper of our own, with its own checks |
| Several accounts | One restricted project each | One service each in session mode | One process each |
| Upkeep | Update the package; monthly releases, a long-term line to 2031 | Update the package; one more XML model | Ours: start, crash recovery, hot-plug, migration between QEMU versions, security fixes |
| What we would lose | – | Containers, images, networks, clusters, our provider and its tests | The same, plus snapshots and storage |

The speed rows follow from the design. They are not measured; see section 7.

**libvirt** has the more complete description of odd hardware and would be a fair choice for virtual machines alone. It
would replace a working provider, bring no system containers, and today lacks the shared graphics we want most.

**QEMU started by us** looks free because our scripts already do it. Those scripts are for one developer: no accounts, no
rights checks, no recovery, ports on the local computer, files that belong to whoever ran them. Turning that into a
product means writing what Incus is.

## 5. What to add, behind the same Machines interface

Smallest first. Each step comes with its window, its `os-cfg` command and Assistant tool, a test and its guide.

1. **What the window already promises works.** Add `swtpm` (with `libtpms`, 2.3 MiB) and `qemu-hw-usb-host` (0.1 MiB) to
   the image. A build check compares the devices Machines offers with the programs and QEMU modules they need.
2. **Enough space.** The pool is made once as a 20 GiB file, and one development image takes 14 GiB, twice while it is
   imported. Machines shows how full the pool is and enlarges it (`size` on a pool in a file; it can't shrink again).
   A pool in a Btrfs subvolume of `/var` would share the free space; it needs a proof, and a way for existing computers.
3. **Open a disk image.** One step: check, convert with `qemu-img`, import, create. qcow2, raw, VMDK, VDI, VHDX, VHD, OVA.
4. **Machine options for tests.** Snapshots; Secure Boot as *off*, *Setup Mode* or *enforced*; a new chip; second disk; USB
   stick plugged in and out; monitors one to four; no network, private network, cable out; boot order from the firmware.
   Each is a typed field of the Machines specification. `raw.*` is written in one place in the provider, from
   checked values, never from a text a caller sends.
5. **`just instance` on Machines.** A third kind next to `vm` and `hardware`, used inside AppMageOS: create, start, stop, delete,
   list, chip, stick, network, monitor. `run`, `write`, `pull` and `logs` go over SSH to the address Incus reports, so
   they stay as they are. The QEMU scripts stay for other computers.
6. **Graphics by native context**, VirGL as the fallback, software after that. Chosen by driver and versions, and stated in
   the window. This removes raw settings from the common case.
7. **Windows 11**: the system mark, the driver disc, sound, clipboard, folders.
8. **Venus for NVIDIA** and **a whole card**, after a proof on real hardware.

Not to add: a QEMU launcher in the product, libvirt next to Incus, a second engine for app containers, `incus-migrate`.

**When to look again:** if Incus drops the raw settings, if a need can only be met by a QEMU built by us for one machine,
or if a measured disk or graphics result is clearly worse than the same QEMU started by hand.

## 6. What stays outside Incus

- **The try app on other systems** starts QEMU itself, because Incus runs on Linux only. It is a program for one
  machine, not a manager.
- **Boxes** stay Podman, Waydroid and Wine.
- **Image builds** run in Podman containers, through its `docker` command. Whether the whole build passes that way on
  AppMageOS is a proof of its own and doesn't depend on this decision.

## 7. Proofs

| Proof | Result |
|---|---|
| VMDK, VDI, VHDX, VHD and qcow2 converted to qcow2, content compared with the original by checksum (200 MB test disk, `qemu-img` 8.2.2) | PASS, all five the same |
| The packaged `qemu-img` 11.1.4 knows these formats | By its contents: yes. Not run |
| Secure Boot firmware and an empty variable store are where Incus 7.8.0 looks for them | By package contents and source: yes. Not run |
| `swtpm`, `qemu-hw-usb-host` missing | By the package dependencies of `mkosi.conf`: yes. Not checked on a running system |
| AppMageOS in Machines with Secure Boot enforced and a chip, installer from a USB stick | NOT RUN |
| Four monitors, SPICE and native context on AMD and Intel, two machines at once | NOT RUN |
| Venus with the NVIDIA driver | NOT RUN |
| Pool in a Btrfs subvolume | NOT RUN |
| Start time, disk and graphics speed: Incus, libvirt and `run-vm.sh` with the same image | NOT RUN |

The machine for these tests was fully used on the day of writing.

## Related

- [KVM/incus virtualization enablement](kvm-incus-virtualization.md)
- [Machines](../web-runtime/machines-app.md)
- [Dev instance tooling](../../../specs/dev-instance-tooling.md)
- [Container and virtualization support](../../../specs/container-and-virtualization-support.md)
