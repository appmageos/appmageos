# Run by inside.sh in the builder. See headless.sh.
import atexit, glob, json, os, pathlib, socket, struct, subprocess, sys, tempfile, time

sys.path.insert(0, "/workspace/mkosi.extra/usr/lib/appmage")
import appmage_keyboard

RUN = tempfile.mkdtemp()
os.chmod(RUN, 0o700)
os.environ["XDG_RUNTIME_DIR"] = RUN
INI = pathlib.Path(RUN, "wayfire.ini")
KEY_A, KEY_Q, KEY_SPACE, KEY_LEFTMETA, KEY_LEFTALT, KEY_LEFTSHIFT = 30, 16, 57, 125, 56, 42
failures, finished = 0, False


def check(ok, what, *seen):
    global failures
    print(("PASS " if ok else "FAIL ") + what + ("" if ok else f"  {seen}"), flush=True)
    failures += 0 if ok else 1


def until(test, seconds=5):
    end = time.time() + seconds
    while time.time() < end:
        if test():
            return True
        time.sleep(0.05)
    return False


def send(connection, method, data):
    request = json.dumps({"method": method, "data": data}).encode()
    connection.sendall(struct.pack("<I", len(request)) + request)


def receive(connection):
    size, body = struct.unpack("<I", connection.recv(4, socket.MSG_WAITALL))[0], b""
    while len(body) < size:
        body += connection.recv(size - len(body))
    return json.loads(body)


def connect():
    connection = socket.socket(socket.AF_UNIX)
    connection.settimeout(5)
    connection.connect(glob.glob(RUN + "/wayfire-*.socket")[0])
    return connection


def call(method, **data):
    with connect() as connection:
        send(connection, method, data)
        return receive(connection)


def write(layouts, extra="", key=""):
    """The person's file, with [input] as the shared helper writes it."""
    base = "[core]\nplugins = ipc appmage-remote test-keyboards\nxwayland = false\n\n[input]\n" + extra + "\n"
    INI.write_text(appmage_keyboard.with_layouts(base, layouts, appmage_keyboard.switch_options("", layouts, key)))


def press(name, *codes):
    for code in codes:
        call("test/key", name=name, code=code, down=True)
    for code in reversed(codes):
        call("test/key", name=name, code=code, down=False)
    time.sleep(0.1)


def state():
    answer = call("appmage/keyboard-state")
    return [entry["name"] for entry in answer["layouts"]], answer["index"]


def typed(code=KEY_A):
    return {name: value for name, value in call("test/typed", code=code).items() if ":" not in name}


write([("us", ""), ("in", "tam")])
log = open(RUN + "/wayfire.log", "w")
wayfire = subprocess.Popen(["wayfire", "-c", str(INI)], stdout=log, stderr=subprocess.STDOUT)


@atexit.register
def end():
    wayfire.kill()
    if failures or not finished or os.environ.get("VERBOSE"):
        print("".join(open(RUN + "/wayfire.log").readlines()[-40:]))


if not until(lambda: glob.glob(RUN + "/wayfire-*.socket"), 20):
    sys.exit("Wayfire did not start")
time.sleep(0.5)
call("test/plug", name="laptop")
call("test/plug", name="power-button")
until(lambda: len(state()[0]) == 2)
events = connect()
send(events, "appmage/subscribe", {})
receive(events)


def layout_event():
    while True:
        event = receive(events)
        if event.get("event") == "appmage/keyboard-layout#":
            return event


names, index = state()
check(names[0] == "English (US)" and "Tamil" in names[1] and index == 0, "the layouts and the active one are known", names, index)
check([entry["latin"] for entry in call("appmage/keyboard-state")["layouts"]] == [True, False], "which layout types a-z")
check(set(typed().values()) == {"a"}, "every keyboard starts with the first layout", typed())

press("laptop", KEY_LEFTMETA, KEY_SPACE)
check(state()[1] == 1, "Super+Space goes to the next layout", state())
check(layout_event()["index"] == 1, "and says so to the panel")
check(len(set(typed().values())) == 1 and typed()["laptop"] not in ("a", ""), "every keyboard types Tamil", typed())
call("test/plug", name="usb")
time.sleep(0.3)
check(state()[1] == 1 and typed()["usb"] == typed()["laptop"], "a keyboard plugged in now types Tamil too", state(), typed())

write([("us", ""), ("in", "tam")], "cursor_size = 32\n")
time.sleep(1)
check(state()[1] == 1 and typed()["laptop"] != "a", "another setting saved: the layout stays", state(), typed())
write([("ru", ""), ("us", ""), ("in", "tam")])
check(until(lambda: len(state()[0]) == 3), "a layout is added without a new login", state())
check(state()[1] == 2, "and the active one stays active in its new place", state())

answer = call("appmage/set-keyboard-layout", latin=True)
check(answer.get("index") == 1 and set(typed().values()) == {"a"}, "a click can go to the layout with a-z", answer, typed())
answer = call("appmage/set-keyboard-layout", next=True)
check(answer.get("index") == 2, "a click goes to the next one", answer)
check(call("appmage/set-keyboard-layout", index=0).get("index") == 0 and typed()["power-button"] == "ф", "and to a chosen one, on every keyboard", typed())
check("error" in call("appmage/set-keyboard-layout", index=9), "a layout that is not there is refused")
press("usb", KEY_A)
check(state()[1] == 0, "typing on another keyboard changes nothing", state())

remote = subprocess.Popen([os.environ["KEYBOARD"], "us", "", ""], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                          env={**os.environ, "WAYLAND_DISPLAY": next(os.path.basename(path) for path in glob.glob(RUN + "/wayland-*") if not path.endswith(".lock"))})
remote.stdout.readline()
for command in (f"down {KEY_A}", f"up {KEY_A}", "layout 0"):
    remote.stdin.write(command + "\n")
    remote.stdin.flush()
    remote.stdout.readline()
check(call("appmage/set-keyboard-layout", index=2).get("index") == 2 and state()[1] == 2, "remote control changes nobody's layout", state())
remote.kill()

write([("us", ""), ("ru", "")], key="alt-shift")
until(lambda: len(state()[0]) == 2)
check(state()[1] == 0, "the active layout was removed: the first one is active", state())
press("laptop", KEY_LEFTALT, KEY_LEFTSHIFT)
check(state()[1] == 1, "another switch key works at once", state())

call("test/unplug", name="usb")
write([("fr", ""), ("ara", "")])
until(lambda: state()[0][0].startswith("French"))
answer = call("appmage/keyboard-state")
check(answer["latinKeys"].get("KeyQ") == "a" and answer["latinKeys"].get("KeyA") == "q" and "KeyE" not in answer["latinKeys"], "where the letters of a French keyboard are", answer["latinKeys"])
check([answer["latinKeys"].get(key) for key in ("Semicolon", "KeyM", "BracketLeft", "Backslash")] == ["m", ",", "^", "*"], "and what is on its sign keys", answer["latinKeys"])
write([("de", "")])
until(lambda: state()[0][0].startswith("German"))
answer = call("appmage/keyboard-state")["latinKeys"]
check([answer.get(key) for key in ("KeyY", "KeyZ", "Semicolon", "Quote", "Minus", "Equal", "IntlBackslash")] == ["z", "y", "ö", "ä", "ß", "´", None], "the same of a German one", answer)

# The login screen: no file of its own.
check(call("appmage/keyboard-configure", layout="us,gr", variant=",", options="grp:win_space_toggle").get("result") == "ok", "the login screen can take other layouts")
check(until(lambda: state()[0] == ["English (US)", "Greek"]), "and has them at once", state())
check("error" in call("appmage/keyboard-configure", layout="us,nothing", variant="", options="") and state()[0] == ["English (US)", "Greek"], "one that does not exist is refused", state())
check(wayfire.poll() is None, "Wayfire is still running")
finished = True
sys.exit(1 if failures else 0)
