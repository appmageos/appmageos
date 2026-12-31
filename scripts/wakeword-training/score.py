#!/usr/bin/env python3
"""Runs a microWakeWord model the way the daemon does (wakeword-server/src/mww.rs): 10 ms frontend
features, one invoke every `stride` frames, the mean of the last 5 probabilities against the cutoff.

usage: score.py clips <model.tflite> <eval_dir>... --out scores.json   (max smoothed probability per clip)
       score.py long <model.tflite> <audio.wav>... --out fa.json       (detections per cutoff)
       score.py reference <model.tflite> <mww_reference_outputs.json> <fixtures_dir>
"""
import argparse
import json
import sys
import wave
from collections import deque
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from ai_edge_litert.interpreter import Interpreter, OpResolverType
from pymicro_features import MicroFrontend

WINDOW, REFRACTORY = 5, 50
CUTOFFS = [round(0.5 + 0.01 * i, 2) for i in range(50)]  # 0.50 to 0.99


class Model:
    def __init__(self, path):
        # Reference kernels: the same outputs, bit for bit, as the library the image ships.
        self.it = Interpreter(model_path=str(path), num_threads=1,
                              experimental_op_resolver_type=OpResolverType.BUILTIN_REF)
        self.it.allocate_tensors()
        self.inp, self.out = self.it.get_input_details()[0], self.it.get_output_details()[0]
        self.stride = self.inp["shape"][1]

    def outputs(self, pcm):
        """Raw uint8 output of every invoke over int16 samples, from a fresh model state."""
        self.it.reset_all_variables()
        frontend = MicroFrontend()
        scale, zero = self.inp["quantization"]
        raw, i, frames = pcm.astype("<i2").tobytes(), 0, []
        while i + 320 <= len(raw):
            r = frontend.process_samples(raw[i:i + 320])
            i += r.samples_read * 2
            if not r.features:
                continue
            f = np.asarray(r.features, dtype=np.float32)
            frames.append(np.clip(np.floor(f / np.float32(scale) + zero + 0.5), -128, 127).astype(np.int8))
            if len(frames) == self.stride:
                self.it.set_tensor(self.inp["index"], np.stack(frames)[None])
                self.it.invoke()
                yield int(self.it.get_tensor(self.out["index"])[0][0])
                frames = []

    def probabilities(self, pcm):
        scale, zero = self.out["quantization"]
        for o in self.outputs(pcm):
            yield (o - zero) * scale


def read(path):
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2, path
        return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")


def peak(model, pcm):
    window, best = deque(maxlen=WINDOW), 0.0
    for p in model.probabilities(pcm):
        window.append(p)
        if len(window) == WINDOW:
            best = max(best, sum(window) / WINDOW)
    return best


def detections(model, pcm):
    state = {c: [deque(maxlen=WINDOW), 0, 0] for c in CUTOFFS}
    for p in model.probabilities(pcm):
        for c, s in state.items():
            s[0].append(p)
            if s[1]:
                s[1] -= 1
            elif len(s[0]) == WINDOW and sum(s[0]) / WINDOW > c:
                s[1], s[2] = REFRACTORY, s[2] + 1
                s[0].clear()
    return {str(c): s[2] for c, s in state.items()}


WORKER = None


def init(path):
    global WORKER
    WORKER = Model(path)


def clip(job):
    name, sample, path = job
    return {"set": name, "file": str(path), "expect": sample.get("expect"), "text": sample.get("text"),
            "voice": sample.get("voice"), "p": peak(WORKER, read(path))}


def long(path):
    pcm = read(path)
    return {"file": str(path), "hours": len(pcm) / 16000 / 3600, "detections": detections(WORKER, pcm)}


def reference(model_path, ref, fixtures):
    """Proves this scorer computes what the daemon's library does: the recorded outputs of the
    shipped model over the unit test's stress audio."""
    wake, miss = read(Path(fixtures) / "hey_appmage.wav"), read(Path(fixtures) / "not_wake.wav")
    parts = [wake, miss]
    for gain in (0.25, 0.5, 2.0, 4.0):
        parts += [np.clip(wake.astype(np.float32) * np.float32(gain), -32768, 32767).astype(np.int16), np.zeros(8000, np.int16)]
    seed, tail = 0x12345678, np.zeros(32000, np.int16)
    for i in range(32000):
        t = np.float32(i) / np.float32(16000)
        chirp = np.sin(np.float32(2 * np.pi) * (np.float32(200) + np.float32(1500) * t) * t) * np.float32(6000)
        seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
        noise = np.float32(np.int16(np.uint16(seed >> 16).astype(np.int16))) * np.float32(0.05)
        tail[i] = np.int16(chirp + noise)
    pcm = np.concatenate(parts + [tail, wake, np.zeros(34 * 480, np.int16)])
    got = list(Model(model_path).outputs(pcm))
    want = json.load(open(ref))["outputs"]
    where = [i for i, (a, b) in enumerate(zip(got, want)) if a != b]
    print(f"invokes {len(got)} vs {len(want)}, {len(where)} outputs differ (first at {where[:6]}), largest "
          f"{max(abs(a - b) for a, b in zip(got, want))}")


def main():
    if sys.argv[1] == "reference":
        return reference(*sys.argv[2:5])
    ap = argparse.ArgumentParser()
    ap.add_argument("kind", choices=["clips", "long"])
    ap.add_argument("model")
    ap.add_argument("inputs", nargs="+")
    ap.add_argument("--out", required=True)
    ap.add_argument("--workers", type=int, default=3)
    a = ap.parse_args()
    if a.kind == "clips":
        jobs = [(Path(d).name, s, Path(d) / s["file"]) for d in a.inputs
                for s in json.load(open(Path(d) / "manifest.json"))["samples"]]
        with Pool(a.workers, initializer=init, initargs=(a.model,)) as pool:
            rows = pool.map(clip, jobs, chunksize=8)
    else:
        with Pool(a.workers, initializer=init, initargs=(a.model,)) as pool:
            rows = pool.map(long, a.inputs, chunksize=1)
    json.dump(rows, open(a.out, "w"))


if __name__ == "__main__":
    main()
