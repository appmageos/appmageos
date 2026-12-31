# AppMageOS

AppMageOS is a Linux desktop operating system with an AI assistant built in.
Its root filesystem is a read-only image that updates as one piece, and the
desktop is a web-native shell on the Wayfire compositor (Wayland only).
Apps come from Flatpak, containers, native packages and Boxes, which run
Linux, Android and supported Windows apps, all from one App Center.

![The AppMageOS desktop](https://os.appmage.online/assets/images/shots/desktop.webp)

- **Download:** [os.appmage.online/downloads](https://os.appmage.online/downloads)
- **Films:** [os.appmage.online/experience](https://os.appmage.online/experience)
- **Documentation:** [os.appmage.online/docs](https://os.appmage.online/docs)
- **Blog:** [os.appmage.online/blog](https://os.appmage.online/blog)

## Status

The current release is 0.3, an early release. Expect rough edges. Read the
[known issues](https://os.appmage.online/docs/user/technical-preview/known-issues)
before you install it on a machine you depend on. [`CHANGELOG.md`](CHANGELOG.md)
lists what changed in each release.

This repository holds reviewed source snapshots of AppMageOS, published with
releases: the desktop, on-device services, applications and build tooling.
AppMage develops the OS in a private repository and exports each snapshot
here; pull requests are reviewed there and land in the next snapshot with
their author credited (see [`CONTRIBUTING.md`](CONTRIBUTING.md)).

## Building

You need an x86_64 Linux host (Ubuntu 24.04+/Debian 13+, Fedora 41+ or Arch)
with hardware virtualization, 8 GB of RAM (16 GB recommended) and about 60 GB
free disk. Native code is compiled in a pinned container image, so you do not
install the target libraries on your host. A first build takes 35 to 45
minutes on 2 CPUs, about 19 minutes when its caches are kept; the full steps,
sizes and times are in
[Build AppMageOS from Source](project/docs/developer/building/build-from-source.md).

```bash
./scripts/bootstrap.sh   # install host tools, create .runtime, build the builder container
just build-os dev        # build a development image
```

`bootstrap.sh` is idempotent; `./scripts/bootstrap.sh --check` only reports.
It installs what is missing, including Node.js 22+ (the pinned LTS from
nodejs.org when the distribution's is older, as on Ubuntu 24.04), Bun, `just`
and mkosi in `~/.local/bin`; put that folder first on your `PATH`.
Build output goes to `.runtime/`, a folder in the checkout. To keep it on
another disk, set `APPMAGE_RUNTIME_DIR=/path/on/that/disk` before the first
bootstrap and `.runtime` becomes a link to it.

On AppMageOS itself, all of this runs in a container: `./scripts/dev-container.sh create`
([guide](project/docs/developer/building/develop-on-appmageos.md)).

Then boot and work on the image. `just` with no arguments lists every recipe.

```bash
just instance create --name default --type vm && just instance start --name default
just sync            # apply source changes to the running VM, no rebuild
just test-all        # the checks CI runs: docs, agent catalogue, every app's tests
```

A development image is signed with a throwaway key that mkosi creates, so it
boots with Secure Boot off (or after you enroll that key). Official release
images are signed with AppMage's own keys, which are not part of this
repository. Signing in to Google accounts in a development image needs your
own OAuth client in `.secrets/online-accounts.env`; everything else works
without it. Hosted services (AppMage Account, the AI gateway, mesh relays,
the Store) are run by AppMage and are not in this repository.

The [developer quickstart](https://os.appmage.online/docs/developer/getting-started/developer-quickstart)
and [build guide](project/docs/developer/building/build-images-and-subsystems.md)
have the details. [`AGENTS.md`](AGENTS.md) describes how the repository is
organised and the rules for working in it.

## Repository layout

- `mkosi.conf`, `mkosi.repart/`, `mkosi.profiles/`, `mkosi.extra/`, `mkosi.initrd*`: the [mkosi](https://github.com/systemd/mkosi) image definitions.
- `subsystems/`: platform services and the web runtime (desktop shell, App Center, built-in apps).
- `scripts/`: build, sync and device tooling, run through the `Justfile`.
- `tests/`: integration tests. Unit tests live next to their source.
- `project/`: documentation source (`project/docs/`), generated agent contracts and workflows.

See [Repository Layout](project/docs/architecture/specs/repository-layout.md) for more.

## Contributing

Bug reports, feature requests and pull requests are welcome. Read
[`CONTRIBUTING.md`](CONTRIBUTING.md) first. Contributors sign the
[Contributor License Agreement](CLA.md) on their first pull request. Ask
questions in GitHub Discussions. Report security problems privately, as
described in [`SECURITY.md`](SECURITY.md). Everyone taking part follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Licence

AppMageOS is licensed under the [GNU General Public License v3.0 only](LICENSE).
Copyright 2025-2026 AppMage Private Limited. Third-party components keep their
own licences; see [`NOTICE`](NOTICE). The AppMageOS and AppMage names and logos
are trademarks; see [`TRADEMARKS.md`](TRADEMARKS.md).
