---
title: Build AppMageOS from Source
description: Every step to build a dev image from a fresh clone, with the times, sizes and memory measured on a clean GitHub-hosted runner.
guide: developer
version: 0.3.0
last_updated: 2026-12-24
maturity: preview
---

# Build AppMageOS from Source

This page takes a fresh clone to a bootable dev image. The numbers come from a clean
`ubuntu-24.04` GitHub-hosted runner (2 CPUs, 7.6 GB RAM, one 72 GB disk) running
`.github/workflows/build-dev-image.yml`, which does exactly the steps below.

## What you need

- An x86_64 Linux machine: Ubuntu 24.04+ / Debian 13+, Fedora 41+ or Arch Linux. On AppMageOS itself,
  use the [development container](develop-on-appmageos.md).
- `sudo` (the last step runs mkosi as root).
- Disk: about 60 GB free. One build peaked at 32 GB above the system on the runner; the rest is
  room for a dev VM's disk, a second image and the caches a rebuild reuses. Builds refuse to start
  with less than 8 GB free under `.runtime`.
- RAM: 8 GB at least, 16 GB to run a dev VM beside your desktop. The build itself peaked at 2.6 GB
  in use; the Rust and C++ builds run one job per CPU.
- CPUs: any x86_64 CPU works; the times below are for 2 CPUs and drop with more.
- A network connection for the whole build. It downloads about 4 GB: Arch packages for the builder
  container and the image from the dated Arch Linux Archive snapshot (1.9 GB for the image), Rust
  crates (0.5 GB), the TensorFlow source, Bun, llama.cpp, ClamAV signatures and a few pinned tools.
- KVM is only needed to run the image afterwards, not to build it.

## Steps

```bash
git clone https://github.com/appmageos/appmageos.git
cd appmageos
./scripts/bootstrap.sh
just build-os dev
```

### 1. `./scripts/bootstrap.sh`

Run it as your normal user; it asks for `sudo` when it installs packages. It is safe to re-run.

It installs the host tools (a container engine, git, rsync, jq, curl, Python 3 + pipx, Node.js,
QEMU, OVMF, swtpm, sshpass, OpenSSL, ClamAV's `freshclam`/`sigtool`, and pacman with the Arch
keyring, which mkosi uses to build its Arch tools tree on any distribution), then:

- `just`: the distribution's package when it can read the `Justfile`, otherwise the pinned release
  in `~/.local/bin` (Ubuntu 24.04 ships 1.21, which is too old).
- Node.js 22 or newer. A `node` already on `PATH` that is new enough is used as it is (Fedora and
  Arch install theirs). Otherwise, and always on Debian and Ubuntu (Ubuntu 24.04 ships Node.js 18,
  Debian 13 ships 20), it installs the pinned LTS release, 24.24.0, from nodejs.org, checked against
  its sha256, into `~/.local/lib` and links `node`, `npm` and `npx` into `~/.local/bin`. Re-running
  it changes nothing once that version is there.
- Bun and mkosi at the versions the build pins, in `~/.local/bin`. Put `~/.local/bin` at the
  front of your `PATH`.
- `.runtime/`, where all build output goes. Set `APPMAGE_RUNTIME_DIR` first to put it on another
  disk.
- The JavaScript dependencies from the committed lockfiles.
- The pinned builder container (`appmage-shell-builder`).
- With Podman and no Docker: a small `docker` in `~/.local/bin` that runs Podman with Docker's file owners.

Measured: 3 to 4.5 minutes on a clean runner, most of it the builder container (about 4 GB).
It prints warnings for things that only matter later (KVM group, RAM below 8 GB, free space).

Check these before you go on:

- **Docker group.** If bootstrap added you to the `docker` group, log out and in again (or run
  `newgrp docker`), then run it again.
- **`PATH`.** Open a new shell (or `export PATH="$HOME/.local/bin:$PATH"`) so the pinned `node`,
  `just`, `bun` and `mkosi` come first. `./scripts/bootstrap.sh --check` reports what is still
  missing without installing anything.

### 2. `just build-os dev`

Measured on the 2-CPU runner on 2026-12-19. "First build" is a clean machine; "rerun" is the
GitHub workflow with its caches restored (builder image, Rust output, TensorFlow Lite, downloaded
packages; not mkosi's tools tree or incremental images, which a local `.runtime` also keeps):

| Phase | Log line it starts at | First build | Rerun |
| --- | --- | --- | --- |
| Checks, required custom packages, dev keys | `Building required custom package` | 1 min | under 1 min |
| Rust binaries (12 crates, in the builder container) | `Compiling custom native binaries` | 10 min | 3 to 5 min (own crates only) |
| TensorFlow Lite C library from source | `Building pinned TFLite toolchain image` | 11 min | skipped |
| Staging the web runtime and its locked dependencies | `Copying compiled custom binaries` | under 1 min | under 1 min |
| mkosi tools tree (Arch, 1.3 GB, in `mkosi.tools`) | `[tools]  Installing Arch Linux` | 1 to 2.5 min | under 1 min |
| mkosi image (packages, UKI, partitions) | `[main]` | 9 to 15 min | 13 min |
| **Total `just build-os dev`** | | **35 to 45 min** | **19 min** |

The mkosi phases depend mostly on how fast archive.archlinux.org answers.

What it leaves on disk: under `.runtime`, mkosi's incremental images 5.4 GB, Rust output 2.9 GB,
the Cargo registry 0.5 GB; downloaded packages 1.9 GB in `/var/cache/mkosi`; the tools tree 1.3 GB in
`mkosi.tools`; the builder container about 4 GB in Docker; the image in `dist/dev`, 13.1 GB sparse
(4.5 GB actually written). Peak use during the build was 32 GB above the system's own.

The image is `dist/dev/appmageos-dev_<version>.raw`. Boot it in a VM with
`just instance create --name default --type vm` and `just instance start --name default`
([Development VM](../vm-workflow/iterate-in-the-development-vm.md)).

## Run the checks

`just test-all` runs what CI runs on every push: the documentation checks, the agent capability
catalogue (`just agent-catalogue --check`), the private-names check and every app's own test suite.
It needs only Node.js and Bun, no VM, image or container, and installs the locked JavaScript
dependencies it is missing. Two suites need more and are named as not run without it: Terminal's
needs `just pty-helper build` (it drives the native PTY helper), Studio's needs `ffmpeg`.

## What a fresh clone does differently

These happen automatically and are listed so the log makes sense:

- **Dev signing key.** Dev images are signed with a local throwaway key. Without `mkosi.key` and
  `mkosi.crt` at the repository root, the build makes them. Keep them: a machine that enrolled one
  key does not trust images signed with a new one.
- **Pinned custom packages.** Packages that `mkosi.conf` names from `.runtime/custom-packages`
  (marked `required` in `mkosi.custom-packages/image-allowlist.json`) are rebuilt from their
  recipes. The rebuild is bit for bit (`source_date_epoch` in the allowlist), so the allowlist's
  sha256 check still passes.
- **No Secure Boot enrollment entry.** The release key tooling is not public. The dev image boots
  with Secure Boot off, or after you enroll its key yourself.
- **No Google sign-in.** Without `.secrets/online-accounts.env` the image has no OAuth application
  for Online Accounts. Add your own client there to use it.
- **mkosi workspace outside the checkout.** mkosi refuses a workspace inside its sources; when
  `.runtime` is a plain folder in the checkout, the build uses `~/.cache/appmageos/mkosi.workspace`.
- **The WebKit build from Arch.** AppMage's patched WebKit packages are not downloaded; the image
  uses Arch's `webkitgtk-6.0`.

## When it fails

- `failed retrieving file ... from archive.archlinux.org`: the snapshot server stalled. The
  builder container, custom packages and mkosi already retry three times; if it still fails, run the
  same command again. Finished work is reused.
- `Builds refuse to start with less than 8 GB free`: free space under `.runtime`, or move it with
  `APPMAGE_RUNTIME_DIR`.
- `Build refused: add or ignore every untracked file`: the build only uses files Git knows about.
  `git add` new source files, or ignore local ones.
- Anything else: open a GitHub issue with the end of the log (see `CONTRIBUTING.md`).

## Build on GitHub Actions

`.github/workflows/build-dev-image.yml` runs these steps on `workflow_dispatch` and on `v*` tags,
on `ubuntu-24.04`. It first removes unused preinstalled toolchains (free space on `/` goes from
16 GB to 52 GB in about 3 minutes) and, on runners that have a second disk on `/mnt`, joins it to
`/` with LVM.

Between runs it caches the builder image (1.5 GB compressed), the TensorFlow Lite build (3 MB), the
Rust output and Cargo registry (0.8 GB compressed) and mkosi's downloaded packages (1.8 GB), keyed
on the inputs that decide each, and saves them even when the build fails, so a rerun starts where
the last one stopped. Together they use about 4.2 GB of the repository's 10 GB; GitHub drops the
least recently used entries beyond that. A first run takes about 50 minutes in all; a rerun with
the caches about 30 minutes.

It uploads the logs, a disk and memory reading every 30 seconds, the build manifests and the
image's sha256. The image itself (13.1 GB) is larger than a free private repository's 500 MB of
artifact storage, so it is not uploaded there.
