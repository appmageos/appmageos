#!/usr/bin/env python3
"""Generates a labelled wake-word sample set with espeak-ng (TASK-614).

Usage: scripts/wake-eval-samples.py <out-dir> [--engine espeak|os-tts] [--uid N] [phrase-id=spoken text ...]

--engine os-tts runs on an AppMageOS machine: it renders each clip with the OS's
neural TTS (AiAgentRpc.synthesizeAvatarSpeech, the configured provider, 12 voices
x 2 tempos) through `os-cfg rpc call` as root for session --uid (default 1000).
espeak-ng voices are too robotic for the keyword model (near 0% detection for
every phrase), so use them only as a smoke test.

Writes <out-dir>/wav/*.wav (16 kHz mono s16) and <out-dir>/manifest.json for
`appmage-wakeword-server --eval`. Positives: each phrase in 10 voices x 2 speeds
x 2 pitches. Negatives: confusable and ordinary phrases in 10 voices x 2 speeds.
The config block mirrors the Settings defaults (UserAiSettingsStore). These are
synthetic voices: a regression check and a phrase-to-phrase comparison, not a
substitute for recordings of real people.
"""
import itertools
import json
import os
import subprocess
import sys

VOICES = ["en-us", "en-gb", "en-gb-x-rp", "en-gb-scotland", "en-us+f3", "en-us+m3", "en-gb+f2", "en-029", "en-us+f4", "en-gb-x-gbclan"]
SPEEDS = [140, 175]
PITCHES = [40, 65]
POSITIVES = {"hey_avatar": ["hey spark", "hey, spark"], "hey_assistant": ["hey assistant"], "hey_appmage": ["hey app mage"]}
NEGATIVES = ["hey park", "hey spike", "a spark plug", "hey mark", "hey sparrow", "the spark is gone", "hey sport", "spark",
             "hey stark", "say spark", "hey bark", "what time is it", "I need some assistance", "hello there",
             "turn on the lights", "hey assist", "happy days", "hey Alexa"]
TTS_VOICES = ["aura-2-thalia-en", "aura-2-andromeda-en", "aura-2-helena-en", "aura-2-apollo-en", "aura-2-arcas-en",
              "aura-2-zeus-en", "aura-2-odysseus-en", "aura-athena-en", "aura-angus-en", "aura-helios-en",
              "aura-stella-en", "aura-perseus-en"]
TTS_POSITIVES = {"hey_avatar": ["Hey Spark.", "Hey Spark!"], "hey_assistant": ["Hey Assistant.", "Hey Assistant!"],
                 "hey_appmage": ["Hey AppMage.", "Hey App Mage!"]}
TEMPOS = [1.0, 1.15]
CONFIG = {"confidenceThreshold": 0.30, "keywordsScore": 2.8, "cooldownMs": 750, "vadMode": 1, "vadMinSpeechFrames": 4,
          "vadHangoverFrames": 6, "vadEnergyThreshold": 0.010, "inputGain": 1.0,
          "keywordPhrases": {"hey_appmage": "Hey AppMage", "hey_assistant": "Hey Assistant", "hey_avatar": "Hey Spark"},
          "keywordRoutes": {"hey_appmage": "assistant", "hey_assistant": "assistant", "hey_avatar": "avatar"}}


def tts_mp3(text, voice, uid, path):
    import base64
    reply = subprocess.run(["os-cfg", "rpc", "call", "AiAgentRpc.synthesizeAvatarSpeech",
                            json.dumps({"text": text, "voiceOverride": voice}), "--uid", str(uid), "--timeout", "60000"],
                           check=True, capture_output=True, text=True).stdout
    data = json.loads(reply[reply.index("{"):])
    data = data.get("result", data)
    with open(path, "wb") as handle:
        handle.write(base64.b64decode(data["audioBase64"]))


def main(out, extra, engine="espeak", uid=1000):
    if engine == "os-tts":
        return main_tts(out, extra, uid)
    positives = dict(POSITIVES)
    for item in extra:
        pid, _, text = item.partition("=")
        positives.setdefault(pid, []).append(text)
    os.makedirs(os.path.join(out, "wav"), exist_ok=True)
    samples = []

    def render(text, voice, speed, pitch, expect):
        n = len(samples) + 1
        raw, rel = os.path.join(out, "wav", f"r{n}.wav"), f"wav/s{n}.wav"
        subprocess.run(["espeak-ng", "-v", voice, "-s", str(speed), "-p", str(pitch), "-w", raw, text], check=True, capture_output=True)
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", raw, "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", os.path.join(out, rel)], check=True)
        os.remove(raw)
        samples.append({"file": rel, "expect": expect, "text": text, "voice": voice, "speed": speed, "pitch": pitch})

    for voice, speed, pitch in itertools.product(VOICES, SPEEDS, PITCHES):
        for pid, texts in positives.items():
            for text in texts:
                render(text, voice, speed, pitch, pid)
    for voice, speed in itertools.product(VOICES, SPEEDS):
        for text in NEGATIVES:
            render(text, voice, speed, 50, None)
    with open(os.path.join(out, "manifest.json"), "w") as handle:
        json.dump({"config": CONFIG, "samples": samples}, handle)
    print(f"{len(samples)} samples ({sum(1 for s in samples if s['expect'])} positive) in {out}")


def main_tts(out, extra, uid):
    positives = {k: list(v) for k, v in TTS_POSITIVES.items()}
    for item in extra:
        pid, _, text = item.partition("=")
        positives.setdefault(pid, []).append(text)
    os.makedirs(os.path.join(out, "wav"), exist_ok=True)
    samples = []
    texts = [(t, pid) for pid, ts in positives.items() for t in ts] + [(t[0].upper() + t[1:] + ".", None) for t in NEGATIVES]
    for voice in TTS_VOICES:
        for text, expect in texts:
            mp3 = os.path.join(out, "wav", f"t{len(samples)}.mp3")
            try:
                tts_mp3(text, voice, uid, mp3)
            except Exception as error:  # one failed clip should not end the run
                print(f"skip {voice} {text!r}: {error}", file=sys.stderr)
                continue
            for tempo in TEMPOS:
                rel = f"wav/s{len(samples) + 1}.wav"
                subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", mp3, "-filter:a", f"atempo={tempo}", "-ac", "1", "-ar", "16000",
                                "-sample_fmt", "s16", os.path.join(out, rel)], check=True)
                samples.append({"file": rel, "expect": expect, "text": text, "voice": voice, "tempo": tempo})
            os.remove(mp3)
    with open(os.path.join(out, "manifest.json"), "w") as handle:
        json.dump({"config": CONFIG, "samples": samples}, handle)
    print(f"{len(samples)} samples ({sum(1 for s in samples if s['expect'])} positive) in {out}")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    engine, uid, rest = "espeak", 1000, []
    it = iter(args[1:])
    for arg in it:
        if arg == "--engine":
            engine = next(it)
        elif arg == "--uid":
            uid = int(next(it))
        else:
            rest.append(arg)
    main(args[0], rest, engine, uid)
