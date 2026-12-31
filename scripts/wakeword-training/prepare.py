#!/usr/bin/env python3
"""Sorts the downloaded sounds by licence and by use. MUSAN files are taken only when their own
licence entry says public domain or plain attribution; anything with share-alike, no-derivatives,
non-commercial terms or no entry at all is left out. A fifth of what remains is held out for the
evaluation. usage: prepare.py <data_dir> <work_dir>"""
import hashlib
import io
import re
import sys
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import soundfile as sf

data, work = Path(sys.argv[1]), Path(sys.argv[2])
musan = data / "musan"
rng = np.random.default_rng(5)
ID = re.compile(r"^(?:music|noise|speech)-[a-z-]+-\d{4}$", re.M)
BAD = re.compile(r"share[ -]?alike|by-sa|by[ -]nc|non[ -]?commercial|no[ -]?deriv|by-nd|\bsa \d|\bnc\b", re.I)
GOOD = re.compile(r"public domain|\bCC0\b|CC[ -]BY|Attribution", re.I)
PUBLIC_DOMAIN_FOLDERS = {"noise/free-sound", "speech/librivox", "speech/us-gov"}  # the folder's LICENSE covers all


def licences(folder):
    """file id -> licence words of the block that names it."""
    text = (folder / "LICENSE").read_text(errors="replace")
    found = {}
    for block in re.split(r"^={5,}.*$", text, flags=re.M):
        ids = [i.strip() for i in ID.findall(block.replace("\r", ""))]
        rest = ID.sub("", block)
        if ids and GOOD.search(rest) and not BAD.search(rest):
            words = GOOD.findall(rest)
            for i in ids:
                found[i] = words[0]
    return found


def held_out(name):
    return int(hashlib.md5(name.encode()).hexdigest()[:8], 16) % 5 == 0


def chosen():
    rows = []
    for folder in sorted(p for p in musan.glob("*/*") if p.is_dir()):
        key = f"{folder.parent.name}/{folder.name}"
        allowed = None if key in PUBLIC_DOMAIN_FOLDERS else licences(folder)
        files = sorted(folder.glob("*.wav"))
        kept = [f for f in files if allowed is None or f.stem in allowed]
        print(f"{key}: {len(kept)} of {len(files)} files", flush=True)
        rows += [(f, "Public Domain" if allowed is None else allowed[f.stem]) for f in kept]
    return rows


def read16k(path):
    x, sr = sf.read(str(path), dtype="float32")
    assert sr == 16000, path
    return x.mean(axis=1) if x.ndim > 1 else x


def parquet_audio(pattern):
    for src in sorted((data / "librispeech").glob(pattern)):
        pf = pq.ParquetFile(src)
        for group in range(pf.num_row_groups):
            for row in pf.read_row_group(group, columns=["audio"]).column("audio").to_pylist():
                x, sr = sf.read(io.BytesIO(row["bytes"]), dtype="float32")
                assert sr == 16000
                yield x


def link(folder, files):
    folder.mkdir(parents=True, exist_ok=True)
    for f in files:
        target = folder / f.name
        if not target.exists():
            target.symlink_to(f.resolve())


def main():
    rows = chosen()
    (work / "musan-files.tsv").write_text("".join(f"{f.relative_to(musan)}\t{l}\n" for f, l in rows))
    groups = {}
    for f, _ in rows:
        groups.setdefault((f.parts[-3], "eval" if held_out(f.name) else "train"), []).append(f)
    for (kind, split), files in groups.items():
        link(work / "musan" / split / ("speech" if kind == "speech" else "nospeech"), files)

    # Background for augmentation: noise, music and a competing talker, in 4 s pieces.
    aug = work / "noise_aug"
    aug.mkdir(exist_ok=True)
    for f in groups[("noise", "train")] + groups[("music", "train")]:
        x = read16k(f)
        pieces = range(0, max(1, len(x) - 32000), 64000)
        for i in (rng.choice(list(pieces), 6, replace=False) if len(pieces) > 6 else pieces):
            seg = x[i:i + 64000]
            if len(seg) >= 16000 and np.max(np.abs(seg)) > 1e-4:
                sf.write(str(aug / f"{f.stem}_{i}.wav"), seg, 16000, subtype="PCM_16")
    n = 0
    for x in parquet_audio("train_other_*.parquet"):
        if len(x) >= 64000 and n < 3000:
            sf.write(str(aug / f"babble_{n:05d}.wav"), x[:64000], 16000, subtype="PCM_16")
            n += 1

    # Held-out long audio for false accepts per hour.
    fa = work / "fa"
    fa.mkdir(exist_ok=True)
    gap = np.zeros(4000, np.float32)
    with sf.SoundFile(fa / "speech.wav", "w", 16000, 1, "PCM_16") as out:
        for pattern in ("test_clean_*.parquet", "test_other_*.parquet"):
            for x in parquet_audio(pattern):
                out.write(x)
                out.write(gap)
    music = [f for f in groups[("music", "eval")]]
    with sf.SoundFile(fa / "music.wav", "w", 16000, 1, "PCM_16") as out:
        for f in music:
            out.write(read16k(f))
    # "A television in the room": talk over music at changing levels.
    bed = np.concatenate([read16k(f) for f in music])
    at = 0
    with sf.SoundFile(fa / "tv.wav", "w", 16000, 1, "PCM_16") as out:
        for f in groups[("speech", "eval")]:
            x = read16k(f)
            m = np.resize(np.roll(bed, -at), len(x))
            at += len(x)
            snr = rng.uniform(0, 15)
            gain = np.sqrt(np.mean(x ** 2) / ((np.mean(m ** 2) + 1e-12) * 10 ** (snr / 10)))
            mix = x + m * gain
            out.write(mix / max(1.0, np.max(np.abs(mix)) / 0.95))
    with sf.SoundFile(fa / "babble-held.wav", "w", 16000, 1, "PCM_16") as out:
        # competing talk for the noisy copies of the clip sets: the first hour of the held-out speech
        out.write(sf.read(str(fa / "speech.wav"), frames=16000 * 3600, dtype="float32")[0])
    (fa / "babble-held.wav").rename(work / "babble-held.wav")


if __name__ == "__main__":
    main()
