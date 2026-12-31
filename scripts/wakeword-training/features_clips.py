#!/usr/bin/env python3
"""Augment generated TTS clips and write microWakeWord training features (RaggedMmap, uint16).

Mirrors the official notebook (3.2 s augmentation window, clip end ~0.2 s before the window end,
training x2 repetitions with 10 one-frame slides, validation 1x10, testing 1x1) but reads the wav files
directly (no HF `datasets` audio decoding) and runs augmentation in a process pool.

usage: features_clips.py <clip_dir> <out_features_dir> --rirs DIR --noise DIR [--workers 3] [--max N]
Splits clips 80/10/10 by a stable hash of the file name.
"""
import argparse
import hashlib
import os
import sys
import time
import warnings
from multiprocessing import Pool
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr

warnings.filterwarnings("ignore")
SCALE = 0.0390625
AUG = None


def split_of(name: str) -> str:
    h = int(hashlib.md5(name.encode()).hexdigest()[:8], 16) % 10
    return "testing" if h == 0 else "validation" if h == 1 else "training"


def init(rirs, noise):
    global AUG
    from microwakeword.audio.augmentation import Augmentation
    np.random.seed((os.getpid() * 7919 + int(time.time())) % 2**32)
    AUG = Augmentation(
        augmentation_duration_s=3.2,
        augmentation_probabilities={"SevenBandParametricEQ": 0.1, "TanhDistortion": 0.1, "PitchShift": 0.1,
                                    "BandStopFilter": 0.1, "AddColorNoise": 0.1, "AddBackgroundNoise": 0.75,
                                    "Gain": 1.0, "RIR": 0.5},
        impulse_paths=[rirs], background_paths=[noise],
        background_min_snr_db=-5, background_max_snr_db=10,
        min_jitter_s=0.195, max_jitter_s=0.205)


def load16k(path):
    data, sr = sf.read(path, dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr != 16000:
        data = soxr.resample(data, sr, 16000)
    return data.astype(np.float32)


def features(clip):
    from microwakeword.audio.audio_utils import generate_features_for_clip
    f = generate_features_for_clip(clip, 10)
    return np.round(f / SCALE).astype(np.uint16)


def work(job):
    path, reps, slides = job
    try:
        clip = load16k(path)
    except Exception:
        return []
    out = []
    for _ in range(reps):
        spec = features(AUG.augment_clip(clip))
        if slides > 1:
            n = spec.shape[0] - slides + 1
            out.extend(spec[i:i + n].copy() for i in range(slides))
        else:
            out.append(spec)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("clips")
    ap.add_argument("out")
    ap.add_argument("--rirs", required=True)
    ap.add_argument("--noise", required=True)
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--max", type=int, default=0)
    ap.add_argument("--train-reps", type=int, default=2)
    ap.add_argument("--slides", type=int, default=10)
    a = ap.parse_args()
    from mmap_ninja.ragged import RaggedMmap
    files = sorted(str(p) for p in Path(a.clips).glob("*.wav"))
    if a.max:
        files = files[:a.max]
    plan = {"training": (a.train_reps, a.slides), "validation": (1, a.slides), "testing": (1, 1)}
    t0 = time.time()
    with Pool(a.workers, initializer=init, initargs=(a.rirs, a.noise)) as pool:
        for split, (reps, slides) in plan.items():
            jobs = [(f, reps, slides) for f in files if split_of(os.path.basename(f)) == split]

            def gen():
                for specs in pool.imap_unordered(work, jobs, chunksize=8):
                    yield from specs
            out_dir = Path(a.out) / split / "wakeword_mmap"
            out_dir.parent.mkdir(parents=True, exist_ok=True)
            RaggedMmap.from_generator(out_dir=str(out_dir), sample_generator=gen(), batch_size=500, verbose=False)
            print(f"{split}: {len(jobs)} clips -> {out_dir} ({time.time() - t0:.0f}s)", flush=True)


if __name__ == "__main__":
    sys.exit(main())
