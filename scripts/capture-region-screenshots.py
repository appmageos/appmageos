#!/usr/bin/env python3
import json
import subprocess
import time
import os
import sys

# AppMageOS Region-Only Cropped Screenshot Pipeline
# Captures strictly cropped bounding box regions for Panel, Dock, Quick Settings, Notifications, and Context Menu.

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

def open_overlay(component):
    run_rpc("DesktopWindowRpc.openTransientSurface", {
        "component": component, "lane": "interactive", "source": {"coordinateSpace": "screen"},
        "anchor": {"x": 0, "y": 0, "width": 0, "height": 0}, "placement": "center",
        "behavior": {"keyboard": "exclusive"}, "props": {}
    })

def capture_cropped_region(subfolder, filename, crop_geom):
    """Captures strictly cropped region via grim -g geometry flag."""
    target_dir = os.path.join(HOST_DOCS_ASSETS, subfolder)
    os.makedirs(target_dir, exist_ok=True)
    target_file = os.path.join(target_dir, filename)

    print(f"  📸 Capturing cropped region '{crop_geom}' -> {filename}...")
    grim_cmd = f"su - appmage -c 'XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-1 grim -g \"{crop_geom}\" /tmp/capture_temp.png'"
    run_guest_cmd(grim_cmd)

    qga_read = ["python3", "scripts/qga-client.py", "read", "/tmp/capture_temp.png"]
    env = os.environ.copy()
    env["QGA_SOCKET_PATH"] = SOCKET_PATH
    with open(target_file, "wb") as f:
        subprocess.run(qga_read, stdout=f, env=env)

    if os.path.exists(target_file) and os.path.getsize(target_file) > 0:
        size_kb = os.path.getsize(target_file) / 1024
        print(f"  ✅ Saved cropped {filename} ({size_kb:.1f} KB)")
        return True
    else:
        print(f"  ❌ Failed to save cropped screenshot {filename}")
        return False

def main():
    print("==========================================================================")
    print("✂️ AppMageOS Region-Only Cropped Screenshot Pipeline")
    print("==========================================================================")

    # 1. Top Panel Only (0,0 1280x42)
    print("\n📊 Capturing Top Panel Only...")
    close_all_windows()
    capture_cropped_region("desktop", "panel-main.png", "0,0 1280x42")

    # 2. Bottom Dock Only (240,660 800x60)
    print("\n⚓ Capturing Bottom Dock Only...")
    close_all_windows()
    capture_cropped_region("desktop", "dock-main.png", "240,660 800x60")

    # 3. Quick Settings Box Only (880,42 380x520)
    print("\n⚡ Capturing Quick Settings Box Only...")
    close_all_windows()
    open_overlay("quick")
    time.sleep(0.8)
    capture_cropped_region("desktop", "quick-settings-main.png", "880,42 380x520")
    close_overlay()

    # 4. Notification Center Box Only (880,42 380x520)
    print("\n🔔 Capturing Notification Center Box Only...")
    close_all_windows()
    open_overlay("calendar")
    time.sleep(0.8)
    capture_cropped_region("desktop", "notifications-main.png", "880,42 380x520")
    close_overlay()

    # 5. Context Menu Box Only (340,240 260x280)
    print("\n📋 Capturing Context Menu Box Only...")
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
    capture_cropped_region("desktop", "context-menu-main.png", "340,240 260x280")
    close_overlay()

    print("\n==========================================================================")
    print("🎉 Region-Only Cropped Screenshot Pipeline Complete!")
    print("==========================================================================")

if __name__ == "__main__":
    main()
