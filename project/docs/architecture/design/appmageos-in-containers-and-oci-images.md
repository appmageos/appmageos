---
schemaVersion: 1
id: architecture/design/appmageos-in-containers-and-oci-images
title: AppMageOS in containers and OCI images
description: Specification for the public try-it-in-the-browser service (many ephemeral AppMageOS containers on one host sharing the host GPU) and for running the whole AppMageOS system (systemd as PID 1, full service graph, desktop reached through our own WebRTC remote desktop using the host's GPU) in every container type possible for 0.4, plus the inventory of what changes, the pre-rebuild boot-path split and a phased plan.
guide: architecture
version: 0.1.0
created: 2026-12-17T05:19:41.049Z
updated: 2026-12-17T06:30:00.000Z
tags: [containers, oci, podman, docker, incus, nspawn, kubernetes, wsl, remote-desktop, gpu]
links: []
last_updated: 2026-12-25
maturity: planned
document_stage: draft
---
# AppMageOS in containers and OCI images

**Status:** draft specification, 2026-12-17. Requirements are as of
2026-12-17. Nothing here is implemented. Tracked as two pieces of work:
the pre-rebuild boot-path split and the container profile and
packaging, for 0.4.

This document supersedes §6 of
[Container and Virtualization Support](../specs/container-and-virtualization-support.md)
("the initrd /etc setup is a non-issue"). That conclusion was wrong: a
container still needs the writable `/etc` backed by `/var` and the factory
materializer, or vendor files never converge and machine-owned files are lost
whenever the container is recreated from a new image tag (§7.2).

## 1. Requirements

| ID | Requirement |
|---|---|
| R1 | **Screen access is required.** A containerized AppMageOS is a full desktop, not a headless service bundle. |
| R2 | **The container uses the host's graphics.** The default is GPU rendering through a host DRM render node (`/dev/dri/renderD*`) with DMA-BUF buffers. Software rendering is a fallback only, and the person is told when it is in use (no silent substitute, [first-run spec](../specs/first-run-experience-and-connectivity.md)). |
| R3 | **Interaction goes through our own remote desktop**: the existing WebRTC path (PipeWire + GStreamer + webrtcbin + Wayfire, `appmage-streamd`/`appmage-remote-inputd`). Screen, pointer, keyboard, desktop audio out and microphone in, both directions. No host Wayland/X11 socket sharing is required. |
| R4 | **Reachable** from a browser on the same host, from OSPortal, and from another AppMageOS (Machines), with authentication and multi-user. |
| R5 | **0.4 ships every container type that is feasible**: OCI image (Docker and Podman, rootful and rootless), systemd-nspawn/machinectl, Incus/LXD system container, Kubernetes, WSL2. Anything infeasible is listed with the reason (§3). |
| R6 | **One image tree.** The container is built from the same `mkosi.extra` tree and the same `/usr` as the disk images. No forked service graph; container differences are runtime conditions and one start program. |
| R7 | **Boot-path changes land before the next image rebuild**; container-only additions come after (§10). |
| R8 | **First deliverable: the public "try it in the browser" service** (§1A). Many concurrent, ephemeral AppMageOS sessions on **one** host, each in its own container sharing the host GPU directly, driven through our remote desktop in the visitor's browser, with nothing to install. It ships as early as possible after the 0.3 rebuild. |

### 1.1 Non-requirements

- Local physical-seat login inside the container (greetd on a VT, Wayfire DRM
  backend, libinput). A container has no VT, no seat devices and no udev
  (§2.3). Screen access is the remote desktop (R3), on the host too.
- Installing AppMageOS to a disk from inside a container.
- Secure Boot, TPM sealing and LUKS inside the container (§7.4 says what
  replaces them).
- ARM64 images. The image is x86_64 only today (`intel-ucode`, `amd-ucode`,
  incus agents). ARM64 is a separate decision.

## 1A. Deliverable 1: try AppMageOS in the browser, many sessions on one host

### 1A.1 What it is

A visitor opens the public try page, waits a few seconds, and gets a full
AppMageOS desktop in the browser tab: screen, pointer, keyboard, desktop audio
and microphone, through our WebRTC remote desktop. The session runs in a
container on one host and is destroyed when it ends. Nothing is installed on
the visitor's machine.

It plugs into the existing work rather than replacing it:

- **Scheduling, invites, budgets, UX states, abuse rules, reaper:**
  Try AppMageOS in the Cloud. The
  container becomes a new placement kind on a **dedicated host**, next to
  today's Incus VM (`runtimeType: 'incus-vm'`, `gpu: {type: 'virgl'}`, streamd
  source `spice-vm`). Machines already knows `runtimeType: 'incus-container'`.
- **Streaming:** the container streams **its own** private session through
  `appmage-streamd`, exactly like that spec's cloud-VM path (§5.4 there: "a
  cloud VM streams its own headless session … not SPICE"). The browser client,
  OSPortal signaling, TURN and the display-target/resize contract are
  unchanged ([Unified Remote Streaming](subsystems/core/appmageos-unified-remote-streaming-architecture.md)).
- **Provisioning:** the existing provisioning plan with a one-time joining key
  and the portal URL taken from the portal's configured server URL (OSPortal URL
  rule) is delivered as a systemd credential (§7.16) instead of via
  `/dev/incus/sock`.
- **Image:** `scripts/package-incus-image.sh` gains a container output
  (Incus system-container image: `metadata.yaml` + rootfs) next to the qcow2
  it makes today.

### 1A.2 Why containers, not VMs, for density

A VM needs a virtual GPU (virgl, Venus or native context) and its own kernel,
page cache and fixed memory reservation. A container shares the host kernel,
page cache and the **same** read-only image layers, and uses the host GPU
directly through `/dev/dri/renderD128`: no virtio-gpu translation, no guest
kernel, no second copy of Mesa state per session. Memory is charged per
container by actual use (cgroup), not by a fixed VM size.

### 1A.3 Density: estimate and measurement

**Estimate per active session** (to be replaced by measurements; nothing here
is measured yet):

| Resource | Estimate | Main consumers | Notes |
|---|---|---|---|
| RAM | 1.5–2.5 GiB | system-ui-server and user-session-server (Bun), WebKit shell and web processes, Wayfire, PipeWire, streamd, Python D-Bus servers | Shared image pages counted once. ClamAV, indexers and other heavy background services must be **off** in try sessions. |
| CPU | ~0.2 core idle, 1–2 cores active with hardware encode; +1–2 cores with software x264 at 1080p30 | WebKit, Bun, encoder | Damage-driven capture keeps idle cost low. |
| GPU memory | ~200–500 MiB | WebKit Skia GPU, Wayfire buffers, encoder surfaces | Per-session viewport cap (e.g. 1920×1080) bounds it. |
| Encode | 1 session each | H.264 (or AV1/VP9 where the browser allows) | Usually the real limit (§1A.4). |

Rough ceiling for a 64 GiB, 16-core host with one GPU: about 15–25 active
sessions by RAM/CPU, before the encoder limit applies.

**Measurement (required before setting `maxTrialSlots` for container hosts):**
a `just` recipe that ramps N containers (1, 2, 4, 8, …) on the target host,
attaches a headless WebRTC receiver per session that replays a fixed
interaction script (open apps, scroll a page, type, play a short video), and
records per session: `memory.current`/`memory.peak` and `cpu.stat` from each
container's cgroup, GPU memory and engine busy (`intel_gpu_top`, `amdgpu_top`
or `nvidia-smi`), encoder sessions in use, delivered fps, input-to-frame
latency and dropped frames from the receiver. The slot count is the largest N
where p95 fps and latency stay within the remote-desktop quality targets, minus
headroom. Extends `just profile-session-services measure`, not a second tool.

### 1A.4 The likely bottleneck: hardware video encode

| GPU | Concurrent encode limit | Source |
|---|---|---|
| NVIDIA GeForce (consumer) | Capped by driver: 8 per system in Video Codec SDK 12.2+ notes; reported 12 from driver 590 on (secondary source) | NVENC Application Note; Jellyfin known-issues page |
| NVIDIA workstation/data-centre | No session cap; bounded by encoder throughput | NVENC Application Note |
| Intel Arc / Quick Sync (VA-API) | No theoretical cap; bounded by hardware and software throughput | Intel support article |
| AMD VCN (VA-API) | No published cap found; throughput-bound | — (to measure) |

Consequences:

- Prefer an **Intel Arc or AMD** GPU for the try host: no session cap, works
  with our Mesa + `gst-plugin-va` path, no proprietary userspace in the image.
  NVIDIA consumer cards cap the host at 8–12 hardware-encoded sessions and
  need the NVIDIA userspace injected (§4.2).
- Throughput still runs out: each 1080p30 stream uses a share of the encode
  engine. The benchmark (§1A.3) finds the real number.
- Above the hardware budget, the scheduler either refuses new sessions (with
  the try page's existing "busy" state) or admits a session with software
  encode at a lower resolution/frame rate if CPU headroom exists. Never
  silently; the operator decides the policy.

### 1A.5 Pre-warmed pool and session lifecycle

- **Warm pool:** the host keeps K containers booted to "private-session
  greeter ready" with no user (K set by the operator; default 2). Assignment
  injects the trial identity and returns signaling details in about a second.
  The pool refills in the background. Each warm container costs its idle RAM,
  so K is part of the density budget.
- **Start without a password:** the trial user is created from the
  provisioning credential and signed into the private session by a one-time
  session token from the scheduler, never a typed or stored password.
- **Limits per container:** `memory.max`, `memory.swap.max=0`, `cpu.max`,
  `pids.max`, IO weight/limits, a size-capped ephemeral `/var` (tmpfs or a
  quota'd volume), one render node, viewport cap, session TTL and idle timeout
  from the try spec, encoder slot reserved at admission.
- **End and cleanup:** TTL, idle timeout, visitor leaves, or the kill switch →
  stop the container (`SIGRTMIN+3`, short grace), delete it and its volume,
  release the encoder slot, report to the ledger. A host-side reaper deletes
  anything labelled as a trial that has no live record (same rule as the VM
  reaper). No session data survives.

### 1A.6 Isolation for untrusted visitors

A try session gives an anonymous person a full desktop with a terminal, so
assume arbitrary code runs inside. The container must hold up against that.

- **Unprivileged only:** Incus unprivileged containers or Podman with
  `--userns=auto` (rootful daemon, per-container ID range). Never
  `--privileged`, never host root mapped.
- **Devices:** only `/dev/dri/renderD128` (never the primary `card*` node),
  no `/dev/kvm`, no `/dev/fuse`, no binder, no USB, no sound devices.
- **Syscalls:** default seccomp plus denials for `bpf`, `perf_event_open`,
  `userfaultfd`, `kexec_*`, `keyctl`/`add_key`, `io_uring_*`, `ptrace` across
  the container, mount of new filesystem types; no nested user namespaces
  (so no Boxes, no Flatpak) in try sessions. Boxes/Machines/Install show "Not
  available in the online trial".
- **Network egress:** host-side nftables per container: no access to the host,
  the LAN, link-local/metadata addresses or other trial containers; outbound
  internet only through allowed ports, SMTP blocked, per-container bandwidth
  and connection-rate limits; DNS through the host resolver with logging only
  as permitted by the try spec's privacy rules.
- **Accounts and secrets:** no operator credentials in the container; AI through
  the trier's own budget as in the try spec §10.
- **Residual risk:** the shared host kernel and the GPU kernel driver (render
  node ioctls) are the attack surface. Mitigations: keep the host kernel and
  Mesa/driver current, one host dedicated to the try service with nothing else
  of value on it, and monitoring for anomalous load.

**When to use a VM instead:** when policy requires a separate kernel per
visitor (for example the public service opens beyond signed-in, invited
visitors), when a GPU driver CVE is open without a fix, or on hosts whose GPU
driver must not be exposed to untrusted code. Then use the existing Incus/QEMU
VM path with the best available shared-GPU mode (below), at lower density.

### 1A.7 Hypervisors for shared host graphics (if a VM is needed)

| | QEMU (Incus uses it) | Cloud Hypervisor | crosvm |
|---|---|---|---|
| Shared host GPU for many guests | Yes: virgl (OpenGL, what we use now), Venus (Vulkan), **DRM native context** (AMD: host Linux 6.13+, virglrenderer 1.1+, guest Mesa 25.0+; Intel: virglrenderer 1.3+, guest Mesa 26.1+), gfxstream | **No upstream virtio-gpu.** Whole-GPU VFIO passthrough only (one guest per GPU). Out-of-tree patches attach crosvm's GPU device over vhost-user; upstreaming is doubtful | Yes: virtio-gpu with virglrenderer and gfxstream, cross-domain; the reference implementation of much of this stack |
| Integration with what we have | Incus, Machines, `streamd` `spice-vm` source, try spec | None | None (own orchestration needed) |
| Overhead / attack surface | Larger device model | Small, Rust, fast boot | Small, Rust, sandboxed devices |
| Fit for the try service | **The VM fallback** (native context when host and guest meet the versions) | Not suitable: no shared GPU, so no density | Technically strong, but would need a new orchestration and streaming integration; not worth it while QEMU native context exists |

Short answer to "Cloud Hypervisor vs QEMU with shared host graphics": Cloud
Hypervisor cannot share one GPU across many guests upstream, so it loses on
exactly the axis this service needs. Containers are the density path; QEMU with
native context is the isolation fallback.

### 1A.8 Fastest path to a first working version

1. **Before the 0.3 rebuild (inert on disk boots):** the boot-path split's entry point,
   **plus** `appmage-container-init` and the `ConditionVirtualization`
   drop-ins of §7. Then the 0.3 image already contains everything a container
   needs, and the try container image can be **packaged from the 0.3 disk
   image** (extract root and var partitions into a tree) with no second image
   build.
2. **After the rebuild, Try-C1 (≈16–24 agent-hours):** package script →
   Incus system-container image; dedicated-host placement kind
   `incus-container` with GPU device, limits, egress rules and labels;
   provisioning credential + one-time session token; streamd private-session
   source; reaper. One host, no warm pool, hard slot cap from a first
   small benchmark.
3. **Try-C2 (≈10–16):** warm pool, full density benchmark, encoder-slot
   accounting, software-encode overflow policy, seccomp profile tightening,
   operator view of per-host slots.
4. **Try-C3:** VM fallback with QEMU native context where required (§1A.6).

## 2. Research basis (sources at the end, §13)

### 2.1 Output formats

mkosi has `Format=directory`, `tar`, `oci` and `oci-archive` (OCI added in
v24; `OciLabels=`/`OciAnnotations=` in v27). The repository builds with
`mkosi 27~devel`, so `Format=oci` is available. The man page does not document
the OCI config's entrypoint; the build must set or verify `Cmd`/`Entrypoint`,
`StopSignal=SIGRTMIN+3` and labels itself (§8.1) and test the result with
`podman inspect`.

`portable`, `sysext` and `confext` are extension formats for a host that
already runs systemd. They do not carry a whole OS (§3, portable services).

### 2.2 Running systemd as PID 1 in a container

From systemd's Container Interface and the runtimes' docs:

- The manager sets `container=<name>` in PID 1's environment; this is what
  makes `ConditionVirtualization=container` and `systemd-detect-virt -c` work.
  systemd copies it to `/run/systemd/container`.
- `/sys`, `/proc/sys` read-only (`/proc/sys/net` writable with a network
  namespace); `/dev` a private tmpfs with the basic nodes; mounts shared.
- cgroup v2: the container gets a delegated subtree (`Delegate=yes` scope or
  service). Podman mounts `/sys/fs/cgroup` writable on v2.
- **Keep `CAP_SYS_ADMIN` and `CAP_MKNOD`.** Without them systemd silently drops
  `PrivateTmp=`, `ProtectSystem=`, `ProtectHome=` and `PrivateNetwork=`, and
  logind cannot mount `XDG_RUNTIME_DIR`. A user namespace is the safe way to
  give them.
- Never pass the audit capabilities; audit is not namespaced.
- Shutdown is `SIGRTMIN+3` to PID 1.
- `container_uuid` seeds `/etc/machine-id` when it is empty.
- Credentials: `$CREDENTIALS_DIRECTORY` (`/run/host/credentials` recommended),
  `NOTIFY_SOCKET` (`/run/host/notify`).
- In a container systemd reads its "kernel command line" from PID 1's own
  arguments, not the host's `/proc/cmdline`, so existing
  `ConditionKernelCommandLine=` lines (for example `home.mount`) evaluate
  against the container.

**Podman** `--systemd=always` (default `true` activates when the command is
`/sbin/init`/`systemd`): mounts tmpfs on `/run`, `/run/lock`, `/tmp`,
`/var/lib/journal`, mounts cgroup v2 writable, sets `container_uuid` and stop
signal `SIGRTMIN+3`. Works rootful and rootless.

**Docker** has no systemd mode. It works with `--tmpfs /run --tmpfs /run/lock
--tmpfs /tmp`, `--cgroupns=private` (default on v2) plus a writable delegated
cgroup, `--stop-signal SIGRTMIN+3`, `-e container=docker`, and in practice
`--privileged` or `--cap-add SYS_ADMIN` plus a seccomp/AppArmor profile that
permits mounts. Bind-mounting the host cgroup tree while using a cgroup
namespace does not work.

**systemd-nspawn** is the reference implementation of the interface and can
boot a GPT disk image directly (`--image=`, it dissects root and var by
partition type) or a directory/OCI tree. `machinectl` manages it.

**Incus/LXD** system containers run systemd as PID 1 natively, unprivileged
via user namespaces, with `security.nesting`, GPU devices and (since Incus
6.18, Oct 2025) `systemd.credential.*` keys. Incus also runs OCI images as
application containers (since 6.3).

**Kubernetes**: user namespaces for pods (`hostUsers: false`) are GA in v1.36
(Apr 2026); Dynamic Resource Allocation for devices is GA in v1.34 (Sep 2025)
with NVIDIA and AMD GPU DRA drivers. Running systemd as PID 1 in a pod has no
first-class support: it needs a writable delegated cgroup and `SYS_ADMIN`,
which means a privileged pod or a user-namespaced pod with a permissive
security profile.

**WSL2** imports a rootfs tarball (`.wsl` = renamed tar) with
`/etc/wsl-distribution.conf` and `[boot] systemd=true` in `/etc/wsl.conf`.
WSL2 is a lightweight VM with Microsoft's kernel, so `systemd-detect-virt`
reports `wsl`, not a container. GPU is `/dev/dxg` with Mesa's d3d12 driver; no
DRM render node is created, so wlroots cannot use the GPU there (reports show
llvmpipe fallback).

### 2.3 udev, logind, homed in containers

- `systemd-udevd` refuses to run when `/sys` is read-only, so device units
  never appear. Any unit that `Requires=` a `.device` hangs until timeout.
- logind works (sessions, `user@.service`, `XDG_RUNTIME_DIR`), but seats have
  no devices. Remote private sessions already use PAM + logind sessions with
  no VT ([Remote Desktop Architecture](subsystems/core/supernet/remote-desktop-architecture.md)),
  which is exactly the container case.
- homed: `home.create.*` credentials (systemd 256) can create the first user at
  boot. `directory` and `subvolume` storage need bind mounts and, where the
  kernel allows, idmapped mounts (`CAP_SYS_ADMIN` in the container's user
  namespace). homed falls back to no idmap when unsupported. A rootless
  container's volume may be on a filesystem that cannot be idmapped from
  inside that namespace; this needs a test per runtime (§11 Q2).

### 2.4 Wayland compositor without a display

- wlroots `WLR_BACKENDS=headless` needs no display. With a render node it uses
  GLES2 (or Vulkan) on the GPU and DMA-BUF. With none it falls back to Pixman.
- Wayfire 0.10 (Aug 2025) added Pixman and Vulkan renderers; plugins that call
  GL directly (blur, cube, wobbly, some animations) are disabled automatically
  on non-GLES renderers. 0.11 (Jul 2026) extended Vulkan, not Pixman.
- WebKitGTK renders with Skia on the GPU by default (2.46+); a CPU Skia path
  exists. Without a GBM device WebKit must use shared-memory buffers. Both are
  untested on our shell (§11 Q4).
- A render node is all a container needs for a GPU Wayland session; no
  KMS/primary node, no privileges beyond device access.

### 2.5 How others do it

- **bootc** (Fedora/RHEL image mode) ships the *host* OS as an OCI image and
  converts it to disks. It is the opposite direction (OCI → bare metal). Its
  composefs backend is still experimental. We keep our signed A/B
  EROFS+verity+UKI path for hardware; an OCI registry may later also carry
  host updates (§12).
- Desktop-in-container images commonly ship a Wayland session rendered on a
  passed-through render node and streamed to a browser. That matches our R2+R3
  design; we use our own WebRTC stack, not a third-party streamer.

## 3. Container types for 0.4 (R5)

One OCI image is the source; other formats are derived from the same tree.

| # | Type | Delivery | Privilege | GPU hand-in | Status for 0.4 | Limits |
|---|---|---|---|---|---|---|
| T1 | **Podman, rootful** | OCI image | root on host, user namespace recommended (`--userns=auto`) | `--device /dev/dri/renderD128` (or CDI `--device <vendor>/gpu=…`) | **Ship, primary** | Boxes nesting needs `/dev/fuse` and enough subuids (§7.13) |
| T2 | **Podman, rootless** | OCI image | none on host | `--device /dev/dri/renderD128 --group-add keep-groups`; user must be in `render` | **Ship** | No `/dev/kvm` Windows VMs unless user can open it; nested rootless Boxes need a subuid range larger than 65536 (§7.13); network is pasta (no inbound unless published) |
| T3 | **Docker Engine** | OCI image | `--privileged`, or `--cap-add SYS_ADMIN` + seccomp/AppArmor profile we ship | `--device /dev/dri/renderD128`; NVIDIA via CDI when enabled in daemon config | **Ship** (documented `docker run`/compose file) | No systemd mode: we ship the exact flags; unprivileged default Docker is not supported (systemd needs `SYS_ADMIN`) |
| T4 | **Docker Desktop / Podman machine (Windows, macOS)** | OCI image, runs in their Linux VM | as T3 | Windows (WSL backend): `/dev/dxg` only → software; macOS: none | **Ship, software rendering, labelled** | x86_64 image: Apple Silicon only via emulation, not supported |
| T5 | **systemd-nspawn / machinectl** | OCI tree, `.tar` for `machinectl import-tar`, or the raw disk image directly | root on host; `--private-users=pick` | `--bind=/dev/dri/renderD128 --property=DeviceAllow='char-drm rw'` | **Ship** (also our dev/CI target) | — |
| T6 | **Incus / LXD system container** | Incus image (`metadata.yaml` + rootfs tar) | unprivileged by default | `incus config device add <c> gpu gpu` (`gputype=physical`, by PCI/vendor id) | **Ship** | Nesting Boxes needs `security.nesting=true`; Windows VMs need `/dev/kvm` passed |
| T7 | **Kubernetes** | OCI image + example manifests (StatefulSet + PVC for `/var`) | privileged pod, or `hostUsers: false` with `SYS_ADMIN` and an unconfined/Localhost seccomp profile | DRA ResourceClaim (v1.34+) or the vendor device plugin; render node exposed | **Ship as preview** | No first-class systemd support; one session pod per StatefulSet replica; ingress for the local web entry (§5.3) |
| T8 | **WSL2** | `.wsl` rootfs tar | WSL VM (it is VM-shaped) | `/dev/dxg` has no render node → Pixman/CPU path | **Ship if the software path qualifies** (§11 Q4) | Not a container to systemd (`wsl`); networking and `/etc/resolv.conf` are WSL's (`[network]` settings) |
| T9 | **Incus OCI application container** | same OCI image | as T6 | as T6 | Covered by T6/T1 | Use the system-container form; the app-container form adds nothing |

**Infeasible or out of scope, with reasons**

- **systemd portable services** (`portablectl attach`): a portable image runs
  one or a few services on the host's systemd, sharing its `/etc`, users and
  session manager. AppMageOS needs its own PID 1, logind, homed, D-Bus system
  bus and user managers. Not a fit for the whole OS. Individual daemons could
  later ship as portable images; not a 0.4 goal.
- **sysext/confext**: extend an existing host; not a container.
- **Unprivileged Docker with the default seccomp profile and no `SYS_ADMIN`**:
  systemd as PID 1 loses its sandboxing and logind cannot create runtime
  directories. Not supported; T3's flags are required.
- **Kubernetes on managed platforms that forbid privileged pods and user
  namespaces** (some hosted offerings): impossible there; documented, not a
  defect.
- **Physical-seat GUI inside the container** (§1.1): needs VT, KMS master and
  udev seats; out of scope by design.

## 4. Graphics (R2)

### 4.1 Rendering path

```
host GPU ── /dev/dri/renderD128 (passed in) ── wlroots headless + GLES2/Vulkan
         ── Wayfire private session ── WebKitGTK (Skia GPU, DMA-BUF)
         ── xdg-desktop-portal-wlr ScreenCast ── PipeWire DMA-BUF
         ── appmagepipewiresrc ── VA-API encode (gst-plugin-va) or x264 ── WebRTC
```

The private-session PAM helper already selects the first accessible
`/dev/dri/renderD128..191` and sets `WLR_RENDER_DRM_DEVICE`
(`subsystems/web-runtime/remote-sessiond/pam_session.c` `configure_renderer`).
Containers use that path unchanged.

### 4.2 Detection and hand-in

- **Hand-in is the container manager's job** (table in §3). We ship the exact
  flags per runtime and a `appmage-container doctor` check (§8.3).
- **Inside**, `PlatformCapabilityService` gains the virtualization state
  planned in [Container and Virtualization Support §2](../specs/container-and-virtualization-support.md)
  (`{kind: "container", name}`), plus a graphics probe: render node present,
  readable by the session user, driver name (`drmGetVersion`), VA-API encode
  entry points (`vainfo`-equivalent). One signal, consumed by Settings, the
  remote-desktop encoder choice and the first-run notice.
- **Permissions:** the render node's group inside the container must map to
  the session user's groups. The container start program (§8.2) adds the
  node's GID to a `render` group that session users belong to; rootless
  Podman needs `--group-add keep-groups`.
- **NVIDIA proprietary:** needs the matching userspace driver inside the image
  (we ship Mesa only) via CDI injection from the NVIDIA container toolkit.
  Qualify separately; until then NVIDIA hosts get the fallback with a notice.

### 4.3 Fallback

No render node, or one that fails to initialise → Wayfire on Pixman, WebKit on
CPU Skia with shared-memory buffers, x264 software encoding. The desktop shows
a translated, persistent notice ("Running without graphics acceleration") and
Settings explains how to pass the GPU in. GL-only Wayfire plugins are disabled
by Wayfire itself; our own plugins must declare and test their behaviour on
Pixman (§11 Q4). Software mode is never chosen silently when a render node is
present but failing: that is an error with a reason.

## 5. Interaction and access (R3, R4)

### 5.1 One path: our remote desktop

Every container desktop is a **private remote session** as specified in
[Remote Desktop Architecture](subsystems/core/supernet/remote-desktop-architecture.md):
PAM + logind session, headless Wayfire, PipeWire capture through the portal,
`appmage-remote-inputd` using `zwlr_virtual_pointer_v1` and
`zwp_virtual_keyboard_v1` (no `/dev/uinput`, so it works unprivileged),
desktop audio from the sink monitor, microphone from the browser into a
PipeWire virtual source. No host Wayland/X11 socket is used.

Audio inside the container has no ALSA devices; PipeWire's dummy driver plus
our virtual sink/source are the only nodes, which is what the stream needs.

### 5.2 Ways to reach it

| Entry | Signaling | Needs internet | Auth | Status |
|---|---|---|---|---|
| **OSPortal** (browser anywhere) | OSPortal AgentManager over the machine agent's outbound connection, TURN when needed | yes | AppMage account + machine enrolment, then OS password over the DTLS channel | Exists; container needs enrolment at first start (§7.15) |
| **Another AppMageOS (Machines app)** | same as OSPortal, or the AppMage mesh when both machines are on it | yes (portal) / mesh | account + OS login | Exists for VMs; same code |
| **Browser on the same host or LAN** | **new:** a local signaling endpoint in the container that serves the existing browser client and relays SDP/ICE locally | no | OS login over the DTLS channel; endpoint protected by a one-time pairing code printed to the container log and a TLS certificate generated at first start | **New work (Phase 3)** |

The local entry is needed because a container on a laptop or an air-gapped
server must be usable without OSPortal. It reuses the existing browser client
and signaling protocol; it is a second transport for the same messages, not a
second viewer. It listens on one TCP port (proposed 8443, configurable via a
credential), UDP for WebRTC media on a published range, or ICE-TCP on the same
port when only one port is published. Exact port policy: §11 Q6.

### 5.3 Ports and publishing

- OSPortal path: no inbound ports (outbound only).
- Local path: publish 8443/tcp (+ an optional UDP range). Kubernetes uses a
  Service + Ingress for the HTTPS part; media over ICE-TCP or TURN.

### 5.4 Multi-user

The remote-desktop design already supports several private sessions for
different users at once (one Wayfire, PipeWire and input worker per session).
Concurrent sessions for the same UID stay unsupported (existing limit). Each
session uses the shared render node; the encoder may fall back to software
when hardware encode sessions are exhausted (capability-gated, never silent).

### 5.5 Shadow mode

There is no physical session to shadow in a container. "Shadow" attaches to an
existing private session (support scenario), with the same consent rules.

## 6. What "container mode" is

One switch, detected, never configured by hand:

- **Detection:** `systemd-detect-virt --container` ≠ `none`, or the start
  program's marker `/run/appmage/container` (written before systemd starts).
  WSL is detected as `wsl` and treated as container mode for this document's
  purposes (it has no initrd, no A/B, no physical seat).
- **Unit gating:** `ConditionVirtualization=!container` drop-ins on units that
  cannot work (§7 table) and a `appmage-container.target` pulled in only in
  container mode for container-only units. WSL gets an explicit
  `ConditionVirtualization=!wsl` where needed.
- **Application awareness:** the platform-state payload (§4.2) hides the
  installer, disk/encryption/update-slot UI and power actions that make no
  sense, and shows container equivalents.

**Built for 0.4:** these units have `ConditionVirtualization=!container`, checked by
`scripts/check-package-profiles.sh`: systemd-firstboot, greetd, iwd, bluetooth, upower,
power-profiles-daemon, podman (with its restart, auto-update and clean-up units), and our installer, live account
and Incus display watcher. `systemd-machine-id-commit` does run: it keeps the machine ID, or every start of a
container would be a first start again. On a computer or in a virtual machine nothing changes.

Memory and processor figures: under Incus, `lxcfs` (part of the image) shows the container its own limits, so the
panel is right without code of ours. Other container programs show the host's figures.

## 7. Subsystem inventory

Classification: **works** as-is · **switch** needs a container-mode switch or
condition · **redesign** needs a different mechanism · **unsupported** in
containers (with reason).

| # | Subsystem | Class | In a container today | Change |
|---|---|---|---|---|
| 7.1 | initrd: var unlock, var mount, live RAM /var, subvolume, `/etc` bind, materializer, account lock (`appmage-initrd-etc-setup`, `appmage-initrd-var-unlock`) | **redesign** (split) | Never runs: no initrd. `/etc` is whatever the image layer holds; no convergence, machine files die with the container | Boot-path split: initrd keeps drive work only; one entry point `appmage-root-setup --root <dir> --var-mode <persistent\|live\|auto>` does the rest; the container start program calls it (§8.2). **Pre-rebuild.** |
| 7.2 | `/etc` materialization (`appmage-etc-sync`) | **switch** | Not run | Called by the start program with `--root /`. `/etc` bound from `/var/lib/appmage/etc` (needs `SYS_ADMIN` in the container's mount namespace; T1–T3/T5–T7 have it). Runtime-provided files `/etc/resolv.conf`, `/etc/hosts`, `/etc/hostname` (Docker/Podman bind-mount them) must be re-bound over the new `/etc` after the bind, or they are hidden: the start program does this. Add them to the machine-owned list as "runtime-provided" so the materializer never writes them. |
| 7.3 | `/var` persistence | **switch** | Image layer `/var`; lost on recreate | `/var` is a volume. The disk image ships the initial `/var` in the var partition (`20-var.conf CopyFiles=/var:/`); a container volume starts empty, so the build also stores that seed at `/usr/share/factory/var` (container profile only) and the entry point seeds an empty volume from it. No volume → `--var-mode live` (tmpfs-like, ephemeral, clearly labelled). btrfs-only steps (subvolume, NOCOW, squota) run only when `/var` is btrfs. |
| 7.4 | Secure Boot, TPM, LUKS var, recovery key, disk protection, `appmage-efi-boot-reconcile` | **unsupported** (not applicable) | EFI reconcile already `!container`; others would fail | Gate `appmage-disk-protection-firstboot` etc. off. Replacements: image integrity = signed OCI image (sigstore/cosign signature verified by the host's `policy.json`, or our release signature on the archive); data at rest = the host's volume encryption; secrets = systemd credentials. Settings shows "Managed by the container host". |
| 7.5 | A/B updates (`system_update.py`, slots, verity, UKI, delta chunks), `appmage-os-update-check` | **redesign** | Would search for partitions and fail | Gate off in container mode. Update = pull the new tag and recreate with the same volumes (Podman `io.containers.autoupdate=registry` label + `podman auto-update`; Incus `image refresh`; Kubernetes rollout). Settings › Updates shows the running tag and the newer release from the portal's release feed (via `OSSupernet.getPortalUrl()`), and the command to update. First start after a tag change runs the same migrations and materializer as an A/B switch; rollback = previous tag, same "machine-owned files kept, vendor files converge" semantics. |
| 7.6 | systemd-homed homes | **switch** | Unknown per runtime | Container default storage `directory` on the `/var` volume (already in `HOME_STORAGES`); `subvolume` when `/var` is btrfs and allowed. Spike per runtime (§11 Q2). Fallback if homed cannot activate homes in a runtime: refuse with a clear message, not a silent plain-passwd user. |
| 7.7 | greetd, login shell, live autologin (`appmage-live-session`), Plymouth, `appmage-plymouth-handoff`, `appmage-compositor-prepare` | **switch** | greetd needs VT 7 → fails | Gate greetd and live autologin off; Plymouth units already skip containers upstream and the handoff is `ConditionPathExists=/run/plymouth/pid`. Login is the remote private-session greeter (§5). |
| 7.8 | Wayfire + WebKit shell | **works** in a private session; **switch** for renderer | Headless backend path exists | GPU via render node (§4); Pixman/CPU fallback must be qualified; our Wayfire plugins audited for Pixman. |
| 7.9 | Remote desktop (`appmage-streamd`, remote-session units, inputd, media workers) | **works** (core of the design) + **new** local signaling | — | Local signaling endpoint (§5.2); start a ready private-session greeter on container start. |
| 7.10 | Audio (PipeWire, WirePlumber, rtkit) | **works** | No devices | Virtual sink/source only; rtkit may lack `SYS_NICE` (harmless; log once). |
| 7.11 | Networking: systemd-networkd, iwd, resolved, firewall, mesh | **switch** | `20-wired.network` matches `eth*` and would run DHCP on the runtime's pre-configured `eth0`, removing foreign addresses and breaking the network | Container mode: networkd does not manage links the runtime configured (`Unmanaged=yes` for `eth*` under `ConditionVirtualization=container`, keep `host0` DHCP for nspawn); iwd off; resolved off where the runtime supplies `resolv.conf`. Firewall (nftables) and meshd work in the container's network namespace with `NET_ADMIN`; mesh needs the host's WireGuard module or userspace fallback (check). WSL: WSL owns networking. |
| 7.12 | Hardware services: udev-dependent units, bluetooth, upower, power-profiles-daemon, thermald, fwupd, bolt, smartd, `ipp-usb`, SANE USB, zram, auditd, guest agents | **unsupported** → gate | Fail or idle | `ConditionVirtualization=!container` drop-ins (zram-generator already skips containers). Container profile drops the guest agents and firmware packages (§9). Printing over the network (CUPS IPP) works. |
| 7.13 | Boxes: Linux (rootless Podman), Wine, Android (Waydroid), Windows VM (Incus/KVM) | Linux/Wine **switch**; Windows VM **switch** (needs `/dev/kvm`); Android **unsupported by default** | Nested containers need `/dev/fuse`, user namespaces and subuids | Linux/Wine Boxes: need `/dev/fuse` and a subuid range for nested rootless Podman; rootful T1/T3/T5/T6(with nesting) give it; rootless T2 only if the host maps ≥ 2×65536 IDs. Windows VM: only when `/dev/kvm` is passed. Android: needs binderfs from the host kernel and a privileged container; listed unsupported for 0.4 unless the host provides binder (Machines shows why, per Boxes spec "explain why a destination is unavailable"). |
| 7.14 | user-session-server, gateway, system-ui-server, `appmage-dbus-server`, storage/security servers | **works** | Pure userspace + D-Bus + logind | Verify sandboxed units with `ProtectSystem=`/`PrivateDevices=` keep working (need `SYS_ADMIN`; §2.2). |
| 7.15 | Installer (`appmage-installerd`, Install app) | **switch** (hide) | Starts unless `installed.json` exists | `ConditionVirtualization=!container`; app hidden via platform state. |
| 7.16 | Firstboot / provisioning (`appmage-firstboot`, `appmage-default-user`, `appmage-provisioning`) | **redesign** (input source) | Needs the installer's `firstboot-provision.json` | Container provisioning from systemd credentials: `appmage.provision` (first person, locale, timezone, hostname, optional OSPortal enrolment token, local-access settings). Podman `--secret … ,type=mount` / nspawn `--set-credential` / Incus `systemd.credential.*` / Kubernetes Secret volume / Docker a mounted file, all exposed through `$CREDENTIALS_DIRECTORY`. Without a credential the container starts in "unconfigured" state and only the local pairing entry (§5.2) is offered, where the first person is created after the pairing code is entered. Never an open account-creation page. |
| 7.17 | Factory reset | **switch** | — | Same entry point as the boot-path split (`--factory-reset`) clears machine state on the volume; or delete the volume. Align with systemd's factory-reset framework (v258) only for disk installs; in containers it is the entry point. |
| 7.18 | OSPortal / machine agent (`appmage-machine-agent`) | **works** + **switch** | Outbound connection works | Machine identity from `/etc/machine-id` (seeded from `container_uuid`, persisted on the `/var`-backed `/etc`). Cloning a volume clones identity: the agent detects a changed `container_uuid` with the same machine-id and asks to re-enrol. Report `kind: container` to the portal fleet view. |
| 7.19 | Power actions (shutdown, reboot, suspend, hibernate, lid) | **switch** | Shutdown exits the container | Shut down = stop container (`SIGRTMIN+3` handled); reboot = exit with restart (depends on restart policy, which our run docs set); suspend/hibernate hidden. |
| 7.20 | Dev tooling (`just instance`, `just run/write/pull/sync`) | **new** | — | `--type container` instances (§8.4). |
| 7.21 | Flatpak (bubblewrap) | **switch** | Needs nested user namespaces | Works when the runtime allows unprivileged user namespaces inside; check per runtime; Flatpak UI reports when unavailable. |
| 7.22 | Assistant, apps, storage sync, backup | **works** | File-based; no btrfs dependency in backup logic | End-to-end test against a non-btrfs volume (container profile tests). |

## 8. Design

### 8.1 Build: a `container` mkosi profile

- `mkosi.profiles/container/mkosi.conf`: `Format=oci` (plus a `directory`
  intermediate for the Incus, nspawn and WSL packagers), `Bootable=no`, no
  `RepartDirectories=`, no UKI/initrd, its own `CacheDirectory=` (like
  release), `OciLabels=`/`OciAnnotations=` with version and source revision.
- Packages removed relative to the disk image: `linux`, `linux-firmware*`,
  `intel-ucode`, `amd-ucode`, `plymouth`, guest agents, `efibootmgr`,
  `thermald`, `power-profiles-daemon`, `bolt`, `fwupd`, `iwd`, `bluez*`.
  (The `Packages=` list is base-level, so removal is done by `RemoveFiles=`/a
  finalize step or by splitting the base list into `base` + `hardware`
  includes; the split is a build-tree change but not a boot-path change.)
- Image config: entrypoint `/usr/lib/appmage/appmage-container-init`,
  `StopSignal: SIGRTMIN+3`, `Env: container=oci` only if the runtime does not
  set one (Podman and nspawn do), volumes `/var`.
- The `/var` seed is copied to `/usr/share/factory/var`.
- Derived artifacts from the same tree: OCI archive (registry push),
  `machinectl import-tar` tarball, Incus image (`metadata.yaml` + rootfs),
  WSL `.wsl` (with `/etc/wsl-distribution.conf` and `wsl.conf`
  `systemd=true`).
- Release profile variant signs the OCI image (cosign/sigstore or our release
  key; §11 Q7) and records provenance like the disk images
  ([release engineering](../specs/release-engineering.md)).

### 8.2 Start program: `appmage-container-init`

Runs as PID 1 for milliseconds, then `exec /usr/lib/systemd/systemd`.

**Built for 0.4** (`mkosi.extra/usr/lib/appmage/appmage-container-init`, in the one image that computers use too;
nothing starts it there). It refuses to run anywhere but as the first program of a container, needs a writable
`/var`, binds `/var/lib/appmage/etc` on `/etc`, runs `appmage-etc-sync --seed`, puts a mounted
`/etc/resolv.conf`, `/etc/hosts` and `/etc/hostname` back over it, and marks the container as installed
(`installedFrom: container`). The live system's account is locked, as the initrd does. Checked with systemd-nspawn on the 0.3.1 root: `running`, no failed unit. The steps
below that it does not do yet: the shared entry point with the initrd (step 2), seeding an empty `/var`, and the
render node group (step 4).

**In Machines** (`own-images.js`, `IncusProvider.createInstance`): a system container made from our own image, and no other,
gets this start program (`raw.lxc: lxc.init.cmd`) and `security.nesting`. The property `os: AppMageOS` alone proves
nothing, because anyone can write it into an image. The image's fingerprint must also be in
`/var/lib/appmage/own-container-images.json`; a record that anyone but root could have written is ignored. The
container is made from that fingerprint, not from the image's name. Every `raw.*` setting and `security.privileged` from
a request, a machine's record or an image is dropped for a container. Each such container has its own range of a million
user IDs (`security.idmap.isolated`, `security.idmap.size`), shared with no other one of this kind; root's range
holds 999 of them, because Incus leaves out the first 65,536 IDs. An ordinary container isn't isolated: it uses the start of the
whole range and so shares IDs with some of these, which is why a host for trials has none. Limits for memory, processors and network are not
set here: whoever asks for the container gives them.

**Its picture.** A container has no screen that the host could show. On a host for trials it streams a private desktop of its
own: [Try AppMageOS in the Cloud](../specs/cloud-try-compute-pool.md) §9.7. An ordinary container can't be shown this way.

**The record of our own images** (Root1 `OwnImageRecord` and `OwnImageForget`, `appmage_dbus_server/own_images.py`). Root1
is its only writer:

- **A caller names a version, nothing else.** The machine agent may ask (`appmage-rootctl own-image-record 0.4.0`), or an
  administrator. Root fetches `releases/<version>/container.json` and its signature from this computer's own portal,
  checks it like every signed file ([Release engineering](../specs/release-engineering.md) §7.4.1) and records the
  fingerprint in it. Root doesn't read the image: Incus computes the fingerprint from the content, so another image never
  matches. The caller gets the two files' names, sizes and SHA-256 and downloads them itself.
- **An older image is refused.** The highest release sequence ever recorded stays in the record. The two newest images stay
  listed, and going back to the other one of them is possible; nothing older comes in, also after the newest was taken off.
  The release the computer itself runs is a limit too, because a new host has no record yet. Images that the machine agent
  imported itself (it marks them `appmage.own-container` in Incus) and that are no longer listed are deleted from Incus when a
  new one comes, also when a corrected image has taken over the name. An image a person made stays, whatever it is called.
- **The portal can't be reached:** nothing is recorded, and what was recorded stays. An image that is already here and on
  the record is used without asking the portal.
- **Taking an image off** (`own-image-forget <fingerprint>`, an administrator with the password): it never comes back; a
  corrected build has another fingerprint. No new container is made from it as ours. **Containers that already run from it
  go on running** with their settings, and can be stopped and removed; a trial's container can't be started again. Whoever takes an image off because it is unsafe
  ends these containers too; on a host for trials that is draining the host.
- **A damaged record** is not replaced by an empty one, because that would bring back what was taken off.

1. Write `/run/appmage/container` (runtime name from `$container`, or detected).
2. Call `appmage-root-setup --root / --var-mode auto` (the boot-path split's entry
   point): seed an empty `/var` from `/usr/share/factory/var`; create
   `/var/lib/appmage/{etc,etc-state}`; subvolume only on btrfs; bind
   `/var/lib/appmage/etc` on `/etc`; run `appmage-etc-sync --seed`; apply the
   account policy.
3. Re-bind runtime-provided `/etc/resolv.conf`, `/etc/hosts`, `/etc/hostname`
   from their original mounts (captured before step 2).
4. Map the render node group (§4.2).
5. `exec` systemd with the original arguments.

If the `/etc` bind is not permitted (no `SYS_ADMIN`), fail with one clear line
naming the missing flag; do not continue with a non-converging `/etc`.

### 8.3 Run documentation and `doctor`

For each type in §3 we ship a copy-paste command or manifest (compose file,
Quadlet `.container`, nspawn `.nspawn`, Incus profile, Kubernetes
StatefulSet, WSL import). `appmage-container doctor` (an `os-cfg` command
with its Assistant `os` tool twin, per the parity rule) checks cgroup
delegation, capabilities, `/var` volume, render node, `/dev/fuse`,
`/dev/kvm`, subuid range and published ports, and prints what is missing.

### 8.4 Dev and test container

`just instance create --name <n> --type container [--runtime podman|nspawn]`
with `just run`/`write`/`pull`/`logs`/`sync` mapped to `podman exec`/`cp` or
`machinectl shell`/`copy-to`. The dev variant of the container profile keeps a
writable `/usr` like the dev disk image so `just sync` works. This gives CI
and agents a full AppMageOS (service graph, RPC, `os-cfg ui` against a real
headless Wayfire) without QEMU. It is lighter than a VM but still runs
Wayfire and WebKit; the development-machine limits for VMs apply
(§11 Q8).

## 9. Image size

Disk root today: about 3.2 GiB lz4hc EROFS (about 5–6 GiB unpacked). The
container drops the kernel and modules, firmware (`linux-firmware*`, the
largest single item), microcode, Plymouth and guest agents. Estimate, to be
measured by the build's size guard: about 4 GiB unpacked, 1.5–2 GiB
compressed OCI layer. A `mkosi.size-budget.json` entry for the profile is
part of Phase 2.

## 10. Phased plan

Effort in agent-hours (excluding review gates and image-build wall time).

| Phase | What | Effort | Lands |
|---|---|---|---|
| **P0 spike** | Boot the existing dev disk image with `systemd-nspawn --image=` and Podman `--rootfs` on a test laptop or a remote test VM (not the development machine), with and without `/dev/dri`. Record which units fail, homed behaviour, Wayfire on render node vs Pixman, WebKit on CPU. No product change, no image build. | 4–6 | Before P1 design freeze |
| **P1 boot-path split** | `appmage-root-setup` entry point; initrd keeps unlock + mount only and calls it; `--var-mode` and btrfs-optional logic; runtime-provided `/etc` files classified; `/usr/share/factory/var` seed contract defined; tests on install/live/portable/encrypted e2e, upgrade and rollback | 10–14 | **Before the next rebuild** |
| **Try-C1** (§1A.8) | Try container from the 0.3 image on one host via Incus, streamd private session, limits, egress, reaper | 16–24 | First thing after the rebuild |
| **Try-C2** | Warm pool, density benchmark, encoder accounting, seccomp tightening | 10–16 | After Try-C1 |
| **P2 container profile + core switch** | `container` profile and OCI output, start program, condition drop-ins (§7), networking, installer/update/power gating, platform-state `kind: container`, size budget | 14–20 | After rebuild (additive) |
| **P3 desktop product** | GPU detection + fallback notice, private-session greeter on start, local signaling endpoint with pairing and TLS, credential provisioning, OSPortal enrolment, Settings container views, first-run spec §7 checklist, user guide | 20–30 | After rebuild |
| **P4 every type** | Packagers + run docs + tests for T1–T8, `doctor`, Kubernetes manifests, WSL, Incus image, signed registry publishing | 16–24 | After rebuild |
| **P5 dev/CI** | `just instance --type container`, CI job on a container | 8–12 | After rebuild |

Total: about 98–146 agent-hours including the try service (P0–P5 alone: 72–106).

### 10.1 Before the next rebuild (changes the VM/hardware boot path)

1. Boot-path split: initrd does only var discovery/unlock/mount; one entry
   point does `/var` mode, subvolume, `/etc` bind, materializer, account
   policy, with a `--var-mode` interface that already covers the container
   (`auto`: volume present → persistent; empty → seed; none → live).
2. btrfs-specific steps conditional on the filesystem (same code path for
   disks, a no-op change there).
3. Machine-owned list gains the runtime-provided entries (`resolv.conf`,
   `hosts`, `hostname` handling) so the materializer contract does not change
   again later.
4. **Recommended because of the try service (R8):** `appmage-container-init`,
   the `ConditionVirtualization=!container` drop-ins (§7) and the networkd
   container match. They are inert on VM and hardware boots, and with them in
   the image the first try containers are packaged from the 0.3 disk image
   without a second image build (§1A.8). Without them, Try-C1 waits for a
   container-profile build.

Everything else (profile, start program, local signaling, packagers, docs,
dev tooling) is additive and lands after the rebuild in 0.4.

## 11. Open questions

**Answers (2026-12-17):** 0.3 ships without containers; the boot-path split and all
container work follow 0.3, and the try service stays VM-based until then (answers question 10). The
try host uses an AMD GPU (AMD VCE hardware encode, no published session cap) (answers question 11). Try sessions are for invited,
signed-in users only (answers question 12). Follow-up idea for after 0.3: nested AppMageOS VMs reuse
the host's read-only running image instead of a per-VM image copy.

1. **Default container user model:** homed `directory` homes in containers
   (keeps one account model) is proposed. OK, or is a plain-passwd fallback
   acceptable where homed cannot run?
2. **Rootless runtimes:** is rootless Podman a must-ship (T2), given nested
   Boxes need a larger subuid range than most hosts give?
3. **Unconfigured start:** proposed: without a provisioning credential, only
   the local pairing-code entry is offered. Acceptable, or must a credential
   always be required?
4. **Software fallback bar:** is Pixman + CPU WebKit acceptable as a labelled
   fallback (WSL, macOS/Windows Docker Desktop, NVIDIA until qualified), or
   should those types be withheld until GPU works there?
5. **Android Boxes:** unsupported in containers for 0.4 unless the host gives
   binder. Agree?
6. **Local access port policy:** one HTTPS port (8443) + ICE-TCP by default,
   UDP range optional?
7. **Image signing and registry:** cosign/sigstore signatures, our existing
   release key, or both; which registry hosts the images (engineering choice
   only; scale targets apply).
8. **Containers on the laptop:** may agents run the dev container locally, or
   only on test hardware, like VMs?
9. **Kubernetes support level for 0.4:** "preview with example manifests" or
   fully qualified?
10. **Boot-path split timing:** it was planned as "not for 0.3"; the try service wants the
   split and the inert container pieces in the coming rebuild. Confirm they go
   into this rebuild (with the full install/live/portable/encrypted e2e rerun).
11. **Try host GPU:** Intel Arc or AMD (no encode-session cap) is recommended
   over a consumer NVIDIA card (8–12 hardware streams). Which GPU does the
   spare host have?
12. **Who may use the container try path:** signed-in, invited visitors only
   (current try spec), or anonymous too? Anonymous use pushes toward the VM
   fallback (§1A.6).

## 12. Later (not 0.4)

- OCI registry as an additional delivery channel for host (A/B) updates.
- ARM64 images.
- Session-ID-scoped privilege agents for concurrent same-UID sessions.
- Portable-service packaging of individual daemons.

## 13. Sources (accessed 2026-12-17)

- systemd, "The Container Interface", systemd.io/CONTAINER_INTERFACE (page © 2026; same text in Debian's systemd 260.1 docs).
- mkosi man page, github.com/systemd/mkosi `mkosi/resources/man/mkosi.1.md` (main branch); mkosi news: OCI output added in v24, `OciLabels=`/`OciAnnotations=` in v27.
- Podman, `podman-run(1)` `--systemd`, docs.podman.io/en/latest.
- Docker + systemd PID 1 requirements: moby/moby#42275, systemd/systemd#19245 (cgroupns and bind-mount conflict).
- Wayfire 0.10 announcement (2025-08-27, wayfire.org) and 0.11 announcement (2026-07-24); Wayfire wiki "Rendering".
- wlroots headless backend commits ("no longer needs a parent renderer"; standalone Pixman use).
- Igalia, "Graphics improvements in WebKitGTK and WPEWebKit 2.46" (Skia GPU default, CPU path).
- Kubernetes blog: "v1.34: DRA has graduated to GA" (2025-09-01); "v1.36: User Namespaces … GA" (2026-04-23).
- NVIDIA container toolkit CDI support docs (1.18–1.20); AMD GPU DRA driver blog (2026).
- Incus news: OCI application containers (6.3, 2024-07-12); `systemd.credential.*` keys (6.18, 2025-10-31); Incus 7.0 LTS.
- systemd `homectl(1)` and `systemd.system-credentials(7)`: `home.create.*` (v256); `systemd-factory-reset(8)` (v258).
- Microsoft Learn, "Build a custom Linux distribution for WSL" (`.wsl` format, `wsl-distribution.conf`), "Advanced settings configuration in WSL" (`systemd=true`); microsoft/wslg issues on missing `/dev/dri` render node under `/dev/dxg`.
- bootc documentation (Fedora "Getting Started with Bootable Containers"; containers/bootc), composefs backend status.
- linuxserver.io Webtop 4.0 Wayland write-up (Wayland desktop in a container with only a render node).
- NVIDIA Video Codec SDK NVENC Application Note (12.2, 13.x): 8 concurrent sessions per system on non-qualified GPUs; Jellyfin "Known hardware acceleration issues" (12 sessions from driver 590, secondary); Tom's Hardware report on the earlier 3→5 increase.
- Intel support article 000093450 (Arc encode: no theoretical session limit).
- QEMU "VirtIO GPU" documentation (master): virgl, Venus, DRM native context host/guest version table, gfxstream; Collabora native-context series (v10, 2025-03-10); Mesa 25.0 AMDGPU native context (Phoronix); Mesa Venus docs.
- Spectrum OS "Cloud Hypervisor with virtio-gpu support" page and discussion (out-of-tree vhost-user GPU via crosvm).
