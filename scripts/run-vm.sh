#!/usr/bin/env bash
set -e
echo "Parsing Dev VM CLI options..."

MOUSE_DEVICE="virtio-tablet-pci" # Default: absolute touch tablet
DISPLAY_TYPE="spice-app"          # Default display backend (interactive, GL-accelerated)
EXTRA_DISPLAY_OPTS=""
HEADLESS=false
INSTALLER_TEST=false
EPHEMERAL_BOOT=false
INSTANCE_NAME=""
SSH_PORT=2222
SSH_PORT_EXPLICIT=false
IMAGE_KIND="dev"
SERIAL_CONSOLE=false
NETWORK=true
START_OSPORTAL=true
TPM=false
OUTPUTS=1
FRESH_DISK=false
USB_DEVICE_ARGS=()
USB_IDS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mouse)
      MOUSE_DEVICE="virtio-mouse-pci" # Relative mouse device forcing SDL grab
      shift
      ;;
    --grab)
      EXTRA_DISPLAY_OPTS=",grab-by-default=on"
      shift
      ;;
    --display)
      if [[ -n "${2:-}" ]]; then
        DISPLAY_TYPE="$2"
        shift 2
      else
        echo "Error: --display requires an argument." >&2
        exit 1
      fi
      ;;
    --graphics)
      # qxl removed 2026-08-22: confirmed live it crash-loops this OS's
      # compositor (wayfire) -- qxl-vga has no working GL path for it, and
      # the resulting black-screen/high-CPU failure looked nothing like a
      # graphics-selection issue from the caller's side. There is exactly
      # one supported graphics path now: real GL acceleration, either via
      # a connected SPICE client (default) or headlessly via --headless
      # (egl-headless, a real host GPU render node, no client needed).
      echo "Error: --graphics is removed. This OS requires real GL acceleration --" >&2
      echo "there is no supported non-accelerated path. Use --headless for" >&2
      echo "accelerated-but-clientless (no SPICE/VNC viewer needed) operation." >&2
      exit 1
      ;;
    --headless)
      # egl-headless: real hardware-accelerated GL via a host DRM render
      # node (/dev/dri/renderD*), with no SPICE/VNC client ever needing to
      # connect. This is NOT the same as the old --display none: that left
      # virtio-vga-gl with no GL context provider at all and failed outright
      # ("OpenGL is not supported by the display"). egl-headless is QEMU's
      # actual purpose-built headless-GL mode -- the compositor gets a real
      # accelerated renderer and starts normally; there is nothing for an
      # external viewer to watch, which is fine, since this harness's own
      # screenshot/log/exec tooling all works over QGA/SSH inside the guest,
      # never via the QEMU display output.
      HEADLESS=true
      shift
      ;;
    --installer)
      INSTALLER_TEST=true
      shift
      ;;
    --ephemeral)
      EPHEMERAL_BOOT=true
      shift
      ;;
    --fresh-disk)
      FRESH_DISK=true
      shift
      ;;
    --serial-console)
      SERIAL_CONSOLE=true
      shift
      ;;
    --no-network)
      NETWORK=false
      shift
      ;;
    --no-osportal)
      START_OSPORTAL=false
      shift
      ;;
    --tpm)
      TPM=true
      shift
      ;;
    --outputs)
      [[ "${2:-}" =~ ^[1-4]$ ]] || { echo "Error: --outputs takes 1 to 4." >&2; exit 1; }
      OUTPUTS="$2"
      shift 2
      ;;
    --instance)
      [[ -n "${2:-}" && "$2" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo "Error: --instance requires a safe name." >&2; exit 1; }
      INSTANCE_NAME="$2"
      shift 2
      ;;
    --ssh-port)
      [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "Error: --ssh-port requires a port number." >&2; exit 1; }
      SSH_PORT="$2"
      SSH_PORT_EXPLICIT=true
      shift 2
      ;;
    --image-kind)
      [[ "${2:-}" == "dev" || "${2:-}" == "dev-container" || "${2:-}" == "release" ]] || { echo "Error: --image-kind must be dev, dev-container, or release." >&2; exit 1; }
      IMAGE_KIND="$2"
      shift 2
      ;;
    --usb)
      [[ "${2:-}" =~ ^([[:xdigit:]]{4}):([[:xdigit:]]{4})$ ]] || { echo "Error: --usb requires VENDOR:PRODUCT as four hexadecimal digits each." >&2; exit 1; }
      USB_VENDOR="${BASH_REMATCH[1]}"
      USB_PRODUCT="${BASH_REMATCH[2]}"
      USB_IDS+=("$USB_VENDOR:$USB_PRODUCT")
      USB_DEVICE_ARGS+=( -device "usb-host,vendorid=0x$USB_VENDOR,productid=0x$USB_PRODUCT" )
      shift 2
      ;;
    -h|--help)
      cat >&2 <<'USAGE'
Usage: run-vm.sh --instance <name> [options]

Required:
  --instance <name>       Isolated instance identity (safe name: a-z A-Z 0-9 _ -).
                           Everything -- boot overlay, UEFI NVRAM, QGA/monitor
                           sockets, SSH port -- is namespaced by this name. There
                           is no implicit default instance: pick one every time,
                           so a command never silently targets the wrong VM.
                           Prefer `just instance create/start` over calling this
                           script directly -- see project/docs/architecture/specs/
                           dev-instance-tooling.md.

Options:
  --image-kind <dev|dev-container|release>   Which built image to boot (default: dev).
  --installer              Attach a second scratch/target disk for installer
                            testing, and expose the boot medium as a real
                            removable USB device (usb-storage) instead of a
                            fixed disk -- matches real pendrive semantics.
  --headless               Real GL acceleration via a host DRM render node
                            (egl-headless), no SPICE/VNC client required. Use
                            for automated/scripted work. Its sound card is silent:
                            no host microphone or speakers. The default (no flag)
                            is an interactive SPICE-attached session.
  --ephemeral               Disposable boot overlay, deleted on exit. No state
                            survives this run at all.
  --fresh-disk              Start with a new disk, new UEFI settings and a new
                            virtual TPM, with --installer also a new target
                            disk. The old ones are kept under a new name with
                            the date.
                            Needed after the image was built anew: without it
                            the start stops and says so.
  --serial-console          Serial port goes to your terminal (stdio) instead
                            of a log file -- useful for watching boot live.
  --no-network              Zero network devices (-nic none). Also skips
                            starting OSPortal, since the VM couldn't reach it.
  --no-osportal             Skip starting OSPortal/OSPortalAgentManager, even
                            with network enabled. Use when you don't need
                            development provisioning URLs and want to save
                            host resources (e.g. browser-only work).
  --tpm                     Virtual TPM 2.0 (swtpm, tpm-crb) for encrypted-install
                            testing. State persists per instance in
                            ~/.local/state/appmage-vm-tpm/<name> (wipe it with
                            'just instance tpm clear'); --ephemeral gets a
                            throwaway one.
  --outputs <1-4>           Monitors the guest sees (virtio-gpu max_outputs), each 1920x1080,
                            for multi-monitor and mixed-scale testing. Default 1.
  --ssh-port <port>         Override the auto-assigned SSH port.
  --usb VENDOR:PRODUCT      Pass a real host USB device through (repeatable).
  --mouse                   Relative mouse device instead of the absolute
                            touch-tablet default.
  --grab                    Auto-grab keyboard/mouse into the VM window on focus.
  --display <type>          Override the SPICE-mode display backend (rarely
                            needed -- default spice-app is almost always right
                            for interactive use; use --headless for scripted use).
USAGE
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Run 'run-vm.sh --help' for usage." >&2
      exit 1
      ;;
  esac
done

if [[ -z "$INSTANCE_NAME" ]]; then
  echo "Error: --instance <name> is required -- there is no default instance." >&2
  echo "Run 'run-vm.sh --help' for usage, or prefer 'just instance create/start'." >&2
  exit 2
fi

# A named instance is an isolated VM and must therefore get isolated control
# endpoints without requiring callers to remember an additional --ssh-port.
# Keep the traditional default VM on 2222, but assign named instances a stable
# port from their name. Probe around registry and live-host collisions. An
# explicit --ssh-port always wins.
if [[ "$INSTANCE_NAME" != "default" && "$SSH_PORT_EXPLICIT" == false ]]; then
  # .runtime/instances.json (scripts/lib/instance-store.sh) replaced the
  # old .runtime/devices.json 2026-09-06 (TASK-163) -- same collision-probe
  # logic, new schema (.instances{name:{sshPort}} instead of
  # .devices{name:{port}}).
  REGISTRY_PATH=".runtime/instances.json"
  name_hash="$(printf '%s' "$INSTANCE_NAME" | cksum | awk '{print $1}')"
  candidate=$((22000 + name_hash % 1000))
  for _ in $(seq 1 1000); do
    registry_owner=""
    if [[ -f "$REGISTRY_PATH" ]]; then
      registry_owner="$(jq -r --argjson port "$candidate" --arg current "$INSTANCE_NAME" \
        '.instances | to_entries[]? | select(.key != $current and (.value.sshPort | tonumber? // -1) == $port) | .key' "$REGISTRY_PATH" | head -n1)"
    fi
    if [[ -z "$registry_owner" ]] && ! ss -ltn "sport = :$candidate" 2>/dev/null | tail -n +2 | grep -q .; then
      SSH_PORT="$candidate"
      break
    fi
    candidate=$((candidate + 1))
    [[ "$candidate" -le 22999 ]] || candidate=22000
  done
fi

for usb_id in "${USB_IDS[@]}"; do
  usb_location="$(lsusb -d "$usb_id" 2>/dev/null | head -n1 || true)"
  [[ "$usb_location" =~ Bus[[:space:]]([0-9]{3})[[:space:]]Device[[:space:]]([0-9]{3}) ]] || {
    echo "Error: USB device $usb_id is not connected." >&2
    exit 1
  }
  usb_node="/dev/bus/usb/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
  if [[ ! -w "$usb_node" ]]; then
    echo "Granting temporary QEMU access to $usb_id at $usb_node..."
    sudo setfacl -m "u:$(id -un):rw" "$usb_node"
  fi
done

# Build final display arguments. Exactly one supported non-interactive mode
# (--headless, egl-headless -- real GL via a host DRM render node, no
# client needed) and one interactive default (spice-app, GL via the
# connected client). qxl/no-GL paths are gone -- see --graphics above.
# Nobody listens to a headless VM: its sound card is silent and never
# reaches this computer's microphone and speakers.
AUDIO_DRIVER=pa
if [[ "$HEADLESS" == true ]]; then
  AUDIO_DRIVER=none
  RENDER_NODE="${APPMAGE_VM_RENDER_NODE:-/dev/dri/renderD128}"
  [[ -e "$RENDER_NODE" ]] || {
    echo "Error: --headless requires a DRM render node, none found at $RENDER_NODE." >&2
    echo "List available nodes with 'ls /dev/dri/', override with APPMAGE_VM_RENDER_NODE." >&2
    exit 1
  }
  FINAL_DISPLAY="egl-headless,rendernode=$RENDER_NODE"
elif [[ "$DISPLAY_TYPE" == "gtk" ]]; then
  FINAL_DISPLAY="${DISPLAY_TYPE},gl=on,grab-on-hover=on"
else
  FINAL_DISPLAY="${DISPLAY_TYPE},gl=on"
fi

# SPICE's default "agent mouse" injects the pointer through spice-vdagent's
# uinput device, whose range follows the X (Xwayland) screen. With a scaled
# output (e.g. 1.25) that screen is smaller than the 1920x1080 frame the host
# sends, so the guest pointer drifts away from the host one (two pointers,
# found 2026-12-03). agent-mouse=off keeps client mouse mode but feeds the
# virtio tablet directly, which the compositor maps correctly at any scale.
SPICE_ARGS=()
if [[ "$DISPLAY_TYPE" == spice* ]]; then
  SPICE_ARGS=(-spice agent-mouse=off)
fi

# KVM acceleration is a genuine speed requirement, not an optional nicety --
# but assuming it's always there breaks every environment where /dev/kvm is
# absent (no VT-x/AMD-V exposed to this machine) or merely inaccessible
# (permission on the device node), and "-cpu host" specifically requires
# real KVM passthrough -- it errors under plain TCG. Detect both cases and
# fall back to software emulation instead of hard-failing, and when this
# machine is itself already virtualized, only trust /dev/kvm if the host's
# hypervisor has actually turned on nested virtualization -- /dev/kvm can
# exist and be readable in that state while still being unable to create a
# working nested guest, which is a worse failure mode (a VM that starts but
# is unstable or silently falls back mid-boot) than just choosing TCG here.
ACCEL_ARGS=(-accel kvm -cpu host)
ACCEL_LABEL="KVM (hardware-accelerated)"
if [[ ! -e /dev/kvm ]]; then
    ACCEL_ARGS=(-accel tcg -cpu max)
    ACCEL_LABEL="TCG (software emulation -- /dev/kvm not present on this host)"
elif [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
    ACCEL_ARGS=(-accel tcg -cpu max)
    ACCEL_LABEL="TCG (software emulation -- /dev/kvm exists but is not accessible to this user; check kvm group membership)"
else
    HOST_VIRT="$(systemd-detect-virt 2>/dev/null || echo none)"
    if [[ "$HOST_VIRT" != "none" ]]; then
        NESTED_OK=0
        for nested_param in /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested; do
            if [[ -r "$nested_param" ]]; then
                value="$(cat "$nested_param" 2>/dev/null)"
                [[ "$value" == "1" || "$value" == "Y" || "$value" == "y" ]] && NESTED_OK=1
            fi
        done
        if [[ "$NESTED_OK" -eq 0 ]]; then
            ACCEL_ARGS=(-accel tcg -cpu max)
            ACCEL_LABEL="TCG (software emulation -- this host is itself virtualized ($HOST_VIRT) and nested KVM is not enabled)"
        fi
    fi
fi
echo "Using acceleration backend: $ACCEL_LABEL"

# Only when a build left root-owned files behind: an already-owned dist/ needs no sudo, so a
# VM can start from a session that has no sudo (agents, CI).
if [[ -n "$(find -L dist/ ! -user "$USER" -print -quit 2>/dev/null)" ]]; then
    sudo chown -R $USER:$USER dist/
fi
IMAGE_DIR="dist/$IMAGE_KIND"
IMAGE_ID="appmageos-$IMAGE_KIND"
if [[ "$IMAGE_KIND" == "dev-container" ]]; then
    IMAGE_DIR="dist/dev"
fi
IMAGE=$(ls "$IMAGE_DIR/${IMAGE_ID}_"*.raw 2>/dev/null | sort -V | tail -n 1)
if [[ -z "$IMAGE" && "$IMAGE_KIND" == "dev" ]]; then
    # Compatibility with development images built before artifact separation.
    IMAGE=$(ls dist/appmageos_*.raw 2>/dev/null | sort -V | tail -n 1)
fi
if [ -z "$IMAGE" ]; then
    echo "No $IMAGE_KIND .raw image found in $IMAGE_DIR/. Run 'just build-os $IMAGE_KIND' first."
    exit 1
fi
# Each concurrent VM needs private writable firmware variables. "default" is
# just another instance name here (2026-08-19: it used to be special-cased
# onto a single shared, non-regenerating $IMAGE_DIR/OVMF_VARS.fd and boot
# straight off the base .raw with no overlay at all -- see the overlay
# block below for why that stopped being viable once shipped images lost
# their build-time /var floor), so it gets the same per-instance path as
# every other name and regenerates together with its own overlay.
mkdir -p .runtime
source "$(dirname "$0")/lib/vm-firmware.sh"
# shellcheck source=lib/vm-disks.sh
source "$(dirname "$0")/lib/vm-disks.sh"
OVMF_CODE="$(vm_firmware code)"
OVMF_VARS=".runtime/OVMF_VARS_${INSTANCE_NAME}.fd"
# Shipped images now carry no build-time floor on /var (2026-08-19 --
# mkosi.profiles/*/mkosi.repart/20-var.conf pack it minimally, exactly like
# root, relying entirely on GrowFileSystem=yes at real persist/install
# time). A real install grows into whatever's left over on the *physical*
# disk/USB drive it's dd'd or repartitioned onto, which is virtually always
# bigger than the shipped image -- a QEMU overlay with zero headroom has no
# equivalent free space to grow into, so persistent-install testing here
# would silently have nothing to actually test. Give every disposable
# overlay -F raw's own virtual size plus headroom instead of exactly
# matching it, so `systemd-repart --include-partitions=var` (whatever calls
# it -- apply_portable_profile, apply_development_profile, a real disk
# install) has real free space here too. Each overlay is already its own
# file, isolated per instance (ephemeral: a fresh mktemp dir every run;
# named: one file per instance name) -- adding headroom here doesn't touch
# that isolation or the shared backing .raw, which stays read-only either
# way. Override with APPMAGE_VM_DISK_HEADROOM (qemu-img size syntax, e.g.
# "40G"); grow further later with 'just grow-vm-disk'.
DISK_HEADROOM="${APPMAGE_VM_DISK_HEADROOM:-20G}"
create_boot_overlay() {
    local backing="$1" output="$2" backing_bytes headroom_bytes
    backing_bytes="$(qemu-img info --output=json "$backing" | jq -r '.["virtual-size"]')"
    headroom_bytes="$(numfmt --from=iec "$DISK_HEADROOM")"
    qemu-img create -q -f qcow2 -F raw -b "$backing" -o "size=$((backing_bytes + headroom_bytes))" "$output"
}

BOOT_IMAGE="$IMAGE"
BOOT_FORMAT="raw"
BOOT_TMP_DIR=""
if [[ "$EPHEMERAL_BOOT" == true ]]; then
    mkdir -p .runtime
    BOOT_TMP_DIR="$(mktemp -d "$PWD/.runtime/boot-${INSTANCE_NAME}-XXXXXX")"
    BOOT_IMAGE="$BOOT_TMP_DIR/overlay.qcow2"
    BOOT_FORMAT="qcow2"
    create_boot_overlay "$(readlink -f "$IMAGE")" "$BOOT_IMAGE"
    OVMF_VARS="$BOOT_TMP_DIR/OVMF_VARS.fd"
    echo "Using disposable boot overlay: $BOOT_IMAGE (+$DISK_HEADROOM headroom for /var growth)"
else
    BOOT_IMAGE=".runtime/boot-${INSTANCE_NAME}-$(basename "$IMAGE").qcow2"
    BOOT_FORMAT="qcow2"
    # A persistent instance's boot overlay (including "default") is a
    # copy-on-write diff against $IMAGE's *content at creation time*. If
    # $IMAGE has since been rebuilt (just build-os), the overlay is now
    # diffing against bytes that no longer exist at that path -- silently
    # producing a corrupted-looking boot (confirmed live 2026-08-16: "VFS:
    # Unable to mount root fs" kernel panics and, once past that, a UEFI
    # shell drop-out because the carried-over OVMF_VARS below still
    # references the OLD image's partition UUIDs). So such a start stops
    # here. The overlay may hold a person's accounts and work: only
    # --fresh-disk makes a new one, and it keeps the old one.
    if [[ "$FRESH_DISK" == true ]]; then
        # qemu-img refuses a disk that a running VM holds.
        [[ ! -f "$BOOT_IMAGE" ]] || qemu-img info "$BOOT_IMAGE" >/dev/null || { echo "Error: $BOOT_IMAGE is in use or can't be read; stop the VM first. Nothing was changed." >&2; exit 3; }
        # shellcheck source=lib/vm-tpm.sh
        source "$(dirname "$0")/lib/vm-tpm.sh"
        ! vm_tpm_pid "$(vm_tpm_state_dir "$INSTANCE_NAME")" >/dev/null || { echo "Error: the virtual TPM of '$INSTANCE_NAME' still runs; stop the VM first. Nothing was changed." >&2; exit 3; }
        vm_disk_keep "$BOOT_IMAGE" "$OVMF_VARS" "$(vm_tpm_state_dir "$INSTANCE_NAME")"
    else
        vm_disk_check_base "$IMAGE" "$BOOT_IMAGE" || exit 3
    fi
    if [[ ! -f "$BOOT_IMAGE" ]]; then
        create_boot_overlay "$(readlink -f "$IMAGE")" "$BOOT_IMAGE"
        vm_disk_made "$BOOT_IMAGE"
        vm_disk_check_base "$IMAGE" "$BOOT_IMAGE" || exit 3
    fi
fi
if [[ ! -f "$OVMF_VARS" ]]; then
    mkdir -p "$(dirname "$OVMF_VARS")"
    cp "$(vm_firmware vars)" "$OVMF_VARS"
    chmod 644 "$OVMF_VARS"
    vm_disk_made "$OVMF_VARS"
fi
mkdir -p .runtime

# One EXIT trap for everything this script owns: the ephemeral overlay and
# the instance's swtpm (which also exits by itself when QEMU disconnects).
VM_TPM_PID=""
VM_TPM_TMP_DIR=""
cleanup_run_vm() {
    if [[ -n "$VM_TPM_PID" ]]; then
        kill "$VM_TPM_PID" 2>/dev/null || true
        wait "$VM_TPM_PID" 2>/dev/null || true
    fi
    [[ -z "$VM_TPM_TMP_DIR" ]] || rm -rf "$VM_TPM_TMP_DIR"
    if [[ -n "$BOOT_TMP_DIR" ]]; then
        rm -f "$BOOT_IMAGE" "$OVMF_VARS"
        rmdir "$BOOT_TMP_DIR" 2>/dev/null || true
    fi
}
trap cleanup_run_vm EXIT

# Virtual TPM 2.0 (--tpm): see scripts/lib/vm-tpm.sh for the state path and
# why it is not under .runtime.
TPM_ARGS=()
if [[ "$TPM" == true ]]; then
    # shellcheck source=lib/vm-tpm.sh
    source "$(dirname "$0")/lib/vm-tpm.sh"
    if [[ "$EPHEMERAL_BOOT" == true ]]; then
        mkdir -p "$(vm_tpm_base_dir)"
        VM_TPM_TMP_DIR="$(mktemp -d "$(vm_tpm_base_dir)/${INSTANCE_NAME}-ephemeral-XXXXXX")"
        TPM_STATE_DIR="$VM_TPM_TMP_DIR"
    else
        TPM_STATE_DIR="$(vm_tpm_state_dir "$INSTANCE_NAME")"
        [[ -d "$TPM_STATE_DIR" ]] || { mkdir -p "$TPM_STATE_DIR"; vm_disk_made "$TPM_STATE_DIR"; }
    fi
    vm_tpm_start "$TPM_STATE_DIR"
    vm_tpm_qemu_args "$VM_TPM_SOCKET"
    TPM_ARGS=("${VM_TPM_ARGS[@]}")
    echo "Using virtual TPM 2.0: swtpm PID $VM_TPM_PID, state $TPM_STATE_DIR, device ${APPMAGE_VM_TPM_MODEL:-tpm-crb}"
fi

# Absent in a git worktree (no sibling AppBuilder): only needed below when OSPortal is started.
# Default: an AppBuilder checkout next to this repository; set APPBUILDER_DIR to use another one.
APPBUILDER_DIR="${APPBUILDER_DIR:-$(cd "$(dirname "$0")/../.." && pwd)/AppBuilder}"
if [[ "$NETWORK" == false ]]; then
    echo "Skipping OSPortal startup: --no-network means the VM couldn't reach it anyway."
elif [[ "$START_OSPORTAL" == false ]]; then
    echo "Skipping OSPortal startup: --no-osportal was passed."
elif [[ ! -d "$APPBUILDER_DIR/MageLink" ]]; then
    echo "Warning: AppBuilder OSPortal checkout not found at $APPBUILDER_DIR; development provisioning URLs may be unavailable." >&2
else
    echo "Ensuring OSPortal and OSPortalAgentManager are running for development provisioning..."
    # No env overrides here on purpose: ab.workspace.json's own
    # services.OSPortal.environment already declares APPMAGEOS_ARTIFACT_ROOT
    # correctly for both local and the hosted server (see the subsystem-extension-identity
    # design doc). A second script-level override is exactly what silently
    # broke subsystem discovery before — don't reintroduce it here.
    APPBUILDER_DIR="$APPBUILDER_DIR" bash "$(dirname "$0")/just/dev-portal-start.sh" >.runtime/osportal-start.log 2>&1 || {
        echo "Failed to start OSPortal. See .runtime/osportal-start.log" >&2
        exit 1
    }
fi

echo "Booting $IMAGE..."
echo "Using display surface: $FINAL_DISPLAY$EXTRA_DISPLAY_OPTS"
echo "Using mouse device: $MOUSE_DEVICE"

# xres/yres here is what QEMU's virtio-gpu advertises as its EDID
# *preferred* mode -- confirmed live 2026-08-22, this was silently making
# the greeter (which has no explicit [output:...] override and correctly
# follows Wayfire's own auto-detected preferred mode) land on a fake
# 720p in every VM boot, while the desktop session only avoided it by
# explicitly overriding to 1920x1080 in skel/wayfire.ini. That made the
# VM incapable of faithfully reproducing (or ruling out) the real-hardware
# 720p-greeter bug this was meant to help debug -- the VM's own "wrong"
# baseline was manufactured right here, unrelated to any Wayfire config.
# 1920x1080 matches the desktop session's own explicit target resolution,
# so both now agree without needing a risky explicit `mode=auto` in
# wayfire.ini (see TASK reference in that file's git history for why that
# specific approach was reverted).
GRAPHICS_DEVICE="virtio-vga-gl,edid=on,xres=1920,yres=1080"
# --outputs N: N heads on the same device (Virtual-1..N in the guest); the guest's Display settings place them.
[[ "$OUTPUTS" == "1" ]] || GRAPHICS_DEVICE+=",max_outputs=$OUTPUTS"
echo "Using graphics device: $GRAPHICS_DEVICE"

QGA_SOCKET="/tmp/qemu-ga.sock"
MONITOR_SOCKET="/tmp/qemu-monitor.sock"
if [[ "$INSTANCE_NAME" != "default" ]]; then
    QGA_SOCKET="/tmp/qemu-ga-${INSTANCE_NAME}.sock"
    MONITOR_SOCKET="/tmp/qemu-monitor-${INSTANCE_NAME}.sock"
fi

# Registering into instance-store here (rather than only in instance.sh's
# `start` action, which parses this log's own printed port back out) means
# a caller who runs this script directly, bypassing `just instance start`,
# still gets a usable, --instance-addressable record with the ACTUAL
# ports chosen above -- not stale/absent. Deliberately NOT setting `pid`
# here: this script never execs into qemu (it stays the foreground parent
# the whole time qemu runs), so $$ would technically stay alive for the
# right duration, but instance.sh's own post-start `set` call already
# records the real pgrep-matched qemu pid moments later -- leave that as
# the one source of truth for `pid` rather than have two writers agree by
# coincidence.
"$(dirname "$0")/lib/instance-store.sh" create --name "$INSTANCE_NAME" --type vm >/dev/null 2>&1 || true
"$(dirname "$0")/lib/instance-store.sh" set --name "$INSTANCE_NAME" "sshPort=$SSH_PORT" "qgaSocket=$QGA_SOCKET" "monitorSocket=$MONITOR_SOCKET" >/dev/null 2>&1 || true
echo "Control endpoints: SSH 127.0.0.1:$SSH_PORT, QGA $QGA_SOCKET"

INSTALLER_DRIVE_ARGS=()
# Defaults to on for --installer runs (still overridable either way via
# the env var: APPMAGE_VM_REMOVABLE_BOOT=0 forces it back off, =1 forces
# it on even outside --installer) -- installer/eject/hardware-parity
# testing is exactly the scenario this exists for, so it shouldn't
# require remembering an undocumented env var on top of --installer
# every time. Left off by default for plain (non-installer) dev VM
# usage, where USB block-device semantics for the main working disk
# would be a pure downside with nothing to gain.
REMOVABLE_BOOT_DEFAULT=false
[[ "$INSTALLER_TEST" == true ]] && REMOVABLE_BOOT_DEFAULT=true
REMOVABLE_BOOT="${APPMAGE_VM_REMOVABLE_BOOT:-}"
if [[ -z "$REMOVABLE_BOOT" ]]; then
    [[ "$REMOVABLE_BOOT_DEFAULT" == true ]] && REMOVABLE_BOOT=1 || REMOVABLE_BOOT=0
fi
if [[ "$REMOVABLE_BOOT" == "1" ]]; then
    # Real installer/live-boot fidelity: virtio-blk-pci (the previous
    # unconditional default) makes the guest kernel see a FIXED disk (no
    # /sys/block/*/removable=1) -- eject-media UI and removable-media-
    # aware behavior were never exercised under realistic conditions.
    # usb-storage with removable=true makes the guest see a genuine USB
    # mass-storage device instead, matching what a real installer
    # pendrive looks like to the OS. Requires qemu-xhci (already present
    # below) as the USB controller to attach to.
    BOOT_DEVICE_ARGS=(-device usb-storage,drive=hd0,removable=true,bootindex=1)
else
    BOOT_DEVICE_ARGS=(-device virtio-blk-pci,drive=hd0,bootindex=1)
fi
SERIAL_ARGS=(-serial file:qemu_boot_log.txt)
if [[ "$SERIAL_CONSOLE" == true ]]; then
    SERIAL_ARGS=(-serial stdio)
fi
if [[ "$INSTALLER_TEST" == true ]]; then
    VM_DISK_DIR="${APPMAGE_VM_DISK_DIR:-.runtime/vm-disks}"
    mkdir -p "$VM_DISK_DIR"
    if [[ -n "${APPMAGE_INSTALLER_TARGET_FIXTURE:-}" ]]; then
        # Coexistence testing (TASK-110/disk-installer work): back the
        # second disk with a real, pre-installed-OS fixture (e.g.
        # .runtime/fixtures/ubuntu-coexist-base.qcow2, see
        # scripts/build-ubuntu-coexist-fixture.sh) via a disposable
        # overlay -- the fixture itself is never written to, and every
        # test run gets a clean copy regardless of what a previous test
        # did to it. Separate filename from the blank-disk path below so
        # switching between fixture/blank across runs of the same
        # --instance never accidentally reuses a stale disk of the wrong
        # kind.
        INSTALLER_TARGET="$VM_DISK_DIR/installer-target-fixture-${INSTANCE_NAME}.qcow2"
        FIXTURE="$(readlink -f "$APPMAGE_INSTALLER_TARGET_FIXTURE")"
        [[ -f "$FIXTURE" ]] || { echo "APPMAGE_INSTALLER_TARGET_FIXTURE not found: $APPMAGE_INSTALLER_TARGET_FIXTURE" >&2; exit 1; }
        if [[ "$FRESH_DISK" == true ]]; then
            vm_disk_keep "$INSTALLER_TARGET"
        else
            vm_disk_check_base "$FIXTURE" "$INSTALLER_TARGET" || exit 3
        fi
        if [[ ! -f "$INSTALLER_TARGET" ]]; then
            echo "New installer target on top of the fixture: $FIXTURE"
            qemu-img create -q -f qcow2 -F qcow2 -b "$FIXTURE" "$INSTALLER_TARGET" ${APPMAGE_VM_FIXTURE_SIZE:+"$APPMAGE_VM_FIXTURE_SIZE"}
            vm_disk_made "$INSTALLER_TARGET"
            vm_disk_check_base "$FIXTURE" "$INSTALLER_TARGET" || exit 3
        fi
        echo "Using fixture-backed installer target: $INSTALLER_TARGET (overlay of $FIXTURE, never written back)"
    else
        INSTALLER_TARGET="$VM_DISK_DIR/installer-target-${INSTANCE_NAME}.qcow2"
        INSTALLER_TARGET_SIZE="${APPMAGE_VM_INSTALLER_TARGET_SIZE:-32G}"
        [[ "$FRESH_DISK" != true ]] || vm_disk_keep "$INSTALLER_TARGET"
        if [[ ! -f "$INSTALLER_TARGET" ]]; then
            qemu-img create -q -f qcow2 "$INSTALLER_TARGET" "$INSTALLER_TARGET_SIZE"
            vm_disk_made "$INSTALLER_TARGET"
        fi
        echo "Using disposable installer target: $INSTALLER_TARGET ($INSTALLER_TARGET_SIZE sparse, blank)"
    fi
    # bootindex=2: OVMF rebuilds BootOrder from QEMU's boot list on every
    # start and drops entries for disks that are not in it, so without it
    # the installer's "AppMageOS" entry vanished and the VM fell to the EFI
    # shell once the stick was gone (2026-12-18). Real firmware keeps it.
    INSTALLER_DRIVE_ARGS=(
        -drive "file=$INSTALLER_TARGET,format=qcow2,if=none,id=installer-target"
        -device virtio-blk-pci,drive=installer-target,serial=APPMAGE-INSTALLER-TARGET,bootindex=2
    )
fi

# QEMU adds its own default NIC (e1000 + usermode SLIRP, with real outbound
# internet access) whenever no -net/-nic/-netdev option is given AT ALL --
# omitting the netdev args here would NOT actually give a network-free VM
# (confirmed live 2026-08-19 in boot-pendrive.sh's own version of this same
# bug). -nic none is the only way to get zero network devices.
NET_ARGS=(-netdev user,id=net0,hostfwd=tcp:127.0.0.1:"$SSH_PORT"-:22 -device virtio-net-pci,netdev=net0,romfile=)
[[ "$NETWORK" == false ]] && NET_ARGS=(-nic none)

# Dev QEMU: `just build-dev-qemu` builds the host's QEMU plus tools/custom-builds/qemu/patches/ (upright
# virtio-gpu-gl hardware cursor, QEMU #2315) into .runtime/qemu-dev; it is used whenever
# present. APPMAGE_VM_QEMU overrides the binary. Guests pair it with
# /etc/appmage/compositor-cursor=hardware (an unpatched QEMU draws that cursor upside down).
QEMU_BIN="${APPMAGE_VM_QEMU:-}"
if [[ -z "$QEMU_BIN" ]]; then
    QEMU_BIN=qemu-system-x86_64
    _dev_qemu="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.runtime/qemu-dev/bin/qemu-system-x86_64"
    [[ -x "$_dev_qemu" ]] && QEMU_BIN="$_dev_qemu"
fi
# The dev build ships no firmware; use the host's (same QEMU version), as Ubuntu's own binary does.
QEMU_DATA_ARGS=()
[[ "$QEMU_BIN" == */.runtime/qemu-dev/* ]] && QEMU_DATA_ARGS=(-L /usr/share/qemu -L /usr/share/seabios -L /usr/lib/ipxe/qemu)
echo "QEMU: $QEMU_BIN" >&2

"$QEMU_BIN" "${QEMU_DATA_ARGS[@]}" -m "${APPMAGE_VM_MEM:-8G}" -smp "${APPMAGE_VM_SMP:-6}" -machine q35 \
    -name "guest=appmageos-$INSTANCE_NAME,process=qemu-$INSTANCE_NAME" \
    "${ACCEL_ARGS[@]}" \
    -boot menu=off,strict=on \
    -drive if=pflash,format=raw,readonly=on,file="$OVMF_CODE" \
    -drive if=pflash,format=raw,file="$OVMF_VARS" \
    "${NET_ARGS[@]}" \
    -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0 \
    -device "$MOUSE_DEVICE" \
    -device qemu-xhci \
    "${USB_DEVICE_ARGS[@]}" \
    -fsdev local,path=$PWD/mkosi.extra/etc/skel/.config,security_model=none,id=fsdev0 \
    -device virtio-9p-pci,fsdev=fsdev0,mount_tag=configshare \
    -chardev socket,path="$QGA_SOCKET",server=on,wait=off,id=qga0 -device virtio-serial-pci -device virtserialport,chardev=qga0,name=org.qemu.guest_agent.0 \
    -chardev spicevmc,id=vdagent,name=vdagent -device virtserialport,chardev=vdagent,name=com.redhat.spice.0 \
    -monitor unix:"$MONITOR_SOCKET",server,nowait \
    -drive file="$BOOT_IMAGE",format="$BOOT_FORMAT",if=none,id=hd0${APPMAGE_VM_DRIVE_CACHE:+,cache=$APPMAGE_VM_DRIVE_CACHE}${APPMAGE_VM_DRIVE_AIO:+,aio=$APPMAGE_VM_DRIVE_AIO} \
    "${BOOT_DEVICE_ARGS[@]}" \
    "${INSTALLER_DRIVE_ARGS[@]}" \
    "${TPM_ARGS[@]}" \
    -device "$GRAPHICS_DEVICE" -display "$FINAL_DISPLAY,show-cursor=off$EXTRA_DISPLAY_OPTS" \
    "${SPICE_ARGS[@]}" \
    -audio "driver=$AUDIO_DRIVER,model=hda" \
    "${SERIAL_ARGS[@]}"
