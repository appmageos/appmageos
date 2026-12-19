#!/usr/bin/env bash
# Shared QEMU acceleration detection. Source this, then call
# `qemu_accel_detect` -- it sets QEMU_ACCEL_ARGS (array) and
# QEMU_ACCEL_LABEL (string). Same logic run-vm.sh has used inline: prefer
# KVM + `-cpu host`, but fall back to TCG when /dev/kvm is absent,
# inaccessible, or present-but-unusable (this host itself virtualized
# without nested KVM). Duplicated here rather than sourced back into
# run-vm.sh for now -- a later pass can converge the two.

qemu_accel_detect() {
  QEMU_ACCEL_ARGS=(-accel kvm -cpu host)
  QEMU_ACCEL_LABEL="KVM (hardware-accelerated)"
  if [[ ! -e /dev/kvm ]]; then
    QEMU_ACCEL_ARGS=(-accel tcg -cpu max)
    QEMU_ACCEL_LABEL="TCG (software emulation -- /dev/kvm not present on this host)"
    return
  fi
  if [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
    QEMU_ACCEL_ARGS=(-accel tcg -cpu max)
    QEMU_ACCEL_LABEL="TCG (software emulation -- /dev/kvm exists but is not accessible to this user; check kvm group membership)"
    return
  fi
  local host_virt
  host_virt="$(systemd-detect-virt 2>/dev/null || echo none)"
  if [[ "$host_virt" != "none" ]]; then
    local nested_ok=0 nested_param value
    for nested_param in /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested; do
      if [[ -r "$nested_param" ]]; then
        value="$(cat "$nested_param" 2>/dev/null)"
        [[ "$value" == "1" || "$value" == "Y" || "$value" == "y" ]] && nested_ok=1
      fi
    done
    if [[ "$nested_ok" -eq 0 ]]; then
      QEMU_ACCEL_ARGS=(-accel tcg -cpu max)
      QEMU_ACCEL_LABEL="TCG (software emulation -- this host is itself virtualized ($host_virt) and nested KVM is not enabled)"
    fi
  fi
}
