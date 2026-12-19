"""Compile the WebKit receive callback with a deterministic mixed socket set."""
from pathlib import Path
import subprocess
import sys
import tempfile

source = (Path(sys.argv[1]) / "Source/WebKit/NetworkProcess/webrtc/rice/RiceBackend.cpp").read_text()
start = source.index("bool isClosed = false;", source.index("auto source = recvSourceNew()")) if "bool isClosed = false;" in source else source.index("RiceIoRecv recv;")
end = source.index("}), recvData,", start)
block = source[start:end]
# Substitute only the IPC data forwarding block. Keep close, cleanup and
# the callback's actual GLib continue/remove decision.
data = block.index("case RICE_IO_RECV_DATA:")
closed = block.index("case RICE_IO_RECV_CLOSED:")
block = block[:data] + "case RICE_IO_RECV_DATA: ++frames; break;\n" + block[closed:]
fixture = r"""
#include <array>
#include <cassert>
#include <cstdint>
#include <cstddef>
constexpr bool G_SOURCE_REMOVE=false, G_SOURCE_CONTINUE=true;
enum Tag { RICE_IO_RECV_WOULD_BLOCK, RICE_IO_RECV_CLOSED, RICE_IO_RECV_DATA };
enum Transport { RICE_TRANSPORT_TYPE_TCP, RICE_TRANSPORT_TYPE_UDP };
struct RiceIoRecv { Tag tag; struct { Transport transport; int from, to; } closed; };
struct Sockets { Sockets* get() { return this; } } sockets;
int releases, clears, frames, tcp;
Tag nextTag;
void rice_sockets_recv(Sockets*, uint8_t*, size_t, RiceIoRecv* recv) {
    *recv = {nextTag,{RICE_TRANSPORT_TYPE_TCP,10,20}};
}
int* rice_sockets_remove_tcp(Sockets*, int local, int remote) {
    assert(local == 20 && remote == 10);
    return releases ? nullptr : &tcp;
}
void rice_tcp_socket_unref(int* p) { assert(p == &tcp); ++releases; }
void rice_recv_clear(RiceIoRecv* recv) { ++clears; *recv = {}; }
bool receive() { CALLBACK_BODY }
int main() {
    nextTag=RICE_IO_RECV_CLOSED;
    if(!receive() || !receive()) return 1;
    assert(releases == 1 && clears == 2);
    nextTag=RICE_IO_RECV_DATA;
    assert(receive() && frames == 1 && clears == 3);
    nextTag=RICE_IO_RECV_WOULD_BLOCK;
    assert(receive() && clears == 4);
}
"""
with tempfile.TemporaryDirectory() as directory:
    exe = Path(directory) / "receive"
    subprocess.run(["c++", "-std=c++20", "-x", "c++", "-", "-o", exe],
                   input=fixture.replace("CALLBACK_BODY", block), text=True, check=True)
    if subprocess.run([exe]).returncode:
        raise SystemExit("TCP EOF stopped the shared receive source or violated socket ownership")
