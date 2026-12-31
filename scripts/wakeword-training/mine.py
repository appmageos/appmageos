#!/usr/bin/env python3
"""Finds what wakes a trained model in speech that is NOT the wake word and never part of the
evaluation, and writes each such moment (2 s ending at the trigger) as a hard negative clip.
usage: mine.py <model.tflite> <out_dir> <parquet or wav>... [--cutoff 0.4] [--workers 3]"""
import argparse
import io
import wave
from collections import deque
from multiprocessing import Pool
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import soundfile as sf

from score import WINDOW, Model

STATE = {}


def init(model, out, cutoff):
    STATE.update(model=Model(model), out=Path(out), cutoff=cutoff)


def pieces(path):
    """Audio in stretches of about a minute: (name, int16 samples)."""
    if path.endswith(".parquet"):
        buffer, size, n = [], 0, 0
        pf = pq.ParquetFile(path)
        for group in range(pf.num_row_groups):
            for row in pf.read_row_group(group, columns=["audio"]).column("audio").to_pylist():
                x = sf.read(io.BytesIO(row["bytes"]), dtype="int16")[0]
                buffer.append(x)
                size += len(x)
                if size >= 60 * 16000:
                    yield f"{Path(path).stem}_{n}", np.concatenate(buffer)
                    buffer, size, n = [], 0, n + 1
    else:
        yield Path(path).stem, sf.read(path, dtype="int16")[0]


def scan(path):
    model, seconds, found = STATE["model"], 0.0, 0
    for name, pcm in pieces(path):
        seconds += len(pcm) / 16000
        window, quiet = deque(maxlen=WINDOW), 0
        for i, p in enumerate(model.probabilities(pcm)):
            window.append(p)
            if quiet:
                quiet -= 1
            elif len(window) == WINDOW and sum(window) / WINDOW > STATE["cutoff"]:
                end = (i + 1) * model.stride * 160 + 480
                clip = pcm[max(0, end - 32000):end]
                with wave.open(str(STATE["out"] / f"{name}_{i}.wav"), "wb") as w:
                    w.setframerate(16000)
                    w.setsampwidth(2)
                    w.setnchannels(1)
                    w.writeframes(clip.tobytes())
                found, quiet = found + 1, 50
                window.clear()
    return path, seconds / 3600, found


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("out")
    ap.add_argument("sources", nargs="+")
    ap.add_argument("--cutoff", type=float, default=0.4)
    ap.add_argument("--workers", type=int, default=3)
    a = ap.parse_args()
    Path(a.out).mkdir(parents=True, exist_ok=True)
    with Pool(a.workers, initializer=init, initargs=(a.model, a.out, a.cutoff)) as pool:
        rows = pool.map(scan, a.sources, chunksize=1)
    print(f"mined {sum(r[2] for r in rows)} triggers in {sum(r[1] for r in rows):.1f} h")


if __name__ == "__main__":
    main()
