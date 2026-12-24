# Run by headless.sh inside its container. A connected session must close within a second, however it is closed and
# however long the screen has stood still, and its video can be paused. The viewer is viewer.py.
import glob, json, os, signal, subprocess, sys, threading, time
from session import check, choose_main, compositor, finish, ipc, media_servers, signaling, start, stop, until, worker


class Viewer:
    """viewer.py: what it says goes to the worker, and the other way round."""

    def __init__(self):
        self.packets, self.state = 0, None
        self.process = subprocess.Popen([sys.executable, os.path.dirname(os.path.abspath(__file__)) + "/viewer.py"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        signaling.heard = self.hear
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.process.stdout:
            message = json.loads(line)
            if message["type"] in ("state", "packets"):
                setattr(self, message["type"], message[message["type"]])
            else:
                signaling.say(message)

    def hear(self, message):
        if message["type"] in ("answer", "ice-candidate"):
            self.process.stdin.write(json.dumps(message) + "\n")
            self.process.stdin.flush()

    def vanish(self):
        """Off the network without a goodbye."""
        self.process.send_signal(signal.SIGSTOP)

    def close(self):
        signaling.heard = lambda message: None
        self.process.kill()
        self.process.wait()


def threads(process):
    """Where a stuck worker waits."""
    print(subprocess.run(["gdb", "-p", str(process.pid), "-batch", "-ex", "set pagination off", "-ex", "thread apply all bt 25"],
                         capture_output=True, text=True).stdout[-60000:])


def closes(process, how, what):
    started = time.time()
    how()
    ended = until(lambda: process.poll() is not None, 2.5)
    took = time.time() - started
    if not ended and os.environ.get("VERBOSE"):
        threads(process)
    until(lambda: process.poll() is not None, 8)
    check(ended and took < 1, f"{what}: the worker is gone after {took:.2f} s")


def connected(what, picture=True):
    """A worker with a viewer; `picture`: it must get video by itself."""
    media, viewer = worker(), Viewer()
    until(lambda: viewer.state == "connected" and (viewer.packets > 0 or not picture), 12)
    check(viewer.state == "connected" and (viewer.packets > 0 or not picture), f"{what}: connected" + (", with a picture" if picture else "") + f" ({viewer.state}, {viewer.packets} packets)")
    return media, viewer


def handed_on(process):
    """The worker's connections to other programs that one it starts would hold too, or that one holds now."""
    lines = [line.split() for line in subprocess.run(["ss", "-xpH"], capture_output=True, text=True).stdout.splitlines()]
    peers = {line[5]: line[7] for line in lines}
    own = {line[5] for line in lines if f"pid={process.pid}," in line[-1]}
    outside = {f"socket:[{inode}]" for inode in own if peers[inode] not in own}
    helpers = subprocess.run(["pgrep", "-P", str(process.pid)], capture_output=True, text=True).stdout.split()
    held = {os.readlink(path) for helper in helpers for path in glob.glob(f"/proc/{helper}/fd/*")}
    stay_open = set()
    for path in glob.glob(f"/proc/{process.pid}/fd/*"):
        flags = int(open(path.replace("/fd/", "/fdinfo/")).read().split("flags:")[1].split()[0], 8)
        if not flags & os.O_CLOEXEC:
            stay_open.add(os.readlink(path))
    return sorted(outside & (held | stay_open)), len(outside), len(helpers)


def ends(media, viewer):
    signaling.hang_up()
    until(lambda: media.poll() is not None, 8)
    viewer.close()


moving = lambda: start("bars", "gst-launch-1.0", "-q", "videotestsrc", "pattern=ball", "!", "video/x-raw,width=640,height=360,framerate=30/1", "!", "waylandsink", "sync=true")
choose_main(None)

# 1. A capture that never had a frame: the screen does not move, and this compositor cannot be asked for a repaint.
desk = compositor([("1280x720", "0,0", "normal")], plugins="ipc ipc-rules")
time.sleep(3)
ends(*connected("a still screen without a repaint, the first session", picture=False))
media, viewer = connected("a still screen without a repaint, the second one", picture=False)
time.sleep(2)
closes(media, signaling.hang_up, f"a capture that never had a frame ({viewer.packets} packets)")
viewer.close()
for process in desk:
    stop(process)

# 2. A still screen shows its picture without anything moving.
desk = compositor([("1280x720", "0,0", "normal")])
time.sleep(3)
ends(*connected("a still screen, the first session"))
media, viewer = connected("a still screen, the second session")
kept, connections, helpers = handed_on(media)
check(not kept and helpers and connections, f"none of the {helpers} programs that the worker started holds one of its {connections} connections, the screen capture among them ({kept})")
viewer.vanish()
later = Viewer()
until(lambda: later.packets > 0, 12)
check(later.packets > 0, f"a viewer that takes over on a still screen gets a picture ({later.state}, {later.packets} packets)")
viewer.close()
ends(media, later)

mode = lambda value: ipc("wayfire/set-config-options", {"output:HEADLESS-1/mode": value})
for what, change in (("the screen slept", lambda: (mode("off"), time.sleep(2), mode("1280x720@60000"))), ("the screen's size changed", lambda: mode("1024x768@60000"))):
    media, viewer = connected(f"before {what}")
    change()
    check(until(lambda: media.poll() is not None, 10), f"{what}: the worker ends, so that the next one shows the screen as it is now")
    viewer.close()
    time.sleep(2)
    ends(*connected(f"{what}, and nothing moves"))

# A session that has nothing to say to the portal goes on, though a proxy on the way cuts silent connections.
signaling.patience = 30
media, viewer = connected("behind a proxy that cuts after 30 s of silence")
time.sleep(40)
check(media.poll() is None and viewer.state == "connected", f"after 40 s without a word: the worker and the picture are still there ({media.poll()}, {viewer.state})")
signaling.patience = None
ends(media, viewer)

# 3. The viewer pauses the video: nothing is sent, the connection stays, and resuming shows a still screen at once.
def pauses(paused, viewer, what):
    signaling.say({"type": "stream-pause", "paused": paused})
    answered = until(lambda: (signaling.last("stream-paused") or {}).get("paused") is paused, 5)
    check(answered, f"{what}: answered")
    time.sleep(1)  # what was under way
    before = viewer.packets
    time.sleep(3)
    return viewer.packets - before


media, viewer = connected("before a pause")
check((signaling.last("worker-ready") or {}).get("capabilities", {}).get("streamPause") is True, "the viewer is told that it can pause")
for turn in ("paused", "paused again"):
    sent = pauses(True, viewer, turn)
    check(sent == 0 and viewer.state == "connected", f"{turn}: nothing is sent and the connection stays ({sent} packets, {viewer.state})")
    before = viewer.packets
    pauses(False, viewer, f"{turn}, then resumed")
    check(viewer.packets > before, f"{turn}, then resumed: the still screen shows ({viewer.packets - before} packets)")
ball = moving()
sent = pauses(True, viewer, "paused on a moving screen")
check(sent == 0, f"paused on a moving screen: nothing is sent ({sent} packets)")
sent = pauses(False, viewer, "then resumed")
check(sent > 20, f"then resumed: the screen moves again ({sent} packets in 3 s)")
stop(ball)
pauses(True, viewer, "paused before the end")
closes(media, signaling.hang_up, "a paused session")
viewer.close()

media = worker()
signaling.say({"type": "stream-pause", "paused": True})
viewer = Viewer()
until(lambda: viewer.state == "connected", 12)
time.sleep(2)
check(viewer.state == "connected" and viewer.packets == 0, f"paused before the first offer: connected without a picture ({viewer.state}, {viewer.packets} packets)")
pauses(False, viewer, "then resumed")
check(viewer.packets > 0, f"then resumed: the picture comes ({viewer.packets} packets)")
ends(media, viewer)

# 4. A session with a picture closes at once, however it ends.
for still in (False, True):
    for name, how in (("the viewer's page is gone", lambda process: signaling.hang_up()), ("the service is stopped", lambda process: process.send_signal(signal.SIGTERM))):
        what = f"{'a still screen' if still else 'a changing screen'}, {name}"
        ball = moving()
        media = worker()
        viewer = Viewer()
        until(lambda: viewer.state == "connected" and viewer.packets > 0, 15)
        check(viewer.state == "connected" and viewer.packets > 0, f"{what}: connected, with video ({viewer.state}, {viewer.packets} packets)")
        if still:
            stop(ball)
            time.sleep(4)
        closes(media, lambda: how(media), what)
        viewer.close()
        if not still:
            stop(ball)

# A phone that drops off the network: the connection fails first, and the session is closed some time after.
ball = moving()
for wait in (3, 45):
    media = worker()
    viewer = Viewer()
    until(lambda: viewer.state == "connected" and viewer.packets > 0, 15)
    viewer.vanish()
    time.sleep(wait)
    closes(media, signaling.hang_up, f"the viewer vanished {wait} s ago")
    viewer.close()
stop(ball)

# The media server does not answer: GStreamer waits for it for ever.
media, viewer = connected("before the media server hangs")
for server in media_servers:
    server.send_signal(signal.SIGSTOP)
closes(media, signaling.hang_up, "the media server does not answer")
for server in media_servers:
    server.send_signal(signal.SIGCONT)
viewer.close()

# The sound server hangs from the start: the worker is ready all the same, tells the viewer, and ends for a fresh one.
media_servers[2].send_signal(signal.SIGSTOP)
media = worker()
viewer = Viewer()
check(until(lambda: signaling.last("media-failed"), 20), "sound that cannot start: the viewer is told")
check(until(lambda: media.poll() is not None, 3), f"and the worker ends, with status 76 ({media.poll()})")
media_servers[2].send_signal(signal.SIGCONT)
viewer.close()
if media.poll() is None:
    stop(media)

check(desk[1].poll() is None, "the portal's capture program ran through all of it")
for process in desk:
    stop(process)
finish()
