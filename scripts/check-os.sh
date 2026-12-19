#!/usr/bin/env bash
set -e

echo "=== AppMageOS Host Compatibility Check ==="

# 1. Kernel Check
KERNEL_VERSION=$(uname -r)
echo "[*] Kernel Version: $KERNEL_VERSION"

# 2. Wayland Check
if [ "$XDG_SESSION_TYPE" == "wayland" ]; then
    echo "[✓] Running on Wayland."
else
    echo "[!] Not running on Wayland (Current: $XDG_SESSION_TYPE). Some tests may require a Wayland session."
fi

# 3. Systemd Check
if command -v systemctl &> /dev/null; then
    SYSTEMD_STATE=$(systemctl is-system-running || true)
    echo "[*] Systemd State: $SYSTEMD_STATE"
else
    echo "[X] systemd not found! AppMageOS tooling heavily relies on systemd."
fi

# 4. CPU Virtualization Check (For VMs/WinPodX)
if grep -q -E 'vmx|svm' /proc/cpuinfo; then
    echo "[✓] CPU Virtualization extensions enabled (KVM support available)."
else
    echo "[!] CPU Virtualization not detected. Dev VMs and WinPodX will fall back to slow emulation."
fi

echo "=========================================="
