#!/usr/bin/env bash
# The key of a container recipe (Dockerfile), which its image carries as a label. A digest names the same base image
# with or without the registry in front, so `FROM docker.io/library/x@sha256:…` and `FROM x@sha256:…` have one key:
# writing the registry down doesn't make anybody build a 4 GB toolchain again. The same holds for the line that renews
# Arch's packager keys (scripts/lib/arch-keyring.sh): it changes which signatures are accepted, not what is installed.
#   container_recipe_canonical < Dockerfile     the text the key is made of
#   container_recipe_sha256 [Dockerfile]        its sha256 (standard input without a file)
container_recipe_canonical() { sed -E '/^RUN f=archlinux-keyring-.* # packager keys only$/d; s#^FROM docker\.io/library/([a-z0-9._-]+@sha256:)#FROM \1#'; }
container_recipe_sha256() {
  [[ $# == 0 ]] || { [[ -r "$1" ]] && container_recipe_sha256 < "$1"; return; }
  container_recipe_canonical | sha256sum | cut -d' ' -f1
}
