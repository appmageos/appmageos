#!/usr/bin/env bash
# scripts/cleanup-office-legacy.sh
# Cleans up the previous ONLYOFFICE/CryptPad integration files from host and guest VM.

set -e

echo "=== Cleaning up legacy ONLYOFFICE/CryptPad files on host ==="

# 1. Delete legacy office folder from subsystems/web-runtime
if [ -d "subsystems/web-runtime/office" ]; then
    echo "Deleting subsystems/web-runtime/office/..."
    rm -rf subsystems/web-runtime/office
fi

# 2. Delete legacy bin runners
for app in writer calc impress; do
    bin="mkosi.extra/usr/bin/appmage-$app"
    if [ -f "$bin" ]; then
        echo "Deleting $bin..."
        rm -f "$bin"
    fi
done

# 3. Delete legacy desktop entries
for app in Writer Calc Impress; do
    desktop="mkosi.extra/usr/share/applications/org.appmage.$app.desktop"
    if [ -f "$desktop" ]; then
        echo "Deleting $desktop..."
        rm -f "$desktop"
    fi
done

# 4. Delete legacy application icons
for app in writer calc impress; do
    icon="mkosi.extra/usr/share/icons/hicolor/scalable/apps/appmage-$app.svg"
    if [ -f "$icon" ]; then
        echo "Deleting $icon..."
        rm -f "$icon"
    fi
done

# 5. Delete legacy JS app components and layouts
for component in OsWriterApp.js OsCalcApp.js OsImpressApp.js; do
    file="subsystems/web-runtime/apps/system-ui-server/src/client/components/$component"
    if [ -f "$file" ]; then
        echo "Deleting $file..."
        rm -f "$file"
    fi
done

for layout in writer-layout.js calc-layout.js impress-layout.js; do
    file="subsystems/web-runtime/apps/system-ui-server/src/client/$layout"
    if [ -f "$file" ]; then
        echo "Deleting $file..."
        rm -f "$file"
    fi
done

echo "=== Cleaning up legacy files in guest VM (if running) ==="
if pgrep -f qemu-system-x86_64 >/dev/null; then
    echo "QEMU is running. Removing files from guest..."
    
    # Run guest commands to delete files
    python3 scripts/qga-client.py run "rm -rf /usr/share/webnative-os/office" || true
    
    for app in writer calc impress; do
        python3 scripts/qga-client.py run "rm -f /usr/bin/appmage-$app" || true
        python3 scripts/qga-client.py run "rm -f /usr/share/icons/hicolor/scalable/apps/appmage-$app.svg" || true
    done
    
    for app in Writer Calc Impress; do
        python3 scripts/qga-client.py run "rm -f /usr/share/applications/org.appmage.$app.desktop" || true
    done
    
    echo "Guest cleanup complete."
else
    echo "QEMU is not running. Guest VM cleanup skipped."
fi

echo "=== Cleanup complete ==="
