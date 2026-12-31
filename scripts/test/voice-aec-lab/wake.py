#!/usr/bin/env python3
"""Inside the lab: does the computer's own sound wake it, and can a person still?

Runs the real wake word server against the lab speaker and microphone. /clips/phrase holds the wake
phrase in different voices (16-bit WAV), /clips/talk any other speech. "speaker" plays on the default
output (the room carries it into the microphone), "person" speaks into the microphone itself.
Prints one JSON object and exits 1 when the speaker woke it.
"""
import glob, json, os, random, socket, subprocess, sys, threading, time, wave
ENV = dict(os.environ, XDG_RUNTIME_DIR="/tmp/xdg", APPMAGE_WAKEWORD_TFLITE="/wake/libtensorflowlite_c.so",
           APPMAGE_WAKEWORD_MWW_DIR="/wake/models/wakeword-mww")
TICKS = os.sysconf("SC_CLK_TCK")
def sh(*a): return subprocess.run(a, env=ENV, capture_output=True, text=True)
def bg(*a, **k): return subprocess.Popen(a, env=ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **k)

sh("pw-link", "lab-room-out:output_MONO", "lab-mic:input_MONO")
# A real microphone is never digitally silent, and the detector's noise estimate depends on that.
sh("sox", "-n", "-r", "48000", "-c", "1", "/tmp/room.wav", "synth", "1800", "pinknoise", "gain", "-52")
bg("pw-play", "-P", "{ node.name = lab-room-noise node.autoconnect = false }", "/tmp/room.wav")
for _ in range(100):
    if any(sh("pw-link", f"lab-room-noise:output_{c}", "lab-mic:input_MONO").returncode == 0 for c in ("MONO", "FC")): break
    time.sleep(0.02)
server = subprocess.Popen(["/wake/appmage-wakeword-server"], env=ENV, stdout=open("/tmp/wake.log", "w"), stderr=subprocess.STDOUT)
for _ in range(50):
    if os.path.exists("/tmp/xdg/appmage-wakeword.sock"): break
    time.sleep(0.1)
sock = socket.socket(socket.AF_UNIX); sock.connect("/tmp/xdg/appmage-wakeword.sock")
sock.sendall(b'{"type":"config","enabled":true}\n')
wakes = []
def read():
    for line in sock.makefile():
        if '"activationId"' in line or '"activation_id"' in line: wakes.append(time.time())
threading.Thread(target=read, daemon=True).start()
time.sleep(4)

def seconds(path):
    with wave.open(path) as w: return w.getnframes() / w.getframerate()
phrases = sorted(glob.glob("/clips/phrase/*.wav"))
talk = sorted(glob.glob("/clips/talk/*.wav")); random.seed(1); random.shuffle(talk)

def speaker(path, volume): return bg("pw-play", "--volume", str(volume), path)
def person(path):
    p = bg("pw-play", "-P", "{ node.name = lab-user node.autoconnect = false }", path)
    for _ in range(100):
        if any(sh("pw-link", f"lab-user:output_{c}", "lab-mic:input_MONO").returncode == 0 for c in ("MONO", "FC")): break
        time.sleep(0.02)
    return p

def woke_during(action, tail=2.0):
    """Whether it woke between the start of the action and `tail` seconds after its end."""
    start = time.time(); action(); time.sleep(tail)
    return any(start <= t <= time.time() for t in wakes)

def from_speaker(volume):
    return sum(woke_during(lambda: speaker(p, volume).wait()) for p in phrases)

def joined(paths, out):
    subprocess.run(["sox", *paths, "-r", "48000", "-c", "1", out], check=True); return out
sh("sox", "-n", "-r", "48000", "-c", "1", "/tmp/music.wav", "synth", "200", "pluck", "A2", "pluck", "E3", "pluck", "C#4",
   "tremolo", "2", "80", "gain", "-n", "-8")
sounds = {"music": "/tmp/music.wav", "talking": joined(talk[:120], "/tmp/talking.wav")}

def person_over(background, volume):
    """The person says each phrase while `background` plays at `volume`."""
    bed = None; count = 0
    for p in phrases:
        if background and (bed is None or bed.poll() is not None):
            bed = speaker(background, volume); time.sleep(3)
        count += woke_during(lambda: person(p).wait())
    if bed: bed.terminate(); bed.wait()
    time.sleep(5)
    return count

def just_after_a_sound_starts(volume):
    """The person starts 0-0.3 s after a sound does: the moment the microphone moves."""
    count = 0
    for i, p in enumerate(phrases):
        time.sleep(4)  # past the hold, so the next sound switches again
        bed = speaker(sounds["music"], volume); time.sleep((i % 4) * 0.1)
        count += woke_during(lambda: person(p).wait())
        bed.terminate(); bed.wait()
    return count

def cpu(pid):
    f = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
    return (int(f[11]) + int(f[12])) / TICKS
def pids():
    found = {"wakeword": server.pid}
    for name in ("pipewire", "pipewire-pulse", "pactl"):
        out = sh("pgrep", "-x", name).stdout.split()
        if out: found[name] = int(out[0])
    return found
def cpu_share(span=30):
    before = {k: cpu(v) for k, v in pids().items()}; time.sleep(span)
    return {k: round(100 * (cpu(v) - before.get(k, 0)) / span, 2) for k, v in pids().items()}

n = len(phrases)
class Results(dict):
    def __setitem__(self, key, value): super().__setitem__(key, value); print(f"# {key}: {value}", flush=True)
r = Results()
r["phrases"] = n
time.sleep(5); r["cpu_percent_quiet"] = cpu_share()
bed = speaker(sounds["music"], 0.5); time.sleep(5); r["cpu_percent_playing"] = cpu_share(); bed.terminate(); bed.wait()
time.sleep(5)
r["person_in_quiet"] = person_over(None, 0)
r["speaker_full"] = from_speaker(1.0)
r["speaker_normal"] = from_speaker(0.4)
for name, path in sounds.items():
    for volume in (0.3, 0.6, 1.0):
        r[f"person_over_{name}_{volume}"] = person_over(path, volume)
r["person_as_sound_starts"] = just_after_a_sound_starts(0.6)
r["source_switches"] = open("/tmp/wake.log").read().count("wake.capture.source")
server.terminate()
print(json.dumps(r, indent=1))
sys.exit(1 if r["speaker_full"] or r["speaker_normal"] else 0)
