#!/usr/bin/env python3
"""Send stdin, line by line, to a QEMU HMP monitor unix socket (no socat needed).

Usage: printf 'sendkey a\nsendkey ret\n' | qemu-monitor-send.py <socket>
The text comes on stdin, never argv (it may carry a recovery key as keys).
Exits non-zero if the socket can't be reached. Output from the monitor is drained
and discarded, or printed with --echo (for commands whose reply matters, not keys).
"""
import socket
import sys
import time


def main():
    echo = "--echo" in sys.argv[1:]
    args = [a for a in sys.argv[1:] if a != "--echo"]
    if len(args) != 1:
        sys.exit("usage: qemu-monitor-send.py [--echo] <monitor-socket>")
    sys.argv = [sys.argv[0]] + args
    data = sys.stdin.buffer.read()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(5)
        sock.connect(sys.argv[1])
        for line in data.splitlines(keepends=True):
            sock.sendall(line)
            time.sleep(0.05)  # pace keys like a person; HMP handles one command at a time
        sock.settimeout(3 if echo else 0.5)
        try:
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                if echo:
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.flush()
        except (socket.timeout, OSError):
            pass


if __name__ == "__main__":
    main()
