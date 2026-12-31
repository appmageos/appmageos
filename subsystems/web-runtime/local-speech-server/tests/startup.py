"""Measure startup in a disposable benchmark tree without dropping host caches."""
import ctypes
import json
import mmap
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from bench import Local

libc = ctypes.CDLL(None, use_errno=True)
libc.mincore.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p)


def prepare(folder, cold):
    resident = pages = 0
    for path in folder.iterdir():
        with path.open("rb") as file:
            if cold:
                os.posix_fadvise(file.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
            else:
                while file.read(1024 * 1024):
                    pass
            with mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_COPY) as mapping:
                count = (len(mapping) + mmap.PAGESIZE - 1) // mmap.PAGESIZE
                vec = (ctypes.c_ubyte * count)()
                addr = ctypes.addressof(ctypes.c_char.from_buffer(mapping))
                if libc.mincore(addr, len(mapping), vec):
                    raise OSError(ctypes.get_errno(), "mincore")
                resident += sum(v & 1 for v in vec)
                pages += count
    return resident / pages


def startup(mode, folder, flag, cold):
    with tempfile.TemporaryDirectory() as runtime:
        address = Path(runtime) / f"appmage-speech-{mode}.sock"
        env = dict(os.environ, XDG_RUNTIME_DIR=runtime)
        ratio = prepare(folder, cold)
        start = time.monotonic()
        with subprocess.Popen(["target/release/appmage-local-speech-server",
                               "--mode", mode, flag, folder], env=env) as proc:
            try:
                while not address.exists():
                    if proc.poll() is not None or time.monotonic() - start > 20:
                        raise RuntimeError("runner unavailable")
                    time.sleep(.002)
                reply = Local(address).call("/health")
                assert reply.status == 200 and reply.read() == b"ok"
                return {"mode": mode, "requestedCold": cold, "resident": ratio,
                        "readyMs": round((time.monotonic()-start)*1000)}
            finally:
                proc.terminate()
                proc.wait(timeout=5)


if __name__ == "__main__":
    root = Path(sys.argv[1])
    for mode, name, flag in [("stt", "moonshine-streaming-small", "--moonshine-dir"),
                             ("tts", "phonon-31m-en", "--phonon-dir")]:
        for _ in range(3):
            for cold in [True, False]:
                sys.stdout.write(json.dumps(startup(mode, root/name, flag, cold))+"\n")
