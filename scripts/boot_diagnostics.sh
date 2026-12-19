#!/usr/bin/env bash
# Start QEMU and redirect serial to a file
IMAGE=$(ls -t dist/dev/appmageos-dev_*.raw 2>/dev/null | head -n 1)
rm -f /tmp/qemu-monitor.sock qemu_boot_log.txt

qemu-system-x86_64 -m 2G -smp 2 -machine q35 -bios /usr/share/ovmf/OVMF.fd \
    -netdev user,id=net0 -device virtio-net-pci,netdev=net0,romfile= \
    -drive file="$IMAGE",format=raw,if=virtio \
    -vga virtio -display none \
    -monitor unix:/tmp/qemu-monitor.sock,server,nowait \
    -serial file:qemu_boot_log.txt &
PID=$!

echo "Waiting 30 seconds for boot..."
sleep 30

echo "Logging in as root..."
# Send 'root' username
python3 -c "
import socket, time
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect('/tmp/qemu-monitor.sock')
s.recv(1024)
# Send 'root' username key by key
for char in 'root\n':
    s.sendall(f'sendkey {char if char != \"\n\" else \"ret\"}\n'.encode())
    time.sleep(0.1)
time.sleep(2)
# Send 'root' password key by key
for char in 'root\n':
    s.sendall(f'sendkey {char if char != \"\n\" else \"ret\"}\n'.encode())
    time.sleep(0.1)
time.sleep(2)
# Run diagnostic commands and redirect to ttyS0
for cmd in 'systemd-analyze blame > /dev/ttyS0\n':
    s.sendall(f'sendkey {cmd if cmd != \"\n\" else \"ret\"}\n'.encode())
    time.sleep(0.05)
time.sleep(3)
for cmd in 'journalctl -b -p 3 > /dev/ttyS0\n':
    s.sendall(f'sendkey {cmd if cmd != \"\n\" else \"ret\"}\n'.encode())
    time.sleep(0.05)
time.sleep(3)
for cmd in 'systemctl --failed > /dev/ttyS0\n':
    s.sendall(f'sendkey {cmd if cmd != \"\n\" else \"ret\"}\n'.encode())
    time.sleep(0.05)
time.sleep(2)
s.close()
" || true

echo "Diagnostics run. Killing QEMU..."
kill -15 $PID
sleep 2
kill -9 $PID 2>/dev/null || true
echo "Done. Log saved to qemu_boot_log.txt"
