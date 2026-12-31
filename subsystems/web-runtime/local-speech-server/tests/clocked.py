"""Exercise the real UDS WebSocket using caller-provided, non-private 16 kHz fixtures."""
import array
import base64
import json
import os
from pathlib import Path
import socket
import struct
import sys
import threading
from time import monotonic, sleep
import wave


def send(sock, opcode, data):
    mask = os.urandom(4)
    n = len(data)
    length = bytes([128 + n]) if n < 126 else struct.pack("!BH", 254, n)
    sock.sendall(bytes([128 + opcode]) + length + mask +
                 bytes(v ^ mask[i % 4] for i, v in enumerate(data)))


def receive(reader, events):
    while True:
        flags, n = reader.read(2)
        if flags == 136:
            return
        assert flags == 129 and n < 127
        if n == 126:
            n, = struct.unpack("!H", reader.read(2))
        value = json.loads(reader.read(n))
        events.append((monotonic(), value))


def measure(address, clip):
    with wave.open(str(clip), "rb") as wav:
        assert (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) == (16000, 2, 1)
        pcm = wav.readframes(wav.getnframes())
    return measure_pcm(address, pcm)


def measure_pcm(address, pcm, *, repeat_after_finalize=False):
    samples = array.array("h", pcm)
    end = max(((i+160)/16000 for i in range(0, len(samples)-159, 160)
               if sum(x*x for x in samples[i:i+160]) > 160*(.01*32768)**2),
              default=len(samples)/16000)
    audio = bytes(9600) + pcm + bytes(9600)
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(30)
        sock.connect(str(address))
        key = base64.b64encode(os.urandom(16))
        sock.sendall(b"GET /v1/stt HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n"
                     b"Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: "
                     + key + b"\r\n\r\n")
        reader = sock.makefile("rb")
        response = reader.readline()
        assert b"101 " in response, response
        while reader.readline() not in (b"", b"\r\n"):
            pass
        send(sock, 1, json.dumps({"keyterms": ["AppMage", "AppMage Link", "Projects",
                                              "App Center", "Firefox"]}).encode())
        events = []
        receiver = threading.Thread(target=receive, args=(reader, events))
        receiver.start()
        start = monotonic()
        late = 0
        for i in range(0, len(audio), 800):
            block = audio[i:i+800]
            deadline = start + (i + len(block))/32000
            sleep(max(0, deadline - monotonic()))
            send(sock, 2, block)
            late = max(late, monotonic()-deadline)
        if repeat_after_finalize:
            send(sock, 1, b"finalize")
            limit = monotonic() + 15
            while not any(e["event"] == "vad_stop" for _, e in events):
                assert monotonic() < limit, "finalize timed out"
                sleep(.01)
            assert sum(e.get("isFinal") is True for _, e in events) == 1
            for i in range(0, len(audio), 800):
                send(sock, 2, audio[i:i+800])
        send(sock, 1, b"close")
        receiver.join(timeout=30)
        assert not receiver.is_alive()
        assert not any(e["event"] == "error" for _, e in events)
        finals = [(t, e["text"]) for t, e in events if e.get("isFinal")]
        if repeat_after_finalize:
            assert len(finals) == 2
            assert sum(e["event"] == "vad_stop" for _, e in events) == 2
        return dict(finals=len(finals), hyp=" ".join(text for _, text in finals), late=late,
                    partials=sum(e.get("isFinal") is False for _, e in events),
                    final=(finals[-1][0] if finals else monotonic()) - start - .3 - end)


def conversation(binary, folder, threads, manifest, runtime):
    """Replay an id -> [WAV path, reference] manifest without writing audio."""
    import subprocess
    from contextlib import ExitStack
    from bench import Local, memory
    env = dict(os.environ, XDG_RUNTIME_DIR=str(runtime))
    processes = []
    peak = [0, 0, 0]
    done = threading.Event()

    def sample():
        while not done.wait(.08):
            values = [memory(proc.pid)["Pss_Anon"] for proc in processes]
            for i, value in enumerate([*values, sum(values)]):
                peak[i] = max(peak[i], value)

    with ExitStack() as stack:
        for mode, flag, model in [("stt", "--moonshine-dir", "moonshine-streaming-small"),
                                  ("tts", "--phonon-dir", "phonon-31m-en")]:
            proc = stack.enter_context(subprocess.Popen(
                [binary, "--mode", mode, flag, str(folder/model), "--threads", str(threads)],
                env=env))
            stack.callback(proc.terminate)
            processes.append(proc)
            address = runtime / f"appmage-speech-{mode}.sock"
            start = monotonic()
            while not address.exists():
                if proc.poll() is not None or monotonic()-start > 15:
                    raise RuntimeError("no socket")
                sleep(.01)
            result = Local(address).call("/health")
            assert result.status == 200 and result.read() == b"ok"
            sys.stdout.write(json.dumps({"mode": mode, "loadMs": round((monotonic()-start)*1000),
                                         "memory": memory(proc.pid)})+"\n")
        monitor = threading.Thread(target=sample)
        monitor.start()
        stack.callback(monitor.join)
        stack.callback(done.set)
        for i, (key, (path, ref)) in enumerate(manifest.items()):
            result = measure(runtime/"appmage-speech-stt.sock", path)
            if i < 10:
                body = {"text": "I can open the calendar for you.", "stream": True,
                        "voice": "easton" if i % 2 else "zoey"}
                start = monotonic()
                reply = Local(runtime/"appmage-speech-tts.sock").call("/v1/audio/speech", body)
                assert reply.status == 200 and reply.chunked
                first = reply.read(2)
                result["firstMs"] = round(1000*(monotonic()-start))
                audio = first + reply.read()
                result["audioMs"] = len(audio)/48
                result["ttsMs"] = round(1000*(monotonic()-start))
            result.update(id=key, ref=ref, peakKiB=peak, memory=[memory(p.pid) for p in processes])
            sys.stdout.write(json.dumps(result)+"\n")
            sys.stdout.flush()
            # The speaker idles out after two minutes with no more responses.
            # Stop sampling it after the ten-turn memory test.
            if i == 9:
                done.set()
                monitor.join()
                tts = processes.pop()
                tts.terminate()
                tts.wait(timeout=5)


if __name__ == "__main__":
    import argparse
    import tempfile
    parser = argparse.ArgumentParser()
    parser.add_argument("folder", type=Path)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--threads", type=int, choices=(1, 2), default=1)
    parser.add_argument("--binary", default="target/release/appmage-local-speech-server")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        conversation(args.binary, args.folder, args.threads,
                     json.loads(args.manifest.read_text()), Path(tmp))
