# Run by headless.sh inside its container. See there.
import importlib.util, os, subprocess, sys, time, types
from session import CLIENT, INPUTD, RUN, check, choose_main, compositor, finish, ipc, shared, signaling, start, stop, until, worker


def picture(path):
    """(width, height, pixel reader) of a PPM."""
    data = open(path, "rb").read()
    _, size, _, pixels = data.split(b"\n", 3)
    width, height = map(int, size.split())
    return width, height, lambda x, y: tuple(pixels[(y * width + x) * 3:(y * width + x) * 3 + 3])


def same_picture(a, b):
    (aw, ah, at), (bw, bh, bt) = picture(a), picture(b)
    if (aw, ah) != (bw, bh):
        return f"{aw}x{ah} against {bw}x{bh}"
    spots = [(int(aw * x / 16), int(ah * y / 16)) for x in range(1, 16) for y in range(1, 16)]
    wrong = sum(any(abs(m - n) > 24 for m, n in zip(at(x, y), bt(x, y))) for x, y in spots)
    return f"{wrong} of {len(spots)} spots differ" if wrong > len(spots) // 10 else None  # one corner of the test picture is snow


# 1. The main monitor is shown and controlled: not the first one, right of a smaller one.
choose_main("HEADLESS-2")
desk = compositor([("1366x768", "0,0", "normal"), ("1920x1080", "1366,0", "normal")])
broker = start("inputd", INPUTD, "test")


media = worker()
check(shared() == "HEADLESS-2", f"the session captures the main monitor (captured {shared()})")
told = (signaling.last("worker-ready") or {}).get("capabilities", {}).get("monitor")
check(told == "HEADLESS-2", f"the viewer is told its name (told {told})")

# 2. Another monitor is plugged in and unplugged: nothing changes.
extra = ipc("wayfire/create-headless-output", {"width": 1280, "height": 720})["output"]["name"]
time.sleep(1)
ipc("wayfire/destroy-headless-output", {"output": extra})
time.sleep(2)
check(media.poll() is None and not signaling.last("monitor-changed"), "plugging and unplugging another monitor changes nothing")

# 3. The shown monitor is unplugged: the viewer is told, and the next worker shows the main one by then.
choose_main(None)
stop(media)
second = ipc("wayfire/create-headless-output", {"width": 1280, "height": 720})["output"]["name"]
choose_main(second)
media = worker()
check(shared() == second, f"a session shows the monitor chosen as main now (captured {shared()})")
ipc("wayfire/destroy-headless-output", {"output": second})
ended = until(lambda: media.poll() is not None, 8)
notice = signaling.last("monitor-changed")
check(bool(notice) and notice["monitor"] == second and notice["reason"] == "unplugged", f"unplugging the shown monitor is told to the viewer (told {notice})")
check(ended, "and the worker ends instead of repeating its last frame")
if not ended:
    stop(media)
media = worker()
check(shared() == "HEADLESS-1", f"the next worker shows the new main monitor (captured {shared()})")
check(broker.poll() is None, "the input broker is still running")
stop(media)
stop(broker)
for process in desk:
    stop(process)

# 4. A rotated monitor is upright in the stream: the same picture as a screenshot of it, for each rotation.
spec = importlib.util.spec_from_file_location("media_worker", CLIENT + "/remote-sessiond/media_worker.py")
sys.modules["websockets"] = types.ModuleType("websockets")  # not used here
media_worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(media_worker)
source = open(CLIENT + "/appmage-streamd/src/source/monitors.rs").read()
filters = dict(line.strip().rstrip(",").replace('"', "").split(" => ") for line in source[source.index("pub fn upright_filter"):].split("}")[0].splitlines()
               if "videoflip" in line)
choose_main(None)
for turned in ("normal", "90", "180", "270", "flipped", "flipped-90", "flipped-180", "flipped-270"):
    desk = compositor([("1280x720", "0,0", turned)])
    # A picture with no symmetry, over the whole monitor.
    bars = start("bars", "gst-launch-1.0", "-q", "videotestsrc", "pattern=smpte", "!", "video/x-raw,width=640,height=360,framerate=10/1",
                 "!", "waylandsink", "fullscreen=true", "sync=false")
    until(lambda: any(v.get("mapped") and v.get("fullscreen") for v in ipc("window-rules/list-views")), 10)
    time.sleep(1.5)
    subprocess.run(["grim", "-t", "ppm", "-o", "HEADLESS-1", RUN + "/screen.ppm"], check=True)
    portal = media_worker.PortalScreenCast()
    session, fd, node = portal.create_stream()
    flip = filters.get(turned, "").split()
    result = subprocess.run(["gst-launch-1.0", "-q", "appmagepipewiresrc", f"fd={fd}", f"node-id={node}", "!", "identity", "eos-after=4", *flip,
                             "!", "videoconvert", "!", "video/x-raw,format=RGB", "!", "pnmenc", "!", "multifilesink", f"location={RUN}/stream.ppm"],
                            pass_fds=(fd,), timeout=30, capture_output=True, text=True)
    os.close(fd)
    portal.close_session(session)
    wrong = same_picture(RUN + "/screen.ppm", RUN + "/stream.ppm") if os.path.exists(RUN + "/stream.ppm") else f"no frame: {result.stderr[-300:]}"
    check(not wrong, f"a monitor turned '{turned}' is upright in the stream" + (f": {wrong}" if wrong else ""))
    if os.path.exists(RUN + "/stream.ppm"):
        os.unlink(RUN + "/stream.ppm")
    stop(bars)
    for process in desk:
        stop(process)

finish()
