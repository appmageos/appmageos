"""Offline voice lab. Measure playback on the virtual speaker only."""
import array
import json
import math
import os
import signal
import subprocess as sp
import sys
import tempfile
import time
from contextlib import ExitStack

MARKER = ["setpriv", "--pdeathsig", "KILL", "--", "pw-cat", "--playback", "--raw", "--target=0",
          "--media-role", "Voice", "-P", "node.name=appmage-voice-duck node.passive=true node.hidden=true", "-"]


def run(*args):
    return sp.check_output(args, timeout=3, stderr=sp.DEVNULL)


def node(name):
    for item in json.loads(run("pw-dump")):
        if item["type"].endswith(":Node") and item["info"]["props"].get("node.name") == name:
            return str(item["id"]), item["info"]["params"]["Props"][0]
    raise AssertionError(name)


def stop(child):
    child.kill()
    child.wait(timeout=2)


def start(*args, stdin=sp.DEVNULL):
    child = sp.Popen(args, stdin=stdin, stderr=sp.DEVNULL)
    cleanup.callback(stop, child)
    return child


def play(name, role, source=sp.DEVNULL):
    return start("pw-cat", "-p", "--raw", "--rate", "48000", "--channels", "2", "--format", "s16",
                 "--media-role", role, "-P", "node.name=" + name + " application.name=" + name, "-", stdin=source)


def level():
    with tempfile.TemporaryFile() as out:
        recorder = sp.Popen(["pw-cat", "-r", "--raw", "--target=lab-speaker", "-P", "stream.capture.sink=true",
                             "--rate", "48000", "--channels", "2", "--format", "s16", "-"],
                            stdout=out, stderr=sp.DEVNULL)
        time.sleep(.6)
        stop(recorder)
        assert out.tell() >= 38400, out.tell()
        out.seek(-38400, 2)
        samples = array.array("h", out.read())
        return math.sqrt(sum(v*v for v in samples) / len(samples))


def check(expected):
    measured = level() / baseline
    sys.stdout.write(f"expected {expected:.3f} measured {measured:.3f}\n")
    assert abs(measured - expected) < .02, (expected, measured)


with ExitStack() as cleanup:
    tone = cleanup.enter_context(tempfile.TemporaryFile())
    cycle = array.array("h", [round(12000 * math.sin(i * math.pi / 24)) for i in range(48) for _ in range(2)])
    tone.write(cycle.tobytes() * 20000)
    tone.seek(0)
    play("lab-song", "Music", tone)
    time.sleep(.3)
    song, _ = node("lab-song")
    baseline = level()
    assert baseline > 100
    marker = start(*MARKER)
    time.sleep(.2)
    marker_id, _ = node("appmage-voice-duck")
    for item in json.loads(run("pw-dump")):
        if item["type"].endswith(":Link"):
            assert int(marker_id) not in (item["info"]["input-node-id"], item["info"]["output-node-id"])
    check(.25)
    run("wpctl", "set-volume", song, "0.8")
    check(.8**3 * .25)
    run("wpctl", "set-mute", song, "1")
    check(0)
    run("wpctl", "set-mute", song, "0")
    check(.8**3 * .25)
    silence = cleanup.enter_context(open("/dev/zero", "rb"))
    for name, role in [("film", "Movie"), ("call", "Communication"), ("reply", "Voice"),
                       ("appmage-media-playback", "Music")]:
        play(name, role, silence)
    time.sleep(.4)
    for name in ["film", "call", "reply", "appmage-media-playback"]:
        _, props = node(name)
        expected = .25 * props["channelVolumes"][0] if name == "film" else 1
        assert math.isclose(props["softVolumes"][0], expected, abs_tol=.001), name
    # A second session loses its owner without a graceful stop.
    owner = os.fork()
    if owner == 0:
        try:
            sp.Popen(MARKER, stdin=sp.DEVNULL, stderr=sp.DEVNULL)
            time.sleep(5)
        finally:
            os._exit(0)
    try:
        time.sleep(.3)
        stop(marker)
        check(.8**3 * .25)
    finally:
        os.kill(owner, signal.SIGKILL)
        os.waitpid(owner, 0)
    time.sleep(.15)
    check(.8**3)
    run("wpctl", "set-volume", song, "0.7")
    check(.7**3)
