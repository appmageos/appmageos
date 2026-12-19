#!/bin/bash
IMAGE=$(ls -t dist/dev/appmageos-dev_*.raw 2>/dev/null | head -n 1)
echo "Testing $IMAGE..."
qemu-system-x86_64 -m 2G -smp 2 -machine q35 -bios /usr/share/ovmf/OVMF.fd -drive file="$IMAGE",format=raw,if=virtio -vga virtio -display none -serial file:/tmp/boot.log &
PID=$!
sleep 25
kill -15 $PID
sleep 5
kill -9 $PID 2>/dev/null || true
