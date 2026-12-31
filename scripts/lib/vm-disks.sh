#!/usr/bin/env bash
# vm-disks.sh -- the files that hold a local VM's state: its disks, its UEFI settings, its virtual TPM.
# Sourced by the scripts that make or replace them; never run directly.
#
# One rule: a script deletes only what the same run made. Anything else may hold a person's work, so
# it is kept under a new name with the date. Only `just instance delete`, which says so, deletes more.
#
# A run is a test's: installer-e2e.sh sets APPMAGE_VM_RUN_ID once and every script it starts inherits
# it. Without one nothing counts as made by the same run.

# vm_disk_made <file|folder>...: this run made it (or nobody's run did: an older mark goes). The note about
# the image goes too: it was about a disk that somebody removed by hand.
vm_disk_made() {
  local f
  for f in "$@"; do
    rm -f "$f.base"
    if [[ -n "${APPMAGE_VM_RUN_ID:-}" ]]; then printf '%s\n' "$APPMAGE_VM_RUN_ID" > "$f.made-by"; else rm -f "$f.made-by"; fi
  done
}

# vm_disk_is_ours <file|folder>: made by this very run.
vm_disk_is_ours() {
  [[ -n "${APPMAGE_VM_RUN_ID:-}" && -f "$1.made-by" && "$(cat "$1.made-by")" == "$APPMAGE_VM_RUN_ID" ]]
}

# vm_disk_keep <file|folder>...: out of the way under a new name, nothing lost.
vm_disk_keep() {
  local f name kept n
  for f in "$@"; do
    [[ -e "$f" ]] || continue
    name="$f.kept-$(date +%Y%m%d-%H%M%S)"; kept="$name"; n=1
    while [[ -e "$kept" ]]; do n=$((n + 1)); kept="$name-$n"; done
    mv -n -- "$f" "$kept" && [[ ! -e "$f" ]] || { echo "Error: could not keep $f as $kept; nothing was replaced." >&2; return 1; }
    rm -f -- "$f.made-by"
    [[ ! -e "$f.base" ]] || mv -n -- "$f.base" "$kept.base"
    echo "Kept: $kept" >&2
  done
}

# vm_disk_clear <file|folder>...: makes room for a new one.
vm_disk_clear() {
  local f
  for f in "$@"; do
    [[ -e "$f" ]] || continue
    if vm_disk_is_ours "$f"; then rm -rf -- "$f" "$f.made-by" "$f.base"; else vm_disk_keep "$f" || return 1; fi
  done
}

# vm_image_identity <image>: its size, its date and a sum over 64 pieces of its content, spread over the
# whole file. Reading all of a large image at every start would take too long.
vm_image_identity() {
  python3 -I - "$1" <<'PY'
import hashlib, os, sys
with open(sys.argv[1], "rb") as f:
    info, piece, total = os.fstat(f.fileno()), 1 << 16, hashlib.sha256()
    for n in range(64):
        f.seek(max(info.st_size - piece, 0) * n // 63)
        total.update(f.read(piece))
print(info.st_size, int(info.st_mtime), total.hexdigest())
PY
}

# vm_disk_check_base <base> <disk>: a disk that only holds the difference to <base> is unreadable once
# <base> was made anew, and would be damaged by a start. Says so and fails; touches no disk. Which image
# a disk was made on is noted beside it: the disk's own date says nothing once its VM ran on while the
# image was built anew. A disk without that note goes by the dates, and gets the note.
vm_disk_check_base() {
  local base="$1" disk="$2" now
  [[ -f "$disk" ]] || return 0
  now="$(vm_image_identity "$base")" || { echo "Error: can't read $base; nothing was changed." >&2; return 3; }
  if [[ -f "$disk.base" ]]; then [[ "$(cat "$disk.base")" != "$now" ]] || return 0
  elif [[ ! "$base" -nt "$disk" ]]; then printf '%s\n' "$now" > "$disk.base"; return 0; fi
  cat >&2 <<TEXT
Error: this is not the image that this VM's disk was made on, and the disk fits only that one. It was not touched.
  Disk:  $disk ($(du -h -- "$disk" | cut -f1), last changed $(date -r "$disk" '+%Y-%m-%d %H:%M'))
  Image: $base (from $(date -r "$base" '+%Y-%m-%d %H:%M'))
Two ways:
  - Start with a new disk: add --fresh-disk. The old disk, its UEFI settings and its virtual TPM are kept under a new name with the date.
  - Start the old disk: put the image it was made from back in that place, with its own date (cp -p).
TEXT
  return 3
}

# vm_image_check_build <disk folder> <image>...: before a build replaces these images. Refuses while a VM
# runs on one; names the disks of stopped VMs that fit only the old one.
vm_image_check_build() {
  local folder="$1" image real disk now; shift
  for image in "$@"; do
    [[ -f "$image" ]] || continue
    real="$(readlink -f "$image")"
    if [[ -n "$(find /proc/[0-9]*/fd -lname "$real" -print -quit 2>/dev/null)" ]]; then
      echo "Build refused: a running VM uses $image, and its disk would be useless without it. Stop the VM first." >&2
      return 3
    fi
    now="$(vm_image_identity "$real")" || return 3
    for disk in "$folder"/*.qcow2; do
      if [[ -f "$disk.base" && "$(cat "$disk.base")" == "$now" ]]; then
        echo "Note: $disk fits only the image that this build replaces. To start it again later, copy $image elsewhere now (cp -p)." >&2
      fi
    done
  done
}

# vm_disks_kept <root>: how many files are kept, and how much space they take. Says nothing when none are.
vm_disks_kept() {
  local root="$1" kept=()
  mapfile -t kept < <(find "$root/.runtime/" "${APPMAGE_VM_DISK_DIR:-$root/.runtime/vm-disks}/" "${APPMAGE_VM_TPM_DIR:-$HOME/.local/state/appmage-vm-tpm}/" \
    -maxdepth 1 -name '*.kept-*' ! -name '*.base' 2>/dev/null | sort -u)
  [[ ${#kept[@]} -eq 0 ]] || echo "Kept from earlier VMs: ${#kept[@]} (*.kept-<date>), $(du -shc -- "${kept[@]}" | tail -n 1 | cut -f1). Remove them by hand once nobody needs them."
}

# vm_instance_files <root> <name>: every file and folder that holds the state of a local VM.
# The image's own name follows the instance's, so "apps" never finds the disk of "apps-2".
vm_instance_files() {
  local root="$1" name="$2" disks f
  disks="${APPMAGE_VM_DISK_DIR:-$root/.runtime/vm-disks}"
  for f in "$root/.runtime/boot-$name-appmageos"*.qcow2 "$root/.runtime/OVMF_VARS_$name.fd" "$root/.runtime/coldboot-usb-$name.qcow2" \
    "$disks/installer-target-$name.qcow2" "$disks/installer-target-fixture-$name.qcow2" \
    "${APPMAGE_VM_TPM_DIR:-$HOME/.local/state/appmage-vm-tpm}/$name"; do
    [[ -e "$f" ]] && printf '%s\n' "$f"
  done
  return 0
}

# vm_instance_clear <root> <name>: a test starts or ends with this instance. Off with it, then its
# record; its files go only when this run made them.
vm_instance_clear() {
  local root="$1" name="$2" files=()
  ( cd "$root" && just instance stop --name "$name" ) >/dev/null 2>&1 || true
  mapfile -t files < <(vm_instance_files "$root" "$name")
  [[ ${#files[@]} -eq 0 ]] || vm_disk_clear "${files[@]}" || return 1
  ( cd "$root" && just instance delete --name "$name" --force ) >/dev/null 2>&1 || true
}
