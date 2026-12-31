#!/usr/bin/env bash
# The UEFI firmware (OVMF) for a VM on this computer: every distribution keeps it somewhere else.
#   vm_firmware code|secboot|vars    prints the file: the firmware, the one with Secure Boot, or the empty settings (NVRAM)
# The three come from one folder, because the sizes of firmware and settings must match. APPMAGE_VM_FIRMWARE_ROOT is for tests.
vm_firmware() {
  local share="${APPMAGE_VM_FIRMWARE_ROOT:-/usr/share}" set code secboot vars file
  for set in \
    "OVMF/OVMF_CODE_4M.fd OVMF/OVMF_CODE_4M.secboot.fd OVMF/OVMF_VARS_4M.fd" \
    "edk2/x64/OVMF_CODE.4m.fd edk2/x64/OVMF_CODE.secboot.4m.fd edk2/x64/OVMF_VARS.4m.fd" \
    "edk2/ovmf/OVMF_CODE.fd edk2/ovmf/OVMF_CODE.secboot.fd edk2/ovmf/OVMF_VARS.fd"; do # Debian and Ubuntu; Arch; Fedora
    read -r code secboot vars <<<"$set"
    [[ -f "$share/$code" && -f "$share/$vars" ]] || continue
    case "$1" in code) file=$code ;; secboot) file=$secboot ;; vars) file=$vars ;; *) echo "vm_firmware: code, secboot or vars" >&2; return 2 ;; esac
    [[ -f "$share/$file" ]] || { echo "The UEFI firmware here has no Secure Boot version ($share/$file)." >&2; return 1; }
    printf '%s\n' "$share/$file"
    return
  done
  echo "No UEFI firmware for VMs on this computer: install the package ovmf (Debian, Ubuntu) or edk2-ovmf (Arch, Fedora)." >&2
  return 1
}
