#!/usr/bin/env python3
"""Inside the lab: playback never depends on a microphone, and no microphone runs unless something records.

Prints one line per check and exits 1 when one fails. The microphone counts as running when its
node is in the state "running" (on real hardware: /proc/asound/card*/pcm*c/sub0/status).
The microphone without data ("dead-mic") is a source with its own clock whose process is stopped:
it is started and linked like any other, and then never delivers a cycle.
"""
import json, os, signal, subprocess, sys, time

ENV = dict(os.environ, XDG_RUNTIME_DIR="/tmp/xdg")
failed = []

def sh(*a, timeout=20):
    return subprocess.run(a, env=ENV, capture_output=True, text=True, timeout=timeout)
def bg(*a):
    return subprocess.Popen(a, env=ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def check(name, ok, detail=""):
    print(f"{'ok  ' if ok else 'FAIL'} {name}{f' ({detail})' if detail else ''}", flush=True)
    if not ok: failed.append(name)

def graph():
    objs = json.loads(sh("pw-dump").stdout)
    nodes = {o["id"]: o["info"] for o in objs if o.get("type") == "PipeWire:Interface:Node" and o.get("info")}
    links = [o["info"] for o in objs if o.get("type") == "PipeWire:Interface:Link" and o.get("info")]
    name = lambda i: nodes.get(i, {}).get("props", {}).get("node.name")
    return ({name(i): n["state"] for i, n in nodes.items()},
            {(name(l["output-node-id"]), name(l["input-node-id"])) for l in links})
def state(node): return graph()[0].get(node)
def until(test, seconds=6):
    end = time.time() + seconds
    while time.time() < end:
        if test(): return True
        time.sleep(0.1)
    return False

def record(target="echo-cancel-source", path="/tmp/rec.wav"):
    return bg("pw-record", "--rate", "16000", "--channels", "1", "--format", "s16", "--target", target, path)
def play_time(limit=12):
    """Seconds that a 3 s sound takes; None when it did not end."""
    start = time.time()
    try: sh("pw-play", "/tmp/tone.wav", timeout=limit)
    except subprocess.TimeoutExpired: return None
    return round(time.time() - start, 1)
def plays(seconds): return seconds is not None and seconds < 4.5
def grows(path, seconds=1.5):
    before = os.path.getsize(path); time.sleep(seconds); return os.path.getsize(path) > before + 16000

sh("sox", "-n", "-r", "48000", "-c", "2", "/tmp/tone.wav", "synth", "3", "sine", "440", "gain", "-12")
until(lambda: state("echo-cancel-source") is not None); time.sleep(1)

# 1. Only playback.
player = bg("pw-play", "/tmp/tone.wav"); seen = set()
while player.poll() is None:
    states, _ = graph(); seen.add(states.get("lab-mic"))
    if states.get("lab-speaker") == "running": seen.add("speaker ran")
    time.sleep(0.1)
check("while a sound plays, the speaker runs", "speaker ran" in seen)
check("while a sound plays and nothing records, the microphone does not run", "running" not in seen)

# 2. Recording takes the microphone, and its end releases it, however it ends.
for how in ("terminate", "kill"):
    r = record()
    check(f"recording runs the microphone ({how})", until(lambda: state("lab-mic") == "running"))
    getattr(r, how)(); r.wait()
    check(f"the microphone is released after the recording ends ({how})", until(lambda: state("lab-mic") != "running"))

# 3. A sound that starts and stops during a call: the recording goes on, and its end in the
#    middle of a sound does not disturb the sound.
r = record(); until(lambda: state("lab-mic") == "running")
check("a sound during a call plays at its normal speed", plays(took := play_time()), f"{took} s")
check("the call still gets its microphone afterwards", state("lab-mic") == "running" and grows("/tmp/rec.wav"))
player, start = bg("pw-play", "/tmp/tone.wav"), time.time(); time.sleep(1); r.terminate(); r.wait()
check("the microphone is released while the sound goes on",
      until(lambda: state("lab-mic") != "running", 1.8) and player.poll() is None)
try: player.wait(8); took = round(time.time() - start, 1)
except subprocess.TimeoutExpired: player.kill(); took = None
check("the sound ends normally after the call was stopped", plays(took), f"{took} s")

# 4. The microphone is unplugged while in use, and another one is there.
sh("pw-cli", "create-node", "adapter", '{ factory.name=support.null-audio-sink node.name=lab-mic-2 '
   'media.class=Audio/Source/Virtual audio.position=[MONO] audio.rate=48000 object.linger=true priority.session=1500 }')
r = record(); until(lambda: state("lab-mic") == "running")
player, start = bg("pw-play", "/tmp/tone.wav"), time.time(); time.sleep(0.7)
sh("pw-cli", "destroy", "lab-mic")
check("unplugged in use: the canceller moves to the other microphone",
      until(lambda: ("lab-mic-2", "echo-cancel-capture") in graph()[1]))
try: player.wait(8); took = round(time.time() - start, 1)
except subprocess.TimeoutExpired: player.kill(); took = None
check("unplugged in use: the sound goes on", plays(took), f"{took} s")
check("unplugged in use: the recording goes on", grows("/tmp/rec.wav"))
sh("pw-cli", "destroy", "lab-mic-2"); time.sleep(1)
check("no microphone left: sounds still play", plays(took := play_time()), f"{took} s")
r.terminate(); r.wait()

# 5. A microphone that gives no data.
with open("/tmp/dead.conf", "w") as f: f.write("""
context.spa-libs = { audio.convert.* = audioconvert/libspa-audioconvert support.* = support/libspa-support }
context.modules = [
  { name = libpipewire-module-protocol-native } { name = libpipewire-module-client-node } { name = libpipewire-module-adapter }
  { name = libpipewire-module-pipe-tunnel
    args = { tunnel.mode = source pipe.filename = "/tmp/dead.pipe" audio.format = S16LE audio.rate = 48000 audio.channels = 1
             audio.position = [ MONO ]
             stream.props = { node.name = dead-mic media.class = Audio/Source priority.session = 2009 priority.driver = 2009 } } } ]
""")
dead = subprocess.Popen(["pipewire", "-c", "/tmp/dead.conf"], env=ENV, stdout=subprocess.DEVNULL, stderr=open("/tmp/dead.log", "w"))
check("(lab) the microphone without data exists", until(lambda: state("dead-mic") is not None), open("/tmp/dead.log").read()[-300:])
time.sleep(1.5); play_time(); os.kill(dead.pid, signal.SIGSTOP)
check("a microphone without data: sounds play", plays(took := play_time()), f"{took} s")
os.kill(dead.pid, signal.SIGCONT); time.sleep(0.5)
r = record(); until(lambda: state("dead-mic") == "running"); time.sleep(0.5)
check("(lab) it is the microphone in use", ("dead-mic", "echo-cancel-capture") in graph()[1])
os.kill(dead.pid, signal.SIGSTOP)
check("a microphone without data, while something records: sounds play", plays(took := play_time()), f"{took} s")
r.kill(); dead.kill()

print("all checks passed" if not failed else f"{len(failed)} failed")
sys.exit(1 if failed else 0)
