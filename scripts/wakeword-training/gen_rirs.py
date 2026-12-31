#!/usr/bin/env python3
"""Synthesise room impulse responses (pyroomacoustics, MIT) so training needs no unlicensed RIR set.
usage: gen_rirs.py <out_dir> [count]"""
import sys
from pathlib import Path

import numpy as np
import pyroomacoustics as pra
import soundfile as sf

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
count = int(sys.argv[2]) if len(sys.argv) > 2 else 200
rng = np.random.default_rng(7)
made = 0
while made < count:
    dims = np.array([rng.uniform(2.5, 9), rng.uniform(2.5, 8), rng.uniform(2.3, 3.5)])
    rt60 = rng.uniform(0.15, 0.9)
    try:
        absorption, max_order = pra.inverse_sabine(rt60, dims)
    except ValueError:
        continue
    room = pra.ShoeBox(dims, fs=16000, materials=pra.Material(absorption), max_order=min(max_order, 25))
    src = dims * rng.uniform(0.15, 0.85, 3)
    mic = dims * rng.uniform(0.15, 0.85, 3)
    room.add_source(src)
    room.add_microphone(mic)
    room.compute_rir()
    rir = np.asarray(room.rir[0][0], dtype=np.float32)[:16000]
    rir /= np.max(np.abs(rir)) + 1e-9
    sf.write(str(out / f"rir_{made:03d}.wav"), rir, 16000, subtype="FLOAT")
    made += 1
print(f"{made} RIRs in {out}")
