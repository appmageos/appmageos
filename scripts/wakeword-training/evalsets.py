#!/usr/bin/env python3
"""Builds the held-out clip sets (never used in training): Kokoro (a voice family no training clip
comes from), espeak-ng voices, LibriTTS-high speakers that gen.py never draws, Piper voices that
gen_piper.py does not use (several accents) and Indian-accented English.
The Piper evaluation voices are only listened to by the detector; no clip or voice is trained on or
shipped. usage: evalsets.py <out_dir> --voices DIR --generator PT --kokoro DIR --noisy-from babble.wav"""
import argparse
import io
import itertools
import json
import random
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr

POS = ["hey app mage", "Hey AppMage."]
NEG = ["hey app", "hey image", "hey manage", "hey mage", "happy age", "hey Madge", "hey Paige", "app page", "hey magic",
       "image", "hey assistant", "hey spark", "hey Maggie", "hey major", "hey page", "okay Google", "hello there",
       "turn on the lights", "what time is it", "happy days", "hey Alexa"]
ESPEAK_VOICES = ["en-us", "en-gb", "en-gb-x-rp", "en-gb-scotland", "en-us+f3", "en-us+m3", "en-gb+f2", "en-029",
                 "en-us+f4", "en-gb-x-gbclan"]
INDIAN_VCTK = ["p248", "p251", "p376"]  # the VCTK speakers recorded with an Indian accent


def save(out, samples, data, sr, meta):
    if data.ndim > 1:
        data = data.mean(axis=1)
    if sr != 16000:
        data = soxr.resample(data.astype(np.float32), sr, 16000)
    data = data / (np.max(np.abs(data)) + 1e-9) * 0.5
    pad = np.zeros(16000, np.float32)
    rel = f"wav/{len(samples):05d}.wav"
    sf.write(str(out / rel), np.concatenate([pad, data, pad]), 16000, subtype="PCM_16")
    samples.append({"file": rel, **meta})


def write(out, samples):
    json.dump({"samples": samples}, open(out / "manifest.json", "w"))
    pos = sum(1 for s in samples if s["expect"])
    print(f"{out.name}: {len(samples)} clips ({pos} positive)", flush=True)


def piper_clip(out, samples, voice, speaker, text, expect, length, name):
    from piper import SynthesisConfig
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        voice.synthesize_wav(text, w, syn_config=SynthesisConfig(speaker_id=speaker, length_scale=length))
    buf.seek(0)
    data, sr = sf.read(buf, dtype="float32")
    save(out, samples, data, sr, {"expect": expect, "text": text, "voice": name})


def piper_voices(out, voices_dir, rng):
    from piper import PiperVoice
    samples = []
    from gen_piper import VOICES
    for onnx in sorted(p for p in Path(voices_dir).glob("*.onnx") if p.stem not in VOICES):
        voice = PiperVoice.load(str(onnx))
        n = voice.config.num_speakers
        for spk in (rng.sample(range(n), min(n, 24)) if n > 1 else [None]):
            for text, expect in [(t, "hey_appmage") for t in POS] + [(t, None) for t in rng.sample(NEG, 2)]:
                piper_clip(out, samples, voice, spk, text, expect, rng.choice([0.85, 1.0, 1.2]), f"{onnx.stem}#{spk}")
    write(out, samples)


def indian(out, voices_dir, rng):
    from piper import PiperVoice
    voice = PiperVoice.load(str(Path(voices_dir) / "en_GB-vctk-medium.onnx"))
    samples = []
    for name in INDIAN_VCTK:
        spk = voice.config.speaker_id_map[name]
        for length in (0.8, 0.9, 1.0, 1.1, 1.25):
            for text, expect in [(t, "hey_appmage") for t in POS * 2] + [(t, None) for t in rng.sample(NEG, 3)]:
                piper_clip(out, samples, voice, spk, text, expect, length, f"vctk-{name}")
    write(out, samples)


def kokoro(out, model_dir, rng):
    import sherpa_onnx
    d = Path(model_dir)
    tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model=sherpa_onnx.OfflineTtsModelConfig(
        kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=str(next(d.glob("model*.onnx"))), voices=str(d / "voices.bin"), tokens=str(d / "tokens.txt"),
            data_dir=str(d / "espeak-ng-data")), num_threads=2)))
    samples = []
    for voice in range(tts.num_speakers):
        for speed in (0.8, 1.0, 1.2):
            for text, expect in [(t, "hey_appmage") for t in POS * 2] + [(t, None) for t in rng.sample(NEG, 4)]:
                audio = tts.generate(text, sid=voice, speed=speed)
                save(out, samples, np.asarray(audio.samples, np.float32), audio.sample_rate,
                     {"expect": expect, "text": text, "voice": f"kokoro#{voice}"})
    write(out, samples)


def libritts(out, generator, rng, count=600):
    import torch
    if not hasattr(torch.jit, "script"):  # the generator decorates with it at import
        torch.jit.script = lambda fn: fn
    from piper_sample_generator.__main__ import audio_float_to_int16, generate_audio, get_phonemes
    torch.set_num_threads(1)
    torch.manual_seed(99)
    model = torch.load(generator, weights_only=False, map_location="cpu")
    model.eval()
    cfg = json.load(open("/opt/psg/models/en-us-libritts-high.pt.json"))
    held = [s for s in range(904) if s % 10 == 9]
    samples = []
    for i in range(count):
        text, expect = (rng.choice(POS), "hey_appmage") if i % 3 else (rng.choice(NEG), None)
        s1, s2 = rng.choice(held), rng.choice(held)
        with torch.no_grad():
            audio, ph = generate_audio(model, torch.LongTensor([s1]), torch.LongTensor([s2]),
                                       [get_phonemes("en-us", cfg, text)], rng.random(), rng.uniform(0.5, 0.9),
                                       0.8, rng.uniform(0.8, 1.25), None)
        last = int(ph[0].flatten().sum().item())
        pcm = np.trim_zeros(audio_float_to_int16(audio.numpy())[0].flatten()[:last + 1])
        save(out, samples, pcm.astype(np.float32) / 32768, cfg["audio"]["sample_rate"],
             {"expect": expect, "text": text, "voice": f"libritts#{s1}+{s2}"})
    write(out, samples)


def espeak(out):
    samples = []
    with tempfile.TemporaryDirectory() as tmp:
        for voice, speed, pitch in itertools.product(ESPEAK_VOICES, [140, 175], [40, 65]):
            for text, expect in [("hey app mage", "hey_appmage")] + ([(t, None) for t in NEG[:8]] if pitch == 40 else []):
                subprocess.run(["espeak-ng", "-v", voice, "-s", str(speed), "-p", str(pitch), "-w", f"{tmp}/x.wav", text],
                               check=True, capture_output=True)
                data, sr = sf.read(f"{tmp}/x.wav", dtype="float32")
                save(out, samples, data, sr, {"expect": expect, "text": text, "voice": voice})
    write(out, samples)


def noisy(src, dst, babble_path):
    """The same clips in a synthetic room with competing speech at 5-15 dB SNR."""
    import pyroomacoustics as pra
    from scipy.signal import fftconvolve
    rng = np.random.default_rng(1234)
    babble = sf.read(babble_path, dtype="float32", frames=16000 * 3600)[0]
    man = json.load(open(src / "manifest.json"))

    def rir():
        while True:
            dims = np.array([rng.uniform(3, 8), rng.uniform(3, 7), rng.uniform(2.4, 3.2)])
            try:
                absorption, order = pra.inverse_sabine(rng.uniform(0.2, 0.7), dims)
            except ValueError:
                continue
            room = pra.ShoeBox(dims, fs=16000, materials=pra.Material(absorption), max_order=min(order, 20))
            room.add_source(dims * rng.uniform(0.2, 0.8, 3))
            room.add_microphone(dims * rng.uniform(0.2, 0.8, 3))
            room.compute_rir()
            h = np.asarray(room.rir[0][0], dtype=np.float32)[:12000]
            return h / (np.max(np.abs(h)) + 1e-9)

    for s in man["samples"]:
        x = sf.read(str(src / s["file"]), dtype="float32")[0]
        y = fftconvolve(x, rir())[: len(x)]
        y = y / (np.max(np.abs(y)) + 1e-9) * 0.5
        start = rng.integers(0, len(babble) - len(y))
        b = babble[start:start + len(y)]
        snr = rng.uniform(5, 15)
        ps, pb = np.mean(y ** 2) + 1e-12, np.mean(b ** 2) + 1e-12
        mix = y + b * np.sqrt(ps / (pb * 10 ** (snr / 10)))
        sf.write(str(dst / s["file"]), mix / max(1.0, np.max(np.abs(mix)) / 0.9), 16000, subtype="PCM_16")
        s["snr_db"] = round(float(snr), 1)
    write(dst, man["samples"])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--voices", required=True)
    ap.add_argument("--generator", required=True)
    ap.add_argument("--kokoro", required=True)
    ap.add_argument("--noisy-from", required=True)
    a = ap.parse_args()
    out = Path(a.out)
    names = ["kokoro", "espeak", "libritts", "piper", "indian"]
    for name in names + [f"{n}-noisy" for n in names]:
        (out / name / "wav").mkdir(parents=True, exist_ok=True)
    kokoro(out / "kokoro", a.kokoro, random.Random(5))
    espeak(out / "espeak")
    libritts(out / "libritts", a.generator, random.Random(99))
    piper_voices(out / "piper", a.voices, random.Random(7))
    indian(out / "indian", a.voices, random.Random(11))
    for name in names:
        noisy(out / name, out / f"{name}-noisy", a.noisy_from)


if __name__ == "__main__":
    main()
