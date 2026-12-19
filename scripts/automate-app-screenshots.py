#!/usr/bin/env python3
import json
import subprocess
import time
import os
import sys

# AppMageOS Comprehensive Application, Overlay, Panel, and Context Menu Pipeline

SOCKET_PATH = os.environ.get('QGA_SOCKET_PATH', '/tmp/qemu-ga-installer-dev.sock')
if not os.path.exists(SOCKET_PATH):
    sockets = [s for s in os.listdir('/tmp') if s.startswith('qemu-ga') and s.endswith('.sock')]
    if sockets:
        SOCKET_PATH = os.path.join('/tmp', sockets[0])

if not os.path.exists(SOCKET_PATH):
    print(f"Error: QEMU Guest Agent socket not found at {SOCKET_PATH}. Is Dev VM running?")
    sys.exit(1)

HOST_DOCS_ASSETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "project/docs/assets/user-guide")

def run_guest_cmd(cmd):
    qga_cmd = ["python3", "scripts/qga-client.py", "run", cmd]
    env = os.environ.copy()
    env["QGA_SOCKET_PATH"] = SOCKET_PATH
    res = subprocess.run(qga_cmd, capture_output=True, text=True, env=env)
    return res.stdout.strip()

def run_rpc(method, params=None, uid=1000):
    payload_str = f" '{json.dumps(params)}'" if params else ""
    cmd = f"os-cfg rpc call {method}{payload_str} --uid {uid}"
    out = run_guest_cmd(cmd)
    try:
        return json.loads(out)
    except Exception:
        return out

def close_all_windows():
    print("  🧹 Closing all open windows...")
    close_overlay()
    windows = run_rpc("DesktopWindowRpc.listWindows")
    if isinstance(windows, list):
        for w in windows:
            w_id = w.get("id")
            if w_id:
                run_rpc("DesktopWindowRpc.performAction", {"id": w_id, "action": "close"})
    time.sleep(0.5)

def close_overlay():
    run_rpc("DesktopWindowRpc.dismissTransientSurface", {"lane": "interactive", "reason": "screenshot-automation"})
    time.sleep(0.3)

def open_overlay(overlay_type):
    print(f"  ✨ Opening overlay: {overlay_type}...")
    component = {"notifications": "calendar"}.get(overlay_type, overlay_type)
    run_rpc("DesktopWindowRpc.openTransientSurface", {
        "component": component, "lane": "interactive",
        "source": {"coordinateSpace": "screen"}, "anchor": {"x": 0, "y": 0, "width": 0, "height": 0},
        "placement": "center", "behavior": {"keyboard": "exclusive"}, "props": {}
    })
    time.sleep(0.8)

def capture_screenshot(subfolder, filename):
    target_dir = os.path.join(HOST_DOCS_ASSETS, subfolder)
    os.makedirs(target_dir, exist_ok=True)
    target_file = os.path.join(target_dir, filename)

    grim_cmd = "su - appmage -c 'XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-1 grim /tmp/capture_temp.png'"
    run_guest_cmd(grim_cmd)

    qga_read = ["python3", "scripts/qga-client.py", "read", "/tmp/capture_temp.png"]
    env = os.environ.copy()
    env["QGA_SOCKET_PATH"] = SOCKET_PATH
    with open(target_file, "wb") as f:
        res = subprocess.run(qga_read, stdout=f, env=env)

    if os.path.exists(target_file) and os.path.getsize(target_file) > 0:
        size_mb = os.path.getsize(target_file) / (1024 * 1024)
        print(f"  📸 Saved {filename} to {subfolder}/ ({size_mb:.2f} MB)")
        return True
    else:
        print(f"  ❌ Failed to save screenshot {filename}")
        return False

def main():
    print("==========================================================================")
    print("🎭 AppMageOS Context Menu Capture Pipeline")
    print("==========================================================================")

    # Context Menu Capture
    print("\n📋 Capturing Context Menu State...")
    close_all_windows()
    run_rpc("DesktopWindowRpc.openTransientSurface", {
        "component": "context_menu", "lane": "interactive", "source": {"coordinateSpace": "screen"},
        "anchor": {"x": 350, "y": 250, "width": 0, "height": 0}, "placement": "bottom-start",
        "behavior": {"keyboard": "exclusive"}, "props": {"type": "desktop", "items": [
            {"id": "new-folder", "label": "New Folder"},
            {"id": "new-file", "label": "New Text Document"},
            {"id": "change-wallpaper", "label": "Change Wallpaper"},
            {"id": "open-terminal", "label": "Open Terminal Here"},
            {"id": "desktop-settings", "label": "Desktop Settings"}
        ]}
    })
    time.sleep(0.8)
    capture_screenshot("desktop", "context-menu-main.png")
    close_overlay()

if __name__ == "__main__":
    main()
