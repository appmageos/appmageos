#!/usr/bin/env bash
# vm-tpm.sh -- per-instance virtual TPM 2.0 (swtpm) for local dev VMs.
# Sourced by scripts/run-vm.sh, scripts/just/instance.sh and
# scripts/just/instance-tpm.sh; never run directly.
#
# State lives in $APPMAGE_VM_TPM_DIR/<instance> (default
# ~/.local/state/appmage-vm-tpm/<instance>), NOT under .runtime: Ubuntu's
# AppArmor profile for /usr/bin/swtpm (/etc/apparmor.d/usr.bin.swtpm) only
# lets swtpm write under the real path of $HOME (or /tmp, /var/lib/swtpm),
# and .runtime usually resolves to a separate data disk, where it is denied
# ("apparmor=DENIED operation=mknod profile=swtpm", seen 2026-12-17). The
# state is a few KB per instance, so the dev-data disk rule does not apply.
#
# swtpm runs with --terminate: it exits when QEMU closes the control
# connection, so stopping the VM stops its TPM. run-vm.sh also kills it on
# exit and `just instance stop` kills a leftover one by pid file.

vm_tpm_base_dir() { printf '%s\n' "${APPMAGE_VM_TPM_DIR:-$HOME/.local/state/appmage-vm-tpm}"; }
vm_tpm_state_dir() { printf '%s/%s\n' "$(vm_tpm_base_dir)" "$1"; }

# vm_tpm_pid <state-dir>: prints the pid of a live swtpm serving that dir.
vm_tpm_pid() {
  local dir="$1" pid
  [[ -f "$dir/swtpm.pid" ]] || return 1
  pid="$(tr -dc 0-9 < "$dir/swtpm.pid")"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null || return 1
  # Only ever signal a process that really is this dir's swtpm.
  tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -Fq -- "dir=$dir" || return 1
  printf '%s\n' "$pid"
}

# vm_tpm_stop <state-dir>: stop a leftover swtpm for that dir (no-op if none).
vm_tpm_stop() {
  local dir="$1" pid
  pid="$(vm_tpm_pid "$dir")" || { rm -f "$dir/swtpm.sock" "$dir/swtpm.pid"; return 0; }
  kill "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$dir/swtpm.sock" "$dir/swtpm.pid"
}

# vm_tpm_start <state-dir>: start swtpm in the background and wait for its
# control socket. Sets VM_TPM_PID and VM_TPM_SOCKET.
vm_tpm_start() {
  local dir="$1" swtpm="${APPMAGE_VM_SWTPM:-swtpm}" pid
  command -v "$swtpm" >/dev/null 2>&1 || {
    echo "Error: --tpm needs swtpm on this host (Ubuntu/Debian: apt install swtpm; Arch: pacman -S swtpm)." >&2
    return 1
  }
  mkdir -p "$dir"; chmod 700 "$dir"
  if pid="$(vm_tpm_pid "$dir")"; then
    echo "Error: a swtpm (PID $pid) is already serving $dir -- is this instance already running? 'just instance stop' clears a leftover one." >&2
    return 1
  fi
  rm -f "$dir/swtpm.sock" "$dir/swtpm.pid"
  "$swtpm" socket --tpm2 \
    --tpmstate "dir=$dir" \
    --ctrl "type=unixio,path=$dir/swtpm.sock" \
    --pid "file=$dir/swtpm.pid" \
    --log "file=$dir/swtpm.log,level=1" \
    --terminate </dev/null >/dev/null 2>&1 &
  VM_TPM_PID=$!
  VM_TPM_SOCKET="$dir/swtpm.sock"
  for _ in $(seq 1 50); do
    [[ -S "$VM_TPM_SOCKET" ]] && return 0
    kill -0 "$VM_TPM_PID" 2>/dev/null || break
    sleep 0.1
  done
  echo "Error: swtpm did not open $VM_TPM_SOCKET (see $dir/swtpm.log; AppArmor denials show in 'journalctl -k | grep swtpm')." >&2
  kill "$VM_TPM_PID" 2>/dev/null || true
  return 1
}

# vm_tpm_qemu_args <socket>: the QEMU arguments for one TPM 2.0 device.
# tpm-crb (the TPM 2.0 Command Response Buffer interface) is what libvirt
# picks for TPM 2.0 on x86_64 and what firmware TPMs (AMD fTPM, Intel PTT)
# on real laptops expose; OVMF's Tcg2 driver and the kernel's tpm_crb
# handle it. APPMAGE_VM_TPM_MODEL=tpm-tis switches to the older FIFO one.
vm_tpm_qemu_args() {
  VM_TPM_ARGS=(
    -chardev "socket,id=chrtpm,path=$1"
    -tpmdev emulator,id=tpm0,chardev=chrtpm
    -device "${APPMAGE_VM_TPM_MODEL:-tpm-crb},tpmdev=tpm0"
  )
}
