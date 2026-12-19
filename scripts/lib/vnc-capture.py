"""Capture one frame from a local VNC server (QEMU -vnc, no password) as PNG on stdout.

Usage: vnc-capture.py <host> <port>
Used by `just instance remote-vm screendump`: QEMU's own screendump has no surface
once a guest's virtio-gpu (GL) takes the display, but its VNC server still shows it.
RFB 3.8, security "None", raw encoding, 32-bit true colour. Needs Pillow.
"""
import socket
import struct
import sys

from PIL import Image


def recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("VNC server closed the connection")
        buf += chunk
    return bytes(buf)


def main():
    if len(sys.argv) != 3:
        sys.exit("usage: vnc-capture.py <host> <port>")
    sock = socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=15)
    recv_exact(sock, 12)
    sock.sendall(b"RFB 003.008\n")
    count = recv_exact(sock, 1)[0]
    if count == 0:
        sys.exit("VNC refused: " + recv_exact(sock, struct.unpack(">I", recv_exact(sock, 4))[0]).decode(errors="replace"))
    if 1 not in recv_exact(sock, count):
        sys.exit("VNC server needs a password; this tool only does security type None")
    sock.sendall(b"\x01")
    if struct.unpack(">I", recv_exact(sock, 4))[0] != 0:
        sys.exit("VNC security handshake failed")
    sock.sendall(b"\x01")  # shared: don't disconnect other viewers
    width, height = struct.unpack(">HH", recv_exact(sock, 4))
    recv_exact(sock, 16)
    recv_exact(sock, struct.unpack(">I", recv_exact(sock, 4))[0])
    # SetPixelFormat: 32 bpp, depth 24, little endian, true colour, RGB at 16/8/0.
    sock.sendall(struct.pack(">B3xBBBBHHHBBB3x", 0, 32, 24, 0, 1, 255, 255, 255, 16, 8, 0))
    sock.sendall(struct.pack(">BxHi", 2, 1, 0))  # SetEncodings: raw only
    sock.sendall(struct.pack(">BBHHHH", 3, 0, 0, 0, width, height))
    img = Image.new("RGB", (width, height))
    while True:
        kind = recv_exact(sock, 1)[0]
        if kind == 0:
            break
        if kind == 2:  # bell
            continue
        if kind == 1:  # colour map entries
            _, count = struct.unpack(">xHH", recv_exact(sock, 5))
            recv_exact(sock, count * 6)
        elif kind == 3:  # server cut text
            recv_exact(sock, 3)
            recv_exact(sock, struct.unpack(">I", recv_exact(sock, 4))[0])
        else:
            sys.exit(f"unexpected VNC message {kind}")
    rects = struct.unpack(">xH", recv_exact(sock, 3))[0]
    for _ in range(rects):
        x, y, w, h, enc = struct.unpack(">HHHHi", recv_exact(sock, 12))
        if enc == -223:  # DesktopSize pseudo-rectangle
            width, height = w, h
            img = img.resize((w, h))
            continue
        if enc != 0:
            sys.exit(f"unexpected encoding {enc}")
        data = recv_exact(sock, w * h * 4)
        img.paste(Image.frombytes("RGB", (w, h), data, "raw", "BGRX"), (x, y))
    sock.close()
    img.save(sys.stdout.buffer, "PNG")


if __name__ == "__main__":
    main()
