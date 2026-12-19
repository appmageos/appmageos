#!/usr/bin/env python3
import json
import shutil
import sys
import subprocess
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
ARTIFACT_DIR = ROOT_DIR / ".runtime/screenshots"

# NOTE: QEMU HMP mouse_move cannot reposition the cursor here -- this VM runs
# with -display spice-app, which puts SPICE in client mouse mode: the guest's
# absolute pointer is a direct mirror of the host mouse position over the
# SPICE view and continuously overrides any QEMU-side input injection.
# Confirmed empirically (mouse_move had zero visible effect even against the
# explicitly selected tablet device). The only reliable way to park the
# cursor before a screenshot is to move the real host mouse over an empty
# area of the desktop before invoking this script. (VM-only concern --
# hardware instances have no such SPICE client-mouse-mode quirk.)


def instance_type(instance_name):
    """None for the legacy default-VM/QGA path (no --instance given);
    otherwise looks up the instance registry (same one run.sh/write.sh/
    logs.sh use) and returns "vm" or "hardware". Confirmed live
    2026-09-06 that `just screenshot` had no --instance support at all --
    it always captured whatever the local QGA socket pointed at, silently
    wrong for any real hardware instance (there is no QGA on real
    hardware to begin with)."""
    if not instance_name:
        return None
    result = subprocess.run(
        ["bash", str(ROOT_DIR / "scripts/lib/instance-store.sh"), "show", "--name", instance_name],
        capture_output=True, text=True, check=True,
    )
    return json.loads(result.stdout)["type"]


def run_via_qga(command):
    return subprocess.run(["python3", "scripts/qga-client.py", "run", command], capture_output=True, text=True)


def run_via_ssh(instance_name, command):
    return subprocess.run(
        ["bash", str(ROOT_DIR / "scripts/just/run.sh"), "--instance", instance_name, "--", command],
        capture_output=True, text=True,
    )


def find_active_session(run_remote):
    # Detect running GUI processes inside the guest/hardware.
    res = run_remote("ps -C wayfire,cage,shell -o user,pid,comm --no-headers")

    lines = [l.strip() for l in res.stdout.split("\n") if l.strip()]
    active_user = None
    active_pid = None

    for line in lines:
        parts = line.split()
        if len(parts) >= 2:
            active_user = parts[0]
            active_pid = parts[1]
            if "wayfire" in line:
                break

    if not active_user or not active_pid:
        # Default safety fallbacks
        return "appmage", "wayland-1", "/run/user/1000"

    # Read process environment to get WAYLAND_DISPLAY and XDG_RUNTIME_DIR
    env_res = run_remote(f"tr '\\0' '\\n' < /proc/{active_pid}/environ")

    env_lines = env_res.stdout.split("\n")
    wayland_display = "wayland-0"
    xdg_runtime_dir = "/run/user/1000" if active_user == "appmage" else "/run/user/969"

    for env_line in env_lines:
        if env_line.startswith("WAYLAND_DISPLAY="):
            wayland_display = env_line.split("=", 1)[1]
        elif env_line.startswith("XDG_RUNTIME_DIR="):
            xdg_runtime_dir = env_line.split("=", 1)[1]

    # Resolve actual UID of active user dynamically
    uid_res = run_remote(f"id -u {active_user}")
    uid = uid_res.stdout.strip()
    if uid:
        xdg_runtime_dir = f"/run/user/{uid}"

    socket_check = run_remote(
        f"test -S {xdg_runtime_dir}/{wayland_display} || find {xdg_runtime_dir} -maxdepth 1 -type s -name 'wayland-*' -printf '%f\\n' | head -n1"
    )
    detected_socket = socket_check.stdout.strip().splitlines()
    if detected_socket:
        wayland_display = detected_socket[-1]

    return active_user, wayland_display, xdg_runtime_dir


def get_screenshot_vm(output_path):
    output = Path(output_path)
    host_temp = Path("mkosi.extra/etc/skel/.config/screenshot_temp.png")
    host_temp.unlink(missing_ok=True)

    subprocess.run([
        "python3", "scripts/qga-client.py", "run",
        "mkdir -p /var/mnt/configshare && mountpoint -q /var/mnt/configshare || mount -t 9p -o trans=virtio,version=9p2000.L configshare /var/mnt/configshare"
    ], capture_output=True)

    active_user, wayland_display, xdg_runtime_dir = find_active_session(run_via_qga)
    print(f"Auto-detected active session: User={active_user}, Display={wayland_display}, RuntimeDir={xdg_runtime_dir}")

    res = subprocess.run([
        "python3", "scripts/qga-client.py", "run",
        f"sudo -u {active_user} XDG_RUNTIME_DIR={xdg_runtime_dir} WAYLAND_DISPLAY={wayland_display} grim /tmp/screenshot_temp.png"
    ], capture_output=True, text=True)

    if res.returncode != 0:
        print(f"Error executing grim inside VM: {res.stderr or res.stdout}", file=sys.stderr)
        sys.exit(1)

    subprocess.run([
        "python3", "scripts/qga-client.py", "run",
        "cp /tmp/screenshot_temp.png /var/mnt/configshare/screenshot_temp.png && rm -f /tmp/screenshot_temp.png"
    ], capture_output=True)

    if not host_temp.exists():
        print("Error: Wayland screenshot was not found in the shared host config directory.", file=sys.stderr)
        sys.exit(1)

    output.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(host_temp), str(output))
    save_output(output)


def get_screenshot_hardware(output_path, instance_name):
    """Same grim-based capture as the VM path, but over SSH -- there is
    no QGA socket or 9p configshare on real hardware. The captured file
    is pulled back with a plain `cat` over the same persistent SSH
    connection run/write/logs already use, capturing raw stdout bytes
    (no text decoding -- this is a binary PNG)."""
    output = Path(output_path)
    run_remote = lambda command: run_via_ssh(instance_name, command)

    active_user, wayland_display, xdg_runtime_dir = find_active_session(run_remote)
    print(f"Auto-detected active session: User={active_user}, Display={wayland_display}, RuntimeDir={xdg_runtime_dir}")

    res = run_remote(f"sudo -u {active_user} XDG_RUNTIME_DIR={xdg_runtime_dir} WAYLAND_DISPLAY={wayland_display} grim /tmp/screenshot_temp.png")
    if res.returncode != 0:
        print(f"Error executing grim on '{instance_name}': {res.stderr or res.stdout}", file=sys.stderr)
        sys.exit(1)

    pull = subprocess.run(
        ["bash", str(ROOT_DIR / "scripts/just/run.sh"), "--instance", instance_name, "--", "cat /tmp/screenshot_temp.png"],
        capture_output=True,
    )
    if pull.returncode != 0 or not pull.stdout:
        print(f"Error: could not pull the captured screenshot back from '{instance_name}'.", file=sys.stderr)
        sys.exit(1)

    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(pull.stdout)
    run_remote("rm -f /tmp/screenshot_temp.png")
    save_output(output)


def save_output(output):
    print(f"Screenshot saved to {output}")
    try:
        ai_path = Path("/tmp/opencode/screenshot_latest.png")
        ai_path.parent.mkdir(parents=True, exist_ok=True)
        ai_path.write_bytes(output.read_bytes())
        print(f"AI Ingestion Copy saved to {ai_path}")
    except Exception as e:
        print(f"Warning: Failed to save AI ingestion copy: {e}", file=sys.stderr)


if __name__ == '__main__':
    args = sys.argv[1:]
    instance_name = None
    if "--instance" in args:
        idx = args.index("--instance")
        instance_name = args[idx + 1]
        del args[idx:idx + 2]

    if len(args) != 1:
        print("Usage: screenshot_fix.py [--instance <name>] <name-or-output-path>", file=sys.stderr)
        sys.exit(1)

    requested = Path(args[0])
    if requested.suffix:
        output_path = requested
    else:
        ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
        output_path = ARTIFACT_DIR / f"{requested.name}.png"

    kind = instance_type(instance_name)
    if kind == "hardware":
        get_screenshot_hardware(str(output_path), instance_name)
    else:
        # No --instance, or --instance pointed at a type=vm entry -- both
        # go through the original QGA/9p path (the "default" VM's own
        # local QGA socket convention is unchanged for existing callers).
        get_screenshot_vm(str(output_path))
