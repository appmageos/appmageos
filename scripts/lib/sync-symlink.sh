#!/usr/bin/env bash
# Preserve link identity during atomic remote installation; scp dereferences it.
sync_install_symlink() {
  local source="$1" destination="$2" target
  shift 2
  [[ -L "$source" ]] || return 2
  target=$(readlink "$source") || return
  # Repository-owned paths only. Reject shell metacharacters before transport.
  [[ "$target" =~ ^[a-zA-Z0-9_./@+-]+$ && "$destination" =~ ^/[a-zA-Z0-9_./@+-]+$ ]] || return 2
  "$@" "ln -sfn -- '$target' '$destination.new' && mv -Tf -- '$destination.new' '$destination'"
}
