#!/usr/bin/env bash
set -e

# AppMageOS Automated Screenshot Capture Tool
# Uses QEMU Guest Agent (QGA) or Wayland-native grim inside guest VM to capture and sync screenshots to docs assets.

SOCKET_PATH="${QGA_SOCKET_PATH:-/tmp/qemu-ga-installer-dev.sock}"
if [ ! -S "$SOCKET_PATH" ]; then
    SOCKET_PATH=$(ls /tmp/qemu-ga*.sock 2>/dev/null | head -n 1 || true)
fi

if [ -z "$SOCKET_PATH" ] || [ ! -S "$SOCKET_PATH" ]; then
    echo "Error: QEMU Guest Agent socket not found. Is the Dev VM running? (Run 'just instance create --name default --type vm --installer --headless && just instance start --name default')"
    exit 1
fi

export QGA_SOCKET_PATH="$SOCKET_PATH"
HOST_DOCS_ASSETS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/project/docs/assets/user-guide"

capture_target() {
    local name="$1"
    local dest_subfolder="$2"
    local filename="$3"

    echo "📸 Capturing: $name -> $dest_subfolder/$filename..."
    
    # Run grim in guest as appmage user
    python3 scripts/qga-client.py run "su - appmage -c 'XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=wayland-1 grim /tmp/capture_temp.png'" >/dev/null

    # Pull file back to host assets
    local target_dir="$HOST_DOCS_ASSETS/$dest_subfolder"
    mkdir -p "$target_dir"
    local target_file="$target_dir/$filename"

    python3 scripts/qga-client.py read /tmp/capture_temp.png > "$target_file"

    if [ -s "$target_file" ]; then
        echo "✅ Saved $name to $target_file ($(du -h "$target_file" | cut -f1))"
    else
        echo "❌ Failed to capture $name"
    fi
}

# If arguments provided: capture custom target
if [ -n "$1" ]; then
    subfolder="${2:-desktop}"
    filename="${3:-$1-main.png}"
    capture_target "$1" "$subfolder" "$filename"
    exit 0
fi

echo "========================================================"
echo "🚀 AppMageOS P0 Screenshot Capture Pipeline"
echo "========================================================"

capture_target "Desktop Default" "desktop" "desktop-default.png"
capture_target "Canvas Overview" "desktop" "canvas-overview-main.png"
capture_target "App Launcher" "desktop" "app-launcher-main.png"
capture_target "Settings Main" "settings" "settings-main.png"
capture_target "AppCenter Main" "app-center" "app-center-main.png"
capture_target "File Manager Main" "files-and-storage" "file-manager-main.png"
capture_target "Terminal Main" "apps" "terminal-main.png"

echo "========================================================"
echo "🎉 Screenshot capture pipeline complete!"
echo "========================================================"
