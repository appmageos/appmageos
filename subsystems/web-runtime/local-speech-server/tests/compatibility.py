"""Offline integration checks for staged legacy fixtures and cancellation."""
import http.client
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from bench import Local
from clocked import measure, measure_pcm


def check(mode, flags, exercise):
    with tempfile.TemporaryDirectory() as runtime:
        address = Path(runtime) / f"appmage-speech-{mode}.sock"
        env = dict(os.environ, XDG_RUNTIME_DIR=runtime)
        with subprocess.Popen(["target/release/appmage-local-speech-server",
                               "--mode", mode, *flags], env=env) as proc:
            try:
                deadline = time.monotonic() + 15
                while not address.exists():
                    if proc.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError("runner unavailable")
                    time.sleep(.02)
                exercise(address)
            finally:
                proc.terminate()
                proc.wait(timeout=5)


def wav(address):
    reply = Local(address).call("/v1/audio/speech", {"text": "Open settings."})
    data = reply.read()
    assert reply.status == 200 and data.startswith(b"RIFF") and len(data) > 44
    assert int.from_bytes(data[40:44], "little") == len(data) - 44


def interrupt(address):
    path = "/v1/audio/speech"
    bad = Local(address).call(path, {"text": "Hello", "voice": "../unknown"})
    assert bad.status == 400
    first = Local(address).call(path, {"text": "A longer sentence. " * 12,
                                       "stream": True, "busy": True})
    assert first.getheader("X-Start-Buffer-Ms") == "450"
    assert len(first.read(2)) == 2
    wav(address)
    try:
        first.read()
    except http.client.IncompleteRead:
        return
    raise AssertionError("old stream had a successful terminating chunk")


if __name__ == "__main__":
    def unavailable(address):
        assert Local(address).call("/health").status == 503

    check("tts", ["--phonon-dir", "/missing"], unavailable)
    check("tts", ["--phonon-dir", sys.argv[1]], interrupt)
    def thinking_pause(address):
        # Keep both utterances on one WebSocket with no client close between.
        # The native model may produce two final *lines* for one request.
        sample = Path("src/check.pcm").read_bytes()
        repeated = measure_pcm(address, sample, repeat_after_finalize=True)
        assert repeated["hyp"].lower().count("meeting") == 2
        result = measure_pcm(address, sample + bytes(25600) + sample)
        assert result["finals"] >= 1 and result["partials"] >= 1
        assert result["hyp"].lower().count("meeting") >= 2, "speech after the pause was lost"

    check("stt", ["--moonshine-dir", Path(sys.argv[1]).parent/"moonshine-streaming-small"],
          thinking_pause)
    if len(sys.argv) > 2:
        base, vad, piper, clip = map(Path, sys.argv[2:])
        check("tts", ["--vits-model", piper/"en_US-ljspeech-medium.onnx",
                      "--vits-tokens", piper/"tokens.txt",
                      "--vits-data-dir", piper/"espeak-ng-data"], wav)

        def recognize(address):
            result = measure(address, clip)
            assert result["hyp"] and not result["partials"]

        check("stt", ["--encoder", base/"encode.int8.onnx",
                      "--preprocessor", base/"preprocess.onnx",
                      "--cached-decoder", base/"cached_decode.int8.onnx",
                      "--uncached-decoder", base/"uncached_decode.int8.onnx",
                      "--tokens", base/"tokens.txt", "--vad-model", vad], recognize)
