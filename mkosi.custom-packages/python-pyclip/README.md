# python-pyclip (AUR)

Waydroid's optional clipboard bridge (`waydroid` imports `pyclip`
and skips its clipboard service when the module is missing). Arch ships
pyclip only in the AUR, so the image carries this pinned build.

- **Upstream packaging:** AUR `python-pyclip` at commit
  `f193dc5a4d91915182c50b516851be36aa19e3af` (2025-10-31), copied unchanged
  except for a sha256 pin next to its b2sum, `pkgrel=6.2` marking our build, and
  `/usr/share/licenses/python-pyclip/provenance.json` (source, sha256, AUR commit)
  installed beside the Apache-2.0 `LICENSE`.
- **Source:** pyclip 0.7.0 tag tarball, sha256
  `6fd5e0eaa40ff349959d1cee2872eee90ae32065cc5df9714b1066981535acde`.
- **Build:** `just build-custom-package python-pyclip` builds this PKGBUILD in
  the pinned `appmage-shell-builder` image (dated Arch Linux Archive snapshot)
  with two CPUs, and copies the package into `.runtime/custom-packages/`.
- **Image gate:** `mkosi.conf` lists `python-pyclip`; the build refuses any
  package file whose name, version or sha256 differs from
  `mkosi.custom-packages/image-allowlist.json`.
- **Dev images:** until an image includes it, install the same package file
  on a writable dev image (`pacman -U`), never an unpinned repository.

Required for copying from Android to the host. Without it the pinned Lineage 20
guest still pastes host copies (its own Wayland clipboard integration), but its
copies never reach the host: the guest's clipboard HAL is not registered and
Waydroid skips its clipboard service (verified on a test laptop, 2026-12-16).

**Drop when** pyclip is packaged in Arch's official repositories (use theirs),
or when Waydroid no longer uses pyclip for its clipboard service.
