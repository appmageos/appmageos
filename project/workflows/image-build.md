---
title: Build an OS image
trigger: ["build the image", "build a dev image", "build-os", "rebuild the image", "build an installer image"]
manual_name: image-build
---

# Build an OS image

The one way to build a dev or release OS image. Follow the steps in order.
If a check fails, halt and report. Don't work around it. Building needs
explicit permission from the person you are working for (`AGENTS.md`: "Do not
build an OS image without explicit permission"). A release build is wrapped by
the maintainers' release process.

Why this exists: an image was once built in a git worktree whose
`node_modules` were symbolic links into the main checkout, under a shell
umask of 0002. The image shipped links that pointed nowhere and a
group-writable `/etc/subuid`, so it never reached the desktop.

## 1. Where to build

1. First time on this machine: run `./scripts/bootstrap.sh` (container
   runtime, `just`, QEMU/OVMF, `.runtime`, pinned builder image).
2. Build in a full checkout, not a git worktree whose `node_modules` link
   into another checkout.
3. Know which commit you are building: the build ID records it. Note any
   uncommitted changes in your report.

## 2. Clean inputs

1. `git ls-files --others --exclude-standard` must print nothing. Add
   legitimate source with `git add`; put genuine local state in
   `.git/info/exclude`. Never delete someone else's local files.
2. No `node_modules` under `subsystems/` is a symbolic link:
   `find subsystems -maxdepth 4 -name node_modules -type l` prints nothing.
3. Shell umask is 022 (`umask`). `build-os.sh` also sets it.
4. Run `just agent-catalogue`. A dev build includes modified tracked files
   from the working tree and the catalogue indexes them, so it must match the
   tree being built. A release build requires a clean tree.
5. `just cargo-targets --check` reports every crate as linked. A real
   `target/` folder inside the checkout (an in-place cargo build) is stray
   build output: remove it, then link again with `just cargo-targets`.

6. **Our WebKit packages:** `just build-webkit --admit`, then
   `just build-webkit --check-admission`, which must name three packages. Without
   them the build goes on with the stock engine
   ([why](../docs/architecture/specs/webkit-webrtc.md#local-admission)). A clone
   that has no access to the packages builds with the stock engine; say so in the
   report.
7. **Bun:** `bun --version` prints the version that `scripts/fetch-bun.sh` pins
   (1.4.5), also when the workstation has a newer one. If not, put the pinned one
   first: `scripts/fetch-bun.sh <folder>/bun` and `export PATH=<folder>:$PATH`
   ([why](../docs/architecture/specs/release-build-provenance-and-development-isolation.md#bun)).

8. **Package dates:** the image (`Mirror=` in `mkosi.conf`) may have a newer date than
   the builder and the tools tree. Leave it so. Moving it back to their date would ship
   older packages than the last release; the build stops then
   ([why](../docs/architecture/specs/release-build-provenance-and-development-isolation.md#arch-linux-archive-snapshot-pinning)).

## 3. Space

1. `df -h "$(readlink -f .runtime)"`: at least 30 GB free is comfortable. The
   tooling refuses to build below 8 GB.
2. Never delete a release `.img`/`.img.xz` from `dist` to make room.
3. The build runs at full speed, with no CPU limit. On a laptop, make sure it
   can cool. If the machine powers off, report it; don't retry blindly.

## 4. Build

1. `just build-os dev`, run in the background with its log under
   `.runtime/build-logs/<timestamp>.log`.
2. Don't edit `scripts/build-os.sh` while it runs (bash reads it by offset).
3. The log names the engine: "Verified webkitgtk-6.0-…", or "Using stock".

## 5. Verify before anyone uses it

1. Record the build ID from the UKI's os-release, plus sizes, duration and
   warnings.
2. In the image, no symbolic link under `/usr/share/appmage` points outside
   the image, and `/etc/subuid` and `/etc/subgid` are 0644 root.
3. Boot it in a fresh VM instance (`just instance create --name <n> --type vm
   --installer`, then `just instance start --name <n>`). The install target
   disk must be at least 64 GiB.
4. Confirm `systemctl --failed` is empty and the desktop surface is ready
   (`os-cfg ui wait-ready desktop`).
5. Then hand it over, with the build ID.
