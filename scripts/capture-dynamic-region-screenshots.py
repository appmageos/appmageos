#!/usr/bin/env python3
import json
import subprocess
import time
import os
import sys
import socket

def get_active_socket():
    if os.environ.get('QGA_SOCKET_PATH') and os.path.exists(os.environ['QGA_SOCKET_PATH']):
        return os.environ['QGA_SOCKET_PATH']
    sockets = [os.path.join('/tmp', s) for s in os.listdir('/tmp') if s.startswith('qemu-ga') and s.endswith('.sock')]
    sockets.sort(key=lambda s: os.path.getmtime(s), reverse=True)
    if sockets:
        return sockets[0]
    return '/tmp/qemu-ga.sock'

SOCKET_PATH = get_active_socket()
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

def park_mouse_cursor():
    """Moves hardware QEMU mouse pointer to bottom right corner off components."""
    try:
        mon_socket = "/tmp/qemu-monitor.sock"
        if os.path.exists(mon_socket):
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.connect(mon_socket)
            s.recv(1024)
            # Move cursor 1000px down and right to park at bottom right (x=1500, y=900)
            s.sendall(b"mouse_move 1000 1000\n")
            time.sleep(0.1)
            s.close()
    except Exception:
        pass

def close_all_windows():
    print("  🧹 Closing open windows & overlays...")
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

def open_overlay(component):
    run_rpc("DesktopWindowRpc.openTransientSurface", {
        "component": component, "lane": "interactive", "source": {"coordinateSpace": "screen"},
        "anchor": {"x": 0, "y": 0, "width": 0, "height": 0}, "placement": "center",
        "behavior": {"keyboard": "exclusive"}, "props": {}
    })

def capture_verified_crop(subfolder, filename, crop_geom):
    target_dir = os.path.join(HOST_DOCS_ASSETS, subfolder)
    os.makedirs(target_dir, exist_ok=True)
    target_file = os.path.join(target_dir, filename)

    park_mouse_cursor()
    print(f"  📸 Capturing '{crop_geom}' -> {subfolder}/{filename}...")
    grim_cmd = f"su - appmage -c 'XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-1 grim -g \"{crop_geom}\" /tmp/capture_temp.png'"
    run_guest_cmd(grim_cmd)

    qga_read = ["python3", "scripts/qga-client.py", "read", "/tmp/capture_temp.png"]
    env = os.environ.copy()
    env["QGA_SOCKET_PATH"] = SOCKET_PATH
    with open(target_file, "wb") as f:
        subprocess.run(qga_read, stdout=f, env=env)

    if os.path.exists(target_file) and os.path.getsize(target_file) > 0:
        size_kb = os.path.getsize(target_file) / 1024
        print(f"  ✅ Saved {filename} ({size_kb:.1f} KB)")
        return True
    else:
        print(f"  ❌ Failed to save screenshot {filename}")
        return False

def main():
    print("==========================================================================")
    print(f"✨ AppMageOS Verified Bounding Box Screenshot Pipeline (Socket: {SOCKET_PATH})")
    print("==========================================================================")

    # 1. Top Panel Bar
    print("\n📊 Capturing Top Panel Bar...")
    close_all_windows()
    capture_verified_crop("desktop", "panel-main.png", "0,0 1536x48")

    # 2. Dock Applet Bar
    print("\n⚓ Capturing Dock Applet Bar...")
    close_all_windows()
    capture_verified_crop("desktop", "dock-main.png", "550,0 440x48")

    # 3. Quick Settings Overlay
    print("\n⚡ Capturing Quick Settings Overlay...")
    close_all_windows()
    open_overlay("quick")
    time.sleep(0.8)
    capture_verified_crop("desktop", "quick-settings-main.png", "1150,50 375x380")
    close_overlay()

    # 4. Notification Center Overlay
    print("\n🔔 Capturing Notification Center Overlay...")
    close_all_windows()
    open_overlay("calendar")
    time.sleep(0.8)
    capture_verified_crop("desktop", "notifications-main.png", "835,50 690x590")
    close_overlay()

    # 5. Desktop Context Menu
    print("\n📋 Capturing Context Menu Component...")
    close_all_windows()
    run_rpc("DesktopWindowRpc.openTransientSurface", {
        "component": "context_menu", "lane": "interactive", "source": {"coordinateSpace": "screen"},
        "anchor": {"x": 350, "y": 200, "width": 0, "height": 0}, "placement": "bottom-start",
        "behavior": {"keyboard": "exclusive"}, "props": {"type": "desktop", "items": [
            {"id": "new-folder", "label": "New Folder"},
            {"id": "new-file", "label": "New Text Document"},
            {"id": "change-wallpaper", "label": "Change Wallpaper"},
            {"id": "open-terminal", "label": "Open Terminal Here"},
            {"id": "desktop-settings", "label": "Desktop Settings"}
        ]}
    })
    time.sleep(0.8)
    capture_verified_crop("desktop", "context-menu-main.png", "335,230 250x300")
    close_overlay()

    # 6. App Launcher Overlay
    print("\n🚀 Capturing App Launcher...")
    close_all_windows()
    open_overlay("launcher")
    time.sleep(1.2)
    # container-launcher: left:8px, top:4px (viewport offset from panel edge)
    # Panel is 48px tall, so grim y = 48+4 = 52. Width=540, Height=600.
    capture_verified_crop("desktop", "launcher-main.png", "8,52 540x600")
    close_overlay()
    time.sleep(0.4)

    # 7. Clock & Weather Widget
    print("\n🕒 Capturing Clock & Weather Widget...")
    close_all_windows()
    # Widget sits bottom-right of screen at approx x=1030,y=310 size ~430x220
    capture_verified_crop("desktop", "widget-clock-main.png", "1030,310 430x230")
    capture_verified_crop("desktop", "widgets-main.png", "1030,310 430x230")

    print("\n==========================================================================")
    print("🎉 Verified Bounding Box Screenshot Pipeline Completed Successfully!")
    print("==========================================================================")

if __name__ == "__main__":
    main()
