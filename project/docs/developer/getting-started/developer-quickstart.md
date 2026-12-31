---
title: Developer Quickstart
description: Prepare a host with bootstrap, run the checks, and start the AppMageOS development VM.
guide: developer
version: 0.3.0
last_updated: 2026-12-24
maturity: preview
---

# Developer Quickstart

AppMageOS development targets an Arch-based image, but the supported host workflow uses `just`, Docker, mkosi, and QEMU rather than installing target libraries directly on the host.

## Prerequisites

- An x86_64 Linux host: Ubuntu 24.04+ / Debian 13+, Fedora 41+ or Arch Linux, with hardware
  virtualization (KVM) for the dev VM. On AppMageOS itself: the
  [development container](../building/develop-on-appmageos.md).
- About 60 GB free disk, 8 GB RAM (16 GB recommended), and `sudo` for installing host packages.

Prepare a fresh clone once. The script is idempotent and asks for `sudo` only to install packages:

```bash
./scripts/bootstrap.sh           # host tools, Node.js 22+, Bun, just, mkosi, .runtime, builder container
./scripts/bootstrap.sh --check   # report only; installs nothing
```

When the distribution's Node.js is older than 22 (Ubuntu 24.04 ships 18), bootstrap installs the
pinned LTS release from nodejs.org into `~/.local`. Put `~/.local/bin` first on your `PATH`.
If it added you to the `docker` group, log out and in again, then run it once more.
[Build AppMageOS from Source](../building/build-from-source.md) has every step, size and time.

Then list the recipes and run the checks CI runs:

```bash
just
just test-all
```

## First development session

Use an existing development image when one is available:

```bash
just instance create --name default --type vm && just instance start --name default
```

Build only when no usable development image exists or when image-level changes require it:

```bash
just build-os dev
just instance create --name default --type vm && just instance start --name default
```

During ordinary shell and application work, edit the host source and apply it to the running guest with `just sync` or `just sync --app-only`. Do not rebuild the OS for interactive debugging.

## Next steps

- [Repository and project workflow](../workflow/repository-and-project-workflow.md)
- [Development VM iteration](../vm-workflow/iterate-in-the-development-vm.md)
- [Build AppMageOS from source](../building/build-from-source.md)
- [Build images and subsystems](../building/build-images-and-subsystems.md)
- [Testing and validation](../testing/testing-and-validation.md)
