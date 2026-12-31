#!/usr/bin/env python3
"""Turn long negative audio (LibriSpeech parquet or a directory of wav files) into microWakeWord
spectrogram features (uint16, 10 ms step, 40 channels) stored as a RaggedMmap.

usage: features_long.py parquet <out_mmap_dir> <file.parquet>... [--max-hours H] [--concat-seconds S]
       features_long.py wavdir  <out_mmap_dir> <dir> [--max-hours H] [--concat-seconds S]

--concat-seconds joins consecutive utterances into spectrograms of about S seconds (used for the
"ambient" validation sets, which are split with a 100 ms stride to estimate false accepts/hour).
"""
import argparse
import io
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf
from mmap_ninja.ragged import RaggedMmap
from pymicro_features import MicroFrontend

SCALE = 0.0390625


def features(pcm16: np.ndarray) -> np.ndarray:
    fe = MicroFrontend()
    raw = pcm16.astype("<i2").tobytes()
    out, i = [], 0
    while i + 320 <= len(raw):
        r = fe.process_samples(raw[i:i + 320])
        i += r.samples_read * 2
        if r.features:
            out.append(r.features)
    return np.round(np.asarray(out, dtype=np.float32) / SCALE).astype(np.uint16)


def to_pcm16(data: np.ndarray, sr: int) -> np.ndarray:
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr != 16000:
        import soxr
        data = soxr.resample(data, sr, 16000)
    return np.clip(data * 32768, -32768, 32767).astype(np.int16)


def audio_iter(kind, sources):
    if kind == "parquet":
        import pyarrow.parquet as pq
        for src in sources:
            pf = pq.ParquetFile(src)
            for rg in range(pf.num_row_groups):
                tbl = pf.read_row_group(rg, columns=["audio"]).column("audio").to_pylist()
                for row in tbl:
                    data, sr = sf.read(io.BytesIO(row["bytes"]), dtype="float32")
                    yield to_pcm16(data, sr)
    else:
        for path in sorted(Path(sources[0]).rglob("*.wav")):
            data, sr = sf.read(str(path), dtype="float32")
            yield to_pcm16(data, sr)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("kind", choices=["parquet", "wavdir"])
    ap.add_argument("out")
    ap.add_argument("sources", nargs="+")
    ap.add_argument("--max-hours", type=float, default=1e9)
    ap.add_argument("--concat-seconds", type=float, default=0)
    a = ap.parse_args()
    total, t0 = 0.0, time.time()

    def gen():
        nonlocal total
        buf = []
        for pcm in audio_iter(a.kind, a.sources):
            if total >= a.max_hours * 3600:
                break
            total += len(pcm) / 16000
            if a.concat_seconds:
                buf.append(pcm)
                if sum(len(b) for b in buf) >= a.concat_seconds * 16000:
                    yield features(np.concatenate(buf))
                    buf = []
            else:
                yield features(pcm)
            if int(total) % 1800 < len(pcm) / 16000:
                print(f"{total / 3600:.2f} h in {time.time() - t0:.0f}s", flush=True)
        if buf:
            yield features(np.concatenate(buf))

    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    RaggedMmap.from_generator(out_dir=a.out, sample_generator=gen(), batch_size=200, verbose=False)
    print(f"done: {total / 3600:.2f} h audio -> {a.out} in {time.time() - t0:.0f}s")


if __name__ == "__main__":
    sys.exit(main())
