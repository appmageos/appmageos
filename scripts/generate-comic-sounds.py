#!/usr/bin/env python3
"""Synthesize the sound set for the detective comic Experience (rain, noir theme, cues).

Everything is generated procedurally with numpy (no downloaded or licensed audio), so the files are original to this repo.
Output: subsystems/web-runtime/experience-host/assets/default-project/assets/sounds/*.wav  (16-bit mono PCM)

Idempotent: re-running overwrites the same files with identical bytes (fixed RNG seed).
"""
import os
import wave

import numpy as np

OUT = os.path.join(os.path.dirname(__file__), "..", "subsystems", "web-runtime", "experience-host", "assets", "default-project", "assets", "sounds")
rng = np.random.default_rng(20261004)


def write(name, data, sr):
    data = np.asarray(data, dtype=np.float64)
    peak = float(np.max(np.abs(data))) or 1.0
    pcm = (np.clip(data / max(peak, 1.0) * 0.92, -1, 1) * 32767).astype("<i2")
    os.makedirs(OUT, exist_ok=True)
    with wave.open(os.path.join(OUT, name), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm.tobytes())
    print(f"{name}: {len(pcm) / sr:.2f}s, {os.path.getsize(os.path.join(OUT, name)) // 1024} KB")


def t(seconds, sr):
    return np.arange(int(seconds * sr)) / sr


def env(n, attack=0.005, decay=6.0, sr=22050):
    x = np.arange(n) / sr
    return np.minimum(1, x / attack) * np.exp(-decay * x)


def lowpass(x, k):
    kernel = np.ones(k) / k
    return np.convolve(x, kernel, mode="same")


def loop_safe(x, fade):
    """Cross-fade the tail into the head so the loop has no click."""
    f = np.linspace(0, 1, fade)
    out = x[: len(x) - fade].copy()
    out[:fade] = out[:fade] * f + x[len(x) - fade:] * (1 - f)
    return out


SR = 22050

# --- rain: filtered noise with gentle patter, loop-safe -------------------------------------------------------------
n = 4 * SR + 2000
noise = rng.standard_normal(n)
rain = lowpass(noise, 3) * 0.55 + lowpass(rng.standard_normal(n), 25) * 0.9
drops = (rng.random(n) > 0.9992).astype(float) * rng.random(n)
rain += lowpass(drops, 2) * 5
write("rain.wav", loop_safe(rain, 2000), SR)

# --- noir theme: walking bass + muted vibraphone + brushes, A minor, loop-safe -------------------------------------------
SRM = 16000
bpm = 132
beat = 60 / bpm
bars = 8
total = int(bars * 4 * beat * SRM)
music = np.zeros(total + SRM)
def note(freq, start, dur, amp, kind="bass"):
    s = int(start * SRM)
    x = t(dur, SRM)
    if kind == "bass":
        w = np.sin(2 * np.pi * freq * x) + 0.4 * np.sin(2 * np.pi * freq * 2 * x) + 0.15 * np.sin(2 * np.pi * freq * 3 * x)
        e = np.minimum(1, x / 0.01) * np.exp(-3.2 * x)
    else:  # vibraphone-ish bell
        w = np.sin(2 * np.pi * freq * x) + 0.35 * np.sin(2 * np.pi * freq * 4 * x) * np.exp(-8 * x)
        e = np.minimum(1, x / 0.004) * np.exp(-2.4 * x)
        w *= 1 + 0.12 * np.sin(2 * np.pi * 5.5 * x)  # vibrato
    seg = w * e * amp
    music[s:s + len(seg)] += seg[: max(0, len(music) - s)] if s + len(seg) > len(music) else seg
A, C, E, G, D, F = 55.0, 65.41, 82.41, 98.0, 73.42, 87.31
prog = [  # chord roots per bar (Am, Am, Dm, Dm, F, E7, Am, E7)
    [A, C, E, G], [A, C, E, G], [D, F, A * 1.0, F], [D, F, A, F],
    [F, A, C * 2, A], [E, G * 0.0 + 103.83, 123.47, 103.83], [A, C, E, C], [E, 103.83, 123.47, 98.0],
]
for bar, notes in enumerate(prog):
    for i, f in enumerate(notes):
        note(f, (bar * 4 + i) * beat, beat * 0.95, 0.5, "bass")
melody = [  # sparse, mysterious: (bar, beat, freq, beats)
    (0, 0.0, 440.0, 1.5), (0, 2.0, 523.25, 0.5), (0, 2.5, 493.88, 1.5), (1, 0.0, 440.0, 2.0), (1, 2.5, 392.0, 1.5),
    (2, 0.0, 349.23, 1.5), (2, 2.0, 440.0, 0.5), (2, 2.5, 523.25, 1.5), (3, 0.0, 587.33, 2.0), (3, 2.5, 523.25, 1.0),
    (4, 0.0, 440.0, 1.5), (4, 2.0, 349.23, 1.0), (5, 0.0, 415.3, 1.0), (5, 1.0, 493.88, 1.0), (5, 2.0, 659.25, 2.0),
    (6, 0.0, 523.25, 1.0), (6, 1.0, 493.88, 1.0), (6, 2.0, 440.0, 2.0), (7, 0.0, 415.3, 1.0), (7, 1.0, 392.0, 1.0), (7, 2.0, 415.3, 2.0),
]
for bar, b, f, d in melody:
    note(f, (bar * 4 + b) * beat, d * beat, 0.32, "bell")
for i in range(bars * 8):  # brush on the off-beats
    s = int(i * beat / 2 * SRM)
    x = t(0.06, SRM)
    hit = lowpass(rng.standard_normal(len(x)), 2) * np.exp(-60 * x) * (0.22 if i % 2 else 0.12)
    music[s:s + len(hit)] += hit[: max(0, len(music) - s)]
write("noir.wav", loop_safe(music[: total + 2000], 2000), SRM)

# --- cues -----------------------------------------------------------------------------------------------------------------------
x = t(0.9, SR)
ding = (np.sin(2 * np.pi * 1318.5 * x) * env(len(x), 0.002, 5, SR)
        + np.sin(2 * np.pi * 1975.5 * np.maximum(0, x - 0.09)) * (x > 0.09) * env(len(x), 0.002, 4.5, SR) * 0.8)
write("ding.wav", ding, SR)

x = t(0.4, SR)
sweep = lowpass(rng.standard_normal(len(x)), 6) * np.sin(np.pi * np.minimum(1, x / 0.4)) ** 1.5
write("whoosh.wav", sweep, SR)

x = t(0.55, SR)
hmm = (np.sin(2 * np.pi * (220 - 30 * np.minimum(1, x / 0.5)) * x) * np.minimum(1, x / 0.03) * np.exp(-3 * x)
       + 0.4 * np.sin(2 * np.pi * (440 - 60 * np.minimum(1, x / 0.5)) * x) * np.exp(-4 * x))
write("hmm.wav", hmm, SR)

x = t(0.5, SR)
buzz = np.sign(np.sin(2 * np.pi * 98 * x)) * 0.4 * (0.6 + 0.4 * np.sin(2 * np.pi * 24 * x)) * np.exp(-3 * x)
buzz += np.sin(2 * np.pi * 150 * x) * 0.3 * np.exp(-3 * x)
write("buzz.wav", buzz, SR)

fan = np.zeros(int(1.4 * SR))
for i, f in enumerate([523.25, 659.25, 783.99, 1046.5]):
    x = t(0.9, SR)
    seg = (np.sin(2 * np.pi * f * x) + 0.4 * np.sin(2 * np.pi * f * 2 * x)) * env(len(x), 0.005, 3.2, SR) * 0.6
    s = int(i * 0.14 * SR); fan[s:s + len(seg)] += seg[: len(fan) - s]
write("fanfare.wav", fan, SR)

woof = np.zeros(int(0.7 * SR))
for s0 in (0.0, 0.3):
    x = t(0.2, SR)
    f = 420 - 220 * (x / 0.2)
    ph = 2 * np.pi * np.cumsum(f) / SR
    seg = (np.sign(np.sin(ph)) * 0.5 + np.sin(ph) * 0.5 + lowpass(rng.standard_normal(len(x)), 4) * 0.35) * np.minimum(1, x / 0.01) * np.exp(-9 * x)
    s = int(s0 * SR); woof[s:s + len(seg)] += seg
write("woof.wav", woof, SR)

steps = np.zeros(int(2 * SR))
for i in range(8):  # running footsteps: alternating low thumps
    s = int(i * 0.25 * SR)
    x = t(0.12, SR)
    th = lowpass(rng.standard_normal(len(x)), 12) * np.exp(-34 * x) * (1.0 if i % 2 == 0 else 0.75) + np.sin(2 * np.pi * 70 * x) * np.exp(-30 * x) * 0.8
    steps[s:s + len(th)] += th
write("run.wav", steps, SR)

x = t(1.8, SR)
thunder = lowpass(rng.standard_normal(len(x)), 40) * np.minimum(1, x / 0.15) * np.exp(-1.7 * x) * 3 + lowpass(rng.standard_normal(len(x)), 120) * np.exp(-1.2 * x)
write("thunder.wav", thunder, SR)

x = t(0.08, SR)
write("click.wav", np.sin(2 * np.pi * 900 * x) * np.exp(-60 * x) + lowpass(rng.standard_normal(len(x)), 2) * np.exp(-90 * x) * 0.4, SR)

x = t(0.45, SR)
thud = np.sin(2 * np.pi * (110 - 60 * x) * x) * np.exp(-9 * x) + lowpass(rng.standard_normal(len(x)), 20) * np.exp(-25 * x) * 0.8
write("thud.wav", thud, SR)

# --- anatomy experience: heartbeat (lub-dub) and a soft breath ---------------------------------------------------------
beat = np.zeros(int(0.6 * SR))
for start, f, amp in ((0.0, 58.0, 1.0), (0.26, 74.0, 0.7)):
    x = t(0.22, SR)
    th = (np.sin(2 * np.pi * (f - 18 * x / 0.22) * x) + 0.3 * lowpass(rng.standard_normal(len(x)), 30)) * np.minimum(1, x / 0.012) * np.exp(-17 * x) * amp
    s0 = int(start * SR); beat[s0:s0 + len(th)] += th
write("heartbeat.wav", beat, SR)

x = t(2.4, SR)
swell = np.sin(np.pi * x / 2.4) ** 2
breath = lowpass(rng.standard_normal(len(x)), 14) * swell * 0.7 + lowpass(rng.standard_normal(len(x)), 4) * swell * 0.12
write("breath.wav", breath, SR)
