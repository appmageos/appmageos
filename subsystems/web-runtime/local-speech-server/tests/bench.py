"""Run inside the pinned builder against staged checkpoints, with networking off."""
import argparse
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


class Local(http.client.HTTPConnection):
    def __init__(self, address):
        super().__init__("localhost", timeout=20)
        self.address = str(address)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.address)

    def call(self, path, body=None):
        self.request("GET" if body is None else "POST", path,
                     None if body is None else json.dumps(body))
        return self.getresponse()


def memory(pid):
    result = {}
    for line in Path(f"/proc/{pid}/smaps_rollup").read_text().splitlines():
        key, _, value = line.partition(":")
        if key in ("Pss", "Pss_Anon", "Pss_File", "AnonHugePages"):
            result[key] = int(value.split()[0])
    return result


def run(args, runtime):
    address = runtime / f"appmage-speech-{args.mode}.sock"
    opts = ["--phonon-dir", args.folder, "--threads", str(args.threads)] if args.mode == "tts" else [
        "--moonshine-dir", args.folder, "--moonshine-size", args.size, "--threads", str(args.threads)]
    start = time.monotonic()
    with subprocess.Popen([args.binary, "--mode", args.mode, *opts],
                          env=dict(os.environ, XDG_RUNTIME_DIR=str(runtime))) as proc:
        try:
            while not address.exists():
                if proc.poll() is not None or time.monotonic() - start > 20:
                    raise RuntimeError("server unavailable")
                time.sleep(.01)
            health = Local(address).call("/health")
            assert health.status == 200 and health.read() == b"ok", health.status
            result = {"startupMs": round(1000*(time.monotonic()-start)),
                      "loadedKiB": memory(proc.pid)}
            probe = Local(address).call("/v1/self-check", {})
            report = json.loads(probe.read())
            assert probe.status == 200 and report["audioMs"] > 0, report
            assert json.loads(Local(address).call("/v1/self-check", {}).read()) == report
            result.update(report)
            result["afterKiB"] = memory(proc.pid)
            if args.mode == "tts":
                for voice in args.voice:
                    params = {"voice": voice, "text": "Open the calendar.", "stream": True}
                    reply = Local(address).call("/v1/audio/speech", params)
                    assert reply.status == 200 and reply.chunked
                    assert reply.getheader("X-Start-Buffer-Ms") == "200"
                    audio = reply.read()
                    assert len(audio) > 4800 and len(audio) % 2 == 0 and any(audio)
            if args.idle:
                assert proc.wait(timeout=130) == 0 and not address.exists()
            sys.stdout.write(json.dumps(result)+"\n")
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("stt", "tts"))
    parser.add_argument("folder")
    parser.add_argument("--size", choices=("small", "medium"), default="small")
    parser.add_argument("--binary", default="target/release/appmage-local-speech-server")
    parser.add_argument("--voice", action="append", default=[])
    parser.add_argument("--threads", type=int, default=1)
    parser.add_argument("--idle", action="store_true")
    with tempfile.TemporaryDirectory() as tmp:
        run(parser.parse_args(), Path(tmp))
