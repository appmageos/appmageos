# Custom builds and package overrides

Every custom build uses one of two roots. Use `mkosi.custom-packages/<name>/`
for packages that ship in the OS. Use `tools/custom-builds/<name>/` for
host-only development and build tools. Host outputs must stay outside
`.runtime/custom-packages/`. Both roots require the same review process.

1. Record the upstream version, tracking issue, reason for each change,
   verification steps and the condition for dropping each patch in README.md.
2. Keep the PKGBUILD or recipe.sh and its inputs together. A config-fragment
   uses the shared kernel recipe. Place patches in `patches/NNNN-name.patch`
   in application order. Keep generic orchestration in scripts.
3. Run `just check-custom-packages` before review. Both image build and sync
   run this check before preparing outputs. It inspects tracked files and
   non-ignored new files. Generated build contexts belong in ignored storage.
4. Verify the targeted fix and removal criteria at each upstream update.
   WebKit and Rice are rebuilt together ([WebKit WebRTC spec](../project/docs/architecture/specs/webkit-webrtc.md));
   use `just build-dev-qemu` for [host QEMU](../tools/custom-builds/qemu/README.md).

## Arch overrides

Only for a **targeted, well-understood, temporary** deviation from
Arch's own package -- a single Kconfig flip, a single patch backporting
or reverting one commit. Not for tracking a whole custom package set
long-term; if something needs permanent, wide-reaching customization,
that's a different (larger) conversation, not this mechanism.

Every override MUST have a README recording **why** the
override exists and **what upstream condition removes the need for it**
(see `linux/README.md` as the template) -- an override with no exit condition
is how a "temporary" workaround becomes permanent by accident.

## Layout

```
mkosi.custom-packages/
  <package-name>/
    README.md          -- why this override exists, links to its tracking task(s)
    PKGBUILD or recipe.sh (for package-specific builds)
    source-repo         -- (optional) upstream packaging git URL, one line.
                            Defaults to Arch's own packaging namespace:
                            https://gitlab.archlinux.org/archlinux/packaging/packages/<package-name>.git
    config-fragment      -- (optional) Kconfig fragment (KEY=value lines,
                            one per line) merged into the package's .config
                            via the kernel tree's own scripts/kconfig/merge_config.sh.
                            Only meaningful for kernel-like packages that
                            ship a .config.
    patches/             -- (optional) *.patch files applied in filename
                            order after the source is fetched, before build.
```

Provide a PKGBUILD, recipe.sh or a config-fragment.

## Building with the shared kernel recipe

```
just build-custom-package linux
```

Runs `scripts/build-custom-package.sh linux`, which:
1. Clones the package's upstream packaging repo (or `source-repo` if
   overridden) into `.runtime/custom-package-build/<name>/`.
2. Applies `patches/*.patch` in order, then merges `config-fragment` into
   the resulting `.config` (kernel-like packages only).
3. Builds via `makepkg` inside a disposable `docker.io/library/archlinux:base-devel`
   container (matches how this repo already runs other host-side builds
   in a disposable container -- see `scripts/build-remote-capture-poc.sh`).
4. Publishes the resulting package(s) into the local
   `.runtime/custom-packages/` repo and regenerates its `repo-add` index.

## Wiring into the image build

`mkosi.conf`'s `[Content]` section sets
`PackageDirectories=.runtime/custom-packages` -- mkosi's own native
mechanism (confirmed against mkosi 27~devel's `config.py`/`__init__.py`
source: `install_package_directories()` copies matching `*.pkg.tar.zst`
files out of that directory and builds its own internal repo index at
build time). No `repo-add` step needed in `.runtime/custom-packages/`
itself -- it just needs to be a plain directory of package files, mkosi
handles indexing.

**Important, confirmed live 2026-08-22 (do not assume otherwise):**
pacman resolves the same package name across multiple repos by picking
the **highest version**, not by repo listing order. A package dropped
here with the *same* version as the main pinned snapshot (e.g.
`build-custom-package.sh`'s own kernel-config-fragment rebuilds, which
never bump the version) wins the tie via repo order and needs no other
change -- `just build-os` picks it up automatically for any `packages=`
entry already naming it, zero changes needed elsewhere. But a package
here with an **older** version (see `scripts/pin-package-version.sh`
below) will silently lose to the newer one in the main snapshot unless
you explicitly reference the exact version in the relevant `packages=`
list using pacman's own native syntax: `packagename=version`.

An empty/missing `.runtime/custom-packages/` directory is a normal, safe
state -- this mechanism is opt-in per package, not an all-or-nothing
fork.

## Pinning an unmodified package to an older version

For "keep this one package back for now" -- no source rebuild, just the
exact prebuilt binary from an older Arch Linux Archive snapshot:

```
just pin-package-version wayfire 2026/08/15 extra
```

Runs `scripts/pin-package-version.sh`, which downloads the exact
`.pkg.tar.zst` into `.runtime/custom-packages/` (same directory,
same `PackageDirectories=` wiring as the build path above) and prints
the exact `packagename=version` string you then need to add to the
relevant `packages=` list -- required, not optional, per the version-tie
caveat above. Same documentation requirement as any override: record why
in a tracking task, not just in the commit diff.

## Removing an override

When the tracking task's upstream condition is met: delete the
package's directory under `mkosi.custom-packages/`, delete its built
artifacts from `.runtime/custom-packages/`, re-run
`scripts/check-custom-packages.sh` to confirm nothing still references
it, and close the tracking task.
