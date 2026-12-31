#!/usr/bin/env bash
# vm-disks.test.sh -- no script deletes a VM's disk or UEFI settings that the same run didn't make.
# Everything here is a small fake file in a throwaway folder; nothing boots.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
unset APPMAGE_VM_RUN_ID APPMAGE_VM_DISK_DIR APPMAGE_INSTALLER_TARGET_FIXTURE

repo="$tmp/repo"
mkdir -p "$repo/scripts/just" "$repo/scripts/lib" "$repo/dist/dev" "$repo/.runtime/vm-disks" "$tmp/bin" "$tmp/tpm"
cp "$root/scripts/run-vm.sh" "$repo/scripts/"
cp "$root/scripts/just/instance.sh" "$repo/scripts/just/"
cp "$root"/scripts/lib/{instance-store,vm-tpm,vm-firmware}.sh "$repo/scripts/lib/"
[[ ! -f "$root/scripts/lib/vm-disks.sh" ]] || cp "$root/scripts/lib/vm-disks.sh" "$repo/scripts/lib/"
image="$repo/dist/dev/appmageos-dev_1.raw"; truncate -s 16M "$image"
printf '#!/bin/sh\necho started >> "%s/starts"\n' "$tmp" > "$tmp/bin/qemu"; chmod +x "$tmp/bin/qemu"
export APPMAGE_VM_QEMU="$tmp/bin/qemu" APPMAGE_VM_TPM_DIR="$tmp/tpm"

disk="$repo/.runtime/boot-work-appmageos-dev_1.raw.qcow2"; vars="$repo/.runtime/OVMF_VARS_work.fd"
runvm() { (cd "$repo" && ./scripts/run-vm.sh --no-network --instance work "$@") >"$tmp/out" 2>&1; }
starts() { [[ -f "$tmp/starts" ]] && wc -l < "$tmp/starts" || echo 0; }
old_state() {
  rm -f "$repo/.runtime/"*work* "$tmp/starts"
  qemu-img create -q -f qcow2 "$disk" 32M; echo "the settings" > "$vars"
  touch -d '2026-01-02 03:04' "$disk" "$vars"; before="$(sha256sum "$disk" "$vars")"
}

# --- the image was built anew: the start stops, and both files are as they were ---
old_state
if runvm; then code=0; else code=$?; fi
[[ "$(sha256sum "$disk" "$vars" 2>/dev/null)" == "$before" ]] || fail "an older disk or its UEFI settings were replaced"
[[ "$code" -ne 0 && "$(starts)" -eq 0 ]] || fail "the VM started on a disk that doesn't fit the image"
grep -q "boot-work-appmageos-dev_1.raw.qcow2 (.*2026-01-02 03:04)" "$tmp/out" || fail "the message doesn't name the disk, its size and its date"
grep -q -- "--fresh-disk" "$tmp/out" && grep -q "cp -p" "$tmp/out" || fail "the message doesn't name both ways"

# --- --fresh-disk: a new disk, the old files kept with their content ---
runvm --fresh-disk || { cat "$tmp/out" >&2; fail "--fresh-disk did not start"; }
[[ "$(starts)" -eq 1 && -f "$disk" ]] || fail "no new disk"
kept=("$disk".kept-*) kept_vars=("$vars".kept-*)
[[ "$(sha256sum "${kept[0]}" "${kept_vars[0]}" | cut -d' ' -f1)" == "$(cut -d' ' -f1 <<<"$before")" ]] || fail "the kept files changed"
runvm || fail "the new disk doesn't start again"
runvm --fresh-disk || fail "--fresh-disk without a newer image"
[[ "$(find "$repo/.runtime" -name "$(basename "$disk").kept-*" ! -name '*.base' | wc -l)" -eq 2 ]] || fail "the second old disk was not kept beside the first"

# --- built anew while the VM still wrote to its disk: the disk is the newer file, and still doesn't fit ---
truncate -s 0 "$image"; truncate -s 16M "$image"; printf another | dd of="$image" conv=notrunc status=none
touch -d '2026-01-01' "$image"; touch "$disk"; sum="$(sha256sum < "$disk")"
if runvm; then fail "started on another image than the disk's own, because the disk is the newer file"; fi
[[ "$(sha256sum < "$disk")" == "$sum" ]] || fail "the disk of another image was touched"
grep -q "not the image that this VM's disk was made on" "$tmp/out" || fail "no clear sentence about the image"
cp -p "$image" "$tmp/own.raw"
runvm --fresh-disk || fail "--fresh-disk on another image"
printf changed | dd of="$image" conv=notrunc status=none; touch -r "$tmp/own.raw" "$image"
if runvm; then fail "an image of the same size and date with other content passed"; fi
cp -p "$tmp/own.raw" "$image"; runvm || fail "the disk's own image, put back, is refused"

# --- --fresh-disk keeps the installer's target and the virtual TPM too ---
plain="$repo/.runtime/vm-disks/installer-target-work.qcow2"; echo "an installation" > "$plain"
mkdir -p "$tmp/tpm/work"; echo "a key" > "$tmp/tpm/work/state"
runvm --installer --fresh-disk || { cat "$tmp/out" >&2; fail "--installer --fresh-disk"; }
kept=("$plain".kept-*) kept_tpm=("$tmp/tpm/work".kept-*)
[[ "$(cat "${kept[0]}" 2>/dev/null)" == "an installation" ]] || fail "the old installation was not kept"
[[ "$(cat "${kept_tpm[0]}/state" 2>/dev/null)" == "a key" && ! -e "$tmp/tpm/work/state" ]] || fail "the old virtual TPM was not kept"
[[ "$(cd "$repo" && ./scripts/just/instance.sh list 2>&1)" == *"Kept from earlier VMs: "* ]] || fail "the list doesn't say what is kept"

# --- a build doesn't take the image away under a running VM, and names the disks that need it ---
[[ "$(grep -c '^vm_image_check_build ' "$root/scripts/build-os.sh")" -eq 2 ]] || fail "build-os.sh replaces an image without looking"
check_build() { bash -c 'source "$1"; vm_image_check_build "$2" "$3"' _ "$root/scripts/lib/vm-disks.sh" "$repo/.runtime" "$image" >"$tmp/out" 2>&1; }
check_build || fail "a build without a running VM is refused"
grep -q "boot-work-appmageos-dev_1.raw.qcow2 fits only the image" "$tmp/out" || fail "the build doesn't name the disk that needs the old image"
exec 9<"$image"
if check_build; then fail "a build would replace the image of a running VM"; fi
exec 9<&-

# --- the same for a disk on top of a fixture ---
fixture="$tmp/fixture.qcow2"; target="$repo/.runtime/vm-disks/installer-target-fixture-work.qcow2"
qemu-img create -q -f qcow2 "$fixture" 32M; echo "somebody's work" > "$target"; touch -d '2026-01-02 03:04' "$target"
if APPMAGE_INSTALLER_TARGET_FIXTURE="$fixture" runvm --installer; then fail "started with an older disk on a newer fixture"; fi
[[ "$(cat "$target")" == "somebody's work" ]] || fail "the disk on the fixture was overwritten"

# --- a disk removed by hand leaves its note behind: the new disk is not held to it ---
rm -f "$disk"; echo "another image" > "$disk.base"
runvm || { cat "$tmp/out" >&2; fail "a new disk was held to the note of a removed one"; }

# --- delete is for deleting: only this instance, and not what was kept ---
other="$repo/.runtime/boot-work-2-appmageos-dev_1.raw.qcow2"; echo other > "$other"
(cd "$repo" && ./scripts/just/instance.sh delete --name work >"$tmp/out" 2>&1) || { cat "$tmp/out" >&2; fail "delete"; }
[[ ! -e "$disk" && ! -e "$vars" ]] || fail "delete left the instance's files"
[[ -f "$other" ]] || fail "deleting 'work' deleted the disk of 'work-2'"
kept=("$disk".kept-*); [[ -e "${kept[0]}" ]] || fail "delete took a kept disk"

# --- a test run clears its own files and keeps every other ---
source "$root/scripts/lib/vm-disks.sh"
a="$tmp/a.qcow2" b="$tmp/b.qcow2" c="$tmp/c"
echo mine > "$a"; APPMAGE_VM_RUN_ID=run-1 vm_disk_made "$a"
echo theirs > "$b"; mkdir "$c"; APPMAGE_VM_RUN_ID=run-0 vm_disk_made "$c"
APPMAGE_VM_RUN_ID=run-1 vm_disk_clear "$a" "$b" "$c" "$tmp/none" 2>/dev/null
[[ ! -e "$a" && ! -e "$a.made-by" ]] || fail "the run's own disk stayed"
kept=("$b".kept-*) kept_c=("$c".kept-*)
[[ ! -e "$b" && "$(cat "${kept[0]}")" == theirs && -d "${kept_c[0]}" ]] || fail "a disk of another run was not kept"
echo again > "$a"; vm_disk_made "$a"; vm_disk_clear "$a" 2>/dev/null
kept=("$a".kept-*); [[ "$(cat "${kept[0]}")" == again ]] || fail "without a run nothing may count as its own"

# --- no script deletes these files by itself; run-vm.sh's own throwaway start (--ephemeral) is the one exception ---
bad="$(grep -nE '\brm -[rf]+ .*(OVMF_VARS|BOOT_IMAGE|OVERLAY"|CLONE|installer-target|coldboot-usb|boot-\$)' \
  "$root"/scripts/*.sh "$root"/scripts/just/*.sh "$root"/scripts/lib/*.sh | grep -v '/remote-vm\.sh:' || true)"
[[ "$(wc -l <<<"$bad")" -eq 1 && "$bad" == */run-vm.sh:* ]] || fail "deletes a VM's disk without scripts/lib/vm-disks.sh: $bad"
echo "vm-disks: ok"
