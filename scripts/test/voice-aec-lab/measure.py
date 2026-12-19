#!/usr/bin/env python3
"""TASK-686, inside the lab: how loud the Assistant's own voice is in each capture path.

Three scenarios. In each, a sound plays from 0 to 5 s (the room carries it into the microphone)
and then the user speaks into the microphone. Two captures run throughout:
  cancelled  pw-record --target echo-cancel-source (what voice mode records)
  default    pw-record with no target (the plain microphone: the wake word, web pages)
bot_vs_user_db is the level of the played sound in that capture against the user's voice:
around -10 dB means it is heard nearly as loud as the user; -60 dB or lower means cancelled.
  assistant_voice  the voice session's playback (argv[1]: its --target, or "default")
  other_sound      any other sound (a notification) played to the default sink
  user_after_idle  nothing has played for 8 s (the sink is suspended): the user still comes through
"""
import array, json, math, os, subprocess, sys, time, wave
ENV = dict(os.environ, XDG_RUNTIME_DIR="/tmp/xdg")
def sh(*a, **k): return subprocess.run(a, env=ENV, capture_output=True, text=True, **k)
def bg(*a): return subprocess.Popen(a, env=ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

sh("sox", "-n", "-r", "48000", "-c", "1", "/tmp/bot.wav", "synth", "5", "pinknoise", "tremolo", "4", "90", "gain", "-8")
sh("sox", "-n", "-r", "48000", "-c", "1", "/tmp/user.wav", "synth", "4", "brownnoise", "tremolo", "3", "90", "gain", "-8")
sh("pw-link", "lab-room-out:output_MONO", "lab-mic:input_MONO")

def rms_db(path, t0, t1):
    with wave.open(path) as w:
        rate, ch, width = w.getframerate(), w.getnchannels(), w.getsampwidth()
        w.setpos(int(t0 * rate)); frames = w.readframes(int((t1 - t0) * rate))
    a = array.array("h", frames)
    if not a: return None
    s = sum(x * x for x in a[::ch]) / max(1, len(a) // ch)
    return round(10 * math.log10(s / 32768**2 + 1e-12), 1)

def scenario(name, bot_args, idle_before=0.0):
    """Bot audio plays 0-5 s, the user speaks 5.5-9.5 s. Two captures run throughout."""
    if idle_before: time.sleep(idle_before)
    recs = {
        "cancelled": bg("pw-record", "--rate", "16000", "--channels", "1", "--format", "s16", "--target", "echo-cancel-source", f"/tmp/{name}-cancelled.wav"),
        "default": bg("pw-record", "--rate", "16000", "--channels", "1", "--format", "s16", "-P", "{ application.name = lab-default-capture }", f"/tmp/{name}-default.wav"),
    }
    time.sleep(1.0); t = time.time()
    p = bg("pw-play", *bot_args, "/tmp/bot.wav"); p.wait()
    time.sleep(0.5)
    u = bg("pw-play", "-P", "{ node.name = lab-user node.autoconnect = false }", "/tmp/user.wav")
    for _ in range(40):
        if any(sh("pw-link", f"lab-user:output_{c}", "lab-mic:input_MONO").returncode == 0 for c in ("FC", "MONO")): break
        time.sleep(0.05)
    u.wait(timeout=15); time.sleep(0.5)
    links = sh("pw-link", "-l").stdout
    for r in recs.values(): r.terminate()
    for r in recs.values(): r.wait()
    out = {}
    for k in recs:
        f = f"/tmp/{name}-{k}.wav"
        bot = rms_db(f, 1.0 + 1.5, 1.0 + 5.0); user = rms_db(f, 1.0 + 6.0, 1.0 + 9.0)
        out[k] = {"bot_db": bot, "user_db": user, "bot_vs_user_db": None if bot is None or user is None else round(bot - user, 1)}
    return out, links

voice_target = sys.argv[1] if len(sys.argv) > 1 else "echo-cancel-sink"
voice_args = ["--media-role", "Voice"] + (["--target", voice_target] if voice_target != "default" else [])
results = {}
results["assistant_voice"], links = scenario("voice", voice_args)
results["other_sound"], _ = scenario("other", ["--media-role", "Notification"])
results["user_after_idle"], _ = scenario("idle", ["--volume", "0"], idle_before=8)
print(json.dumps(results, indent=1))
if os.environ.get("LAB_LINKS"): print(links)
