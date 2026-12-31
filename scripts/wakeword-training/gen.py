#!/usr/bin/env python3
"""Synthesise training clips with the Piper LibriTTS-high generator (CC BY 4.0, trained from
scratch), mixing random pairs of speakers. Every tenth speaker is never used (held out for the
evaluation). usage: gen.py <model.pt> <phrases.txt> <n> <out_dir> [--workers 3] [--seed 1]"""
import argparse
import json
import random
import wave
from concurrent.futures import ProcessPoolExecutor, as_completed
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path

import numpy as np

SPEAKERS = [s for s in range(904) if s % 10 != 9]
BATCH = 16
STATE = {}


def init(model_path, phrases_path, config_path):
    import torch
    if not hasattr(torch.jit, "script"):  # gone from this torch; the checkpoint's code only decorates with it
        torch.jit.script = lambda fn: fn
    torch.set_num_threads(1)
    torch.set_flush_denormal(True)
    model = torch.load(model_path, weights_only=False, map_location="cpu")  # a pickle: run without network
    model.eval()
    phrases = [l.rstrip("\n").split("\t", 1) for l in open(phrases_path, encoding="utf-8") if l.strip()]
    STATE.update(model=model, config=json.load(open(config_path, encoding="utf-8")),
                 texts=[t for _, t in phrases], weights=[float(w) for w, _ in phrases], phonemes={})


def batch(job):
    import torch
    from piper_sample_generator.__main__ import audio_float_to_int16, generate_audio, get_phonemes
    index, count, seed, out = job
    rng = random.Random(seed * 100003 + index)
    torch.manual_seed(seed * 100003 + index)
    text = rng.choices(STATE["texts"], STATE["weights"])[0]
    cfg = STATE["config"]
    if text not in STATE["phonemes"]:
        STATE["phonemes"][text] = get_phonemes(cfg["espeak"]["voice"], cfg, text)
    s1 = [rng.choice(SPEAKERS) for _ in range(count)]
    s2 = [rng.choice(SPEAKERS) for _ in range(count)]
    with torch.no_grad():
        audio, phoneme_samples = generate_audio(
            STATE["model"], torch.LongTensor(s1), torch.LongTensor(s2), [STATE["phonemes"][text]] * count,
            rng.random(), rng.uniform(0.45, 1.0), rng.uniform(0.5, 1.0), rng.uniform(0.7, 1.4), None)
    for i in range(audio.shape[0]):
        audio[i, 0, int(phoneme_samples[i].flatten().sum().item()) + 1:] = 0
    pcm = audio_float_to_int16(audio.numpy())
    for i in range(count):
        with wave.open(f"{out}/s{seed}_{index:05d}_{i:02d}.wav", "wb") as w:
            w.setframerate(cfg["audio"]["sample_rate"])
            w.setsampwidth(2)
            w.setnchannels(1)
            w.writeframes(np.trim_zeros(pcm[i].flatten()).tobytes())
    return count


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("phrases")
    ap.add_argument("n", type=int)
    ap.add_argument("out")
    ap.add_argument("--config", default="/opt/psg/models/en-us-libritts-high.pt.json")
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--seed", type=int, default=1)
    a = ap.parse_args()
    Path(a.out).mkdir(parents=True, exist_ok=True)
    jobs = [(i, min(BATCH, a.n - i * BATCH), a.seed, a.out) for i in range((a.n + BATCH - 1) // BATCH)]
    # An executor, not a Pool: a worker that dies ends this round instead of being waited for forever, and the
    # next round does only the batches still missing. A batch that kills its worker three times is left out.
    for attempt in range(3):
        jobs = [j for j in jobs if not Path(f"{a.out}/s{a.seed}_{j[0]:05d}_{j[1] - 1:02d}.wav").exists()]
        if not jobs:
            break
        try:
            with ProcessPoolExecutor(a.workers, initializer=init, initargs=(a.model, a.phrases, a.config)) as pool:
                for k, future in enumerate(as_completed([pool.submit(batch, j) for j in jobs])):
                    future.result()
                    if k % 50 == 0:
                        print(f"{k + 1}/{len(jobs)} batches", flush=True)
        except BrokenProcessPool:
            print(f"a worker died (attempt {attempt + 1})", flush=True)
    made = len(list(Path(a.out).glob(f"s{a.seed}_*.wav")))
    print(f"done {made}/{a.n}")
    if made < a.n * 0.9:
        raise SystemExit("too many clips are missing")


if __name__ == "__main__":
    main()
