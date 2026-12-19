#!/usr/bin/env bash
IMAGE=$(ls -t dist/dev/appmageos-dev_*.raw 2>/dev/null | head -n 1)
qemu-system-x86_64 -m 2G -smp 2 -machine q35 -bios /usr/share/ovmf/OVMF.fd -netdev user,id=net0 -device virtio-net-pci,netdev=net0,romfile= -drive file="$IMAGE",format=raw,if=virtio -nographic -serial file:qemu_boot.log &
PID=$!
sleep 45
kill -15 $PID
sleep 5
kill -9 $PID 2>/dev/null || true
