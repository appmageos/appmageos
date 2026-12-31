#!/usr/bin/env bash
# vm_firmware finds the matching firmware and settings of each distribution, and says what is missing.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
source "$root/scripts/lib/vm-firmware.sh"
tmp=$(mktemp -d); trap 'rm -rf -- "$tmp"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
export APPMAGE_VM_FIRMWARE_ROOT="$tmp"
put() { mkdir -p "$(dirname "$tmp/$1")"; touch "$tmp/$1"; }
is() { [[ "$(vm_firmware "$1")" == "$tmp/$2" ]] || fail "$1 is not $2"; }

! vm_firmware code 2>"$tmp/said" || fail "nothing is there"
grep -q edk2-ovmf "$tmp/said" || fail "it doesn't name the package"
put edk2/ovmf/OVMF_CODE.fd; put edk2/ovmf/OVMF_VARS.fd
is code edk2/ovmf/OVMF_CODE.fd; is vars edk2/ovmf/OVMF_VARS.fd
! vm_firmware secboot 2>/dev/null || fail "a missing Secure Boot firmware must be an error, never the plain one"
put edk2/x64/OVMF_CODE.4m.fd # without its settings this set doesn't count
is code edk2/ovmf/OVMF_CODE.fd
put edk2/x64/OVMF_VARS.4m.fd; put edk2/x64/OVMF_CODE.secboot.4m.fd
is code edk2/x64/OVMF_CODE.4m.fd; is vars edk2/x64/OVMF_VARS.4m.fd; is secboot edk2/x64/OVMF_CODE.secboot.4m.fd
put OVMF/OVMF_CODE_4M.fd; put OVMF/OVMF_VARS_4M.fd; put OVMF/OVMF_CODE_4M.secboot.fd
is code OVMF/OVMF_CODE_4M.fd; is vars OVMF/OVMF_VARS_4M.fd; is secboot OVMF/OVMF_CODE_4M.secboot.fd

# No VM script goes around it.
if grep -nE '/usr/share/(OVMF|edk2)' "$root"/scripts/{run-vm,cold-boot-vm,vm-debug-boot,boot-pendrive}.sh "$root/scripts/remote-vm/appmage-remote-vm-run"; then fail "a VM script names one distribution's file"; fi
echo "vm-firmware: ok"
