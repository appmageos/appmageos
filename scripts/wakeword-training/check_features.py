#!/usr/bin/env python3
"""check_features.py <features> : every stored spectrogram must be frames x 40 with at least one frame.

A clip that is empty or far too short leaves an entry the trainer only trips over much later (at the
first validation, in np.pad). Such entries are removed here, counted, before training starts.
"""
import shutil, sys
from pathlib import Path

import numpy as np
from mmap_ninja.ragged import RaggedMmap

total = dropped = 0
for path in sorted(Path(sys.argv[1]).glob("*/*/*_mmap")):
    data = RaggedMmap(str(path))
    good = []
    for i in range(len(data)):
        item = data[i]
        if item.ndim == 2 and item.shape[0] > 0 and item.shape[1] == 40:
            good.append(i)
    bad = len(data) - len(good)
    total += len(data)
    dropped += bad
    print(f"{path}: {len(data)} entries, {bad} removed")
    if not good:
        sys.exit(f"{path}: no usable entry")
    if bad:
        new = Path(f"{path}.new")
        shutil.rmtree(new, ignore_errors=True)
        RaggedMmap.from_generator(out_dir=str(new), sample_generator=(np.array(data[i]) for i in good),
                                  batch_size=100, verbose=False)
        del data
        shutil.rmtree(path)
        new.rename(path)
print(f"features checked: {total} entries, {dropped} removed")
