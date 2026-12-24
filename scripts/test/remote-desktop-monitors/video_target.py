# Run by headless.sh. A program that reads video gets the screen or the camera it asked for, or none (60-appmage-camera-target.conf).
# The readers with our own element allow PipeWire to move them, as the capture of a shared session does: such a stream is
# the one WirePlumber marks "follow the default source" when it asked for the source that is the default.
import importlib.util, json, os, socket, subprocess, sys, time, types
from session import CLIENT, RUN, check, choose_main, compositor, finish, person, start, stop, until

spec = importlib.util.spec_from_file_location("media_worker", CLIENT + "/remote-sessiond/media_worker.py")
sys.modules["websockets"] = types.ModuleType("websockets")  # not used here
media_worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media_worker)
SCREEN = "xdg-desktop-portal-wlr"


def graph():
    """({node id: properties}, [(from, to)]) of everything that carries video."""
    found = json.loads(subprocess.run(["pw-dump"], capture_output=True, text=True).stdout or "[]")
    nodes = {o["id"]: o["info"]["props"] for o in found if o["type"].endswith(":Node") and "Video" in str(o["info"]["props"].get("media.class"))}
    return nodes, [(o["info"]["output-node-id"], o["info"]["input-node-id"]) for o in found if o["type"].endswith(":Link")]


def node(name):
    return next((i for i, props in graph()[0].items() if props.get("node.name") == name), None)


def sources():
    """The names of the sources that are linked to a reader now."""
    nodes, links = graph()
    return sorted({nodes[a].get("node.name", "?") for a, b in links if a in nodes and b in nodes})


def sources_during(seconds):
    seen, end = set(), time.time() + seconds
    while time.time() < end:
        seen.update(sources())
        time.sleep(0.1)
    return sorted(seen)


def camera(name):
    process = start(name, "gst-launch-1.0", "-q", "videotestsrc", "is-live=true", "!", "video/x-raw,format=BGRx,width=640,height=360,framerate=30/1", "!",
                    "pipewiresink", "mode=provide", "sync=false", f"stream-properties=p,media.class=Video/Source,media.role=Camera,node.name={name}")
    if not until(lambda: node(name), 10):  # or "gets no other source" would pass without one
        raise SystemExit(f"FAIL the source {name} is not there: " + open(f"{RUN}/{name}.log").read()[-500:])
    time.sleep(0.5)
    return process


class Reader:
    """A program that reads video, and how many pictures it has got."""

    def __init__(self, name, *source, pass_fds=()):
        self.log = f"{RUN}/{name}.log"
        self.process = subprocess.Popen(["gst-launch-1.0", "-v", *source, "!", "fakesink", "silent=false", "sync=false"],
                                        pass_fds=pass_fds, stdout=open(self.log, "w"), stderr=subprocess.STDOUT)
        time.sleep(3)

    def pictures(self):
        return open(self.log).read().count("chain")

    def goes_on(self):
        """Our element repeats its last picture, so new pictures alone don't tell that it is linked."""
        before = self.pictures()
        time.sleep(1)
        if self.process.poll() is None and self.pictures() > before:
            return True
        print("  " + "  ".join(line for line in open(self.log) if "chain" not in line)[-1500:])
        return False

    def close(self):
        self.process.kill()
        self.process.wait()


def reader_that_may_move(name, target):
    direct = socket.socket(socket.AF_UNIX)
    direct.connect(RUN + "/pipewire-0")
    with direct:
        return Reader(name, "appmagepipewiresrc", f"fd={direct.fileno()}", f"node-id={target}", pass_fds=(direct.fileno(),))


def screen_capture():
    """The desktop's own capture backend may still be starting; the portal then turns the question down."""
    for _ in range(10):
        try:
            return portal.create_stream()
        except RuntimeError as error:
            print(f"  asking again: {error}")
            time.sleep(1)
    raise SystemExit("FAIL the portal gives no screen capture")


# 1. A screen capture through the portal, while the screen is the only source, so the default one.
choose_main("HEADLESS-1")
desk = compositor([("1280x720", "0,0", "normal")])
start("bars", "gst-launch-1.0", "-q", "videotestsrc", "pattern=ball", "!", "video/x-raw,width=320,height=240,framerate=30/1", "!", "waylandsink", "sync=true")
person.says = lambda question: {"t": "allow", "monitor": "HEADLESS-1"}
portal = media_worker.PortalScreenCast()
session, fd, target = screen_capture()
capture = Reader("capture", "appmagepipewiresrc", f"fd={fd}", f"node-id={target}", pass_fds=(fd,))
check(capture.goes_on() and sources() == [SCREEN], f"a screen capture goes on ({capture.pictures()} pictures, linked to {sources()})")

# 2. The screen's source goes away under a capture while another source is there: by the portal, and by a reader without it.
own = camera("own-camera")
check(capture.goes_on() and sources() == [SCREEN], f"and goes on when another source appears (linked to {sources()})")
portal.close_session(session)
gone = until(lambda: node(SCREEN) is None, 10)
seen = sources_during(4)
check(gone and not seen, f"a capture whose source has gone gets no other one (through the portal; linked to {seen})")
capture.close()
os.close(fd)
screen = camera("a-screen")
capture = reader_that_may_move("capture-direct", node("a-screen"))
check(capture.goes_on() and sources() == ["a-screen"], f"a reader without the portal goes on (linked to {sources()})")
stop(screen)
until(lambda: node("a-screen") is None, 5)
seen = sources_during(4)
check(not seen, f"and gets no other source either when its own has gone (linked to {seen})")
capture.close()

# 3. The default camera, asked for by name and without one.
reader = reader_that_may_move("reader", node("own-camera"))
check(reader.goes_on() and sources() == ["own-camera"], f"a named camera that is the default one goes on (linked to {sources()})")
reader.close()
reader = Reader("no-name", "pipewiresrc", "!", "video/x-raw")
check(reader.goes_on() and sources() == ["own-camera"], f"a program that names no camera gets the default one (linked to {sources()})")
second = camera("second-camera")
check(reader.goes_on() and len(sources()) == 1, f"and keeps its picture when a second camera appears (linked to {sources()})")
reader.close()
reader = Reader("no-name-2", "pipewiresrc", "!", "video/x-raw")
check(reader.goes_on() and len(sources()) == 1, f"with two cameras it gets one of them (linked to {sources()})")
reader.close()

# 4. A camera that goes away while another one is there, and one that is asked for afterwards.
reader = reader_that_may_move("second", node("second-camera"))
check(reader.goes_on() and sources() == ["second-camera"], f"a camera that was named is the one that is read (linked to {sources()})")
stop(second)
until(lambda: node("second-camera") is None, 5)
seen = sources_during(4)
check(not seen, f"when it goes away its reader doesn't get the other one (linked to {seen})")
reader.close()
reader = Reader("late", "pipewiresrc", "target-object=second-camera", "!", "video/x-raw")
check(reader.pictures() == 0, f"a camera that has gone answers nobody ({reader.pictures()} pictures)")
reader.close()
stop(own)
finish()
