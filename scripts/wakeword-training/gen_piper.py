#!/usr/bin/env python3
"""A second voice family for training: Piper voices whose recordings permit commercial use and whose
whole chain of base models does too (trained from scratch, or fine-tuned from one that was). Anything
descending from the research-only "lessac" or the non-commercial "ryan" recordings is not listed.
usage: gen_piper.py <voices_dir> <phrases.txt> <n> <out_dir> [--seed 3]"""
import argparse
import random
import wave
from pathlib import Path

# voice -> (share of clips, speakers used; None = the voice has one speaker)
VCTK_HELD_OUT = {"p248", "p251", "p376"}  # recorded with an Indian accent: kept for the evaluation
ARCTIC_CLEARED = ["awb", "bdl", "clb", "jmk", "ksp", "rms", "slt"]  # the seven with the CMU any-use licence
VOICES = {
    "en_US-ljspeech-high": (1, None),
    "en_US-norman-medium": (1, None),
    "en_US-kristin-medium": (1, None),
    "en_GB-cori-high": (1, None),
    "en_US-john-medium": (1, None),
    "en_US-kathleen-medium": (1, None),
    "en_GB-alba-medium": (1, None),
    "en_US-hifi_tts_92-medium": (1, None),
    "en_GB-aru-medium": (2, "all"),
    "en_US-arctic-medium": (2, ARCTIC_CLEARED),
    "en_GB-vctk-medium": (6, "vctk"),
}


def speakers(voice, choice):
    ids = voice.config.speaker_id_map
    if choice is None:
        return [None]
    if choice == "all":
        return list(range(voice.config.num_speakers))
    if choice == "vctk":  # every tenth speaker is never trained on
        return [i for name, i in sorted(ids.items()) if i % 10 != 9 and name not in VCTK_HELD_OUT]
    return [ids[name] for name in choice]


def main():
    from piper import PiperVoice, SynthesisConfig
    ap = argparse.ArgumentParser()
    ap.add_argument("voices")
    ap.add_argument("phrases")
    ap.add_argument("n", type=int)
    ap.add_argument("out")
    ap.add_argument("--seed", type=int, default=3)
    a = ap.parse_args()
    rng = random.Random(a.seed)
    phrases = [l.rstrip("\n").split("\t", 1) for l in open(a.phrases, encoding="utf-8") if l.strip()]
    weights, texts = [float(w) for w, _ in phrases], [t for _, t in phrases]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    total = sum(share for share, _ in VOICES.values())
    for name, (share, choice) in VOICES.items():
        voice = PiperVoice.load(str(Path(a.voices) / f"{name}.onnx"))
        ids = speakers(voice, choice)
        for i in range(a.n * share // total):
            path = out / f"p{a.seed}_{name}_{i:05d}.wav"
            settings = SynthesisConfig(speaker_id=rng.choice(ids), length_scale=rng.uniform(0.7, 1.4),
                                       noise_scale=rng.uniform(0.45, 0.9), noise_w_scale=rng.uniform(0.6, 1.0))
            with wave.open(str(path), "wb") as w:
                voice.synthesize_wav(rng.choices(texts, weights)[0], w, syn_config=settings)
        print(name, flush=True)


if __name__ == "__main__":
    main()
