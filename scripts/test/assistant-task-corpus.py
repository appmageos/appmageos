#!/usr/bin/env python3
"""TASK-640: run the task corpus through the real voice turn path and check the real OS state.

Runs in the guest as root:
    python3 assistant-task-corpus.py <corpus.json> <uid> [<backendId>,<model>,<thinking>] [case-id-prefix]
    python3 assistant-task-corpus.py --validate <corpus.json>...   (on the host: cases well formed, names in the catalogue)

For each case: snapshot the state the corpus touches, apply the case's setup, say the request on
its own thread, approve what a done-task asks (decline for asks-tasks), then check the OS state. A case the Assistant hands to a
background agent is checked again until it passes or 90 s pass, so delegated work counts with its
true end-to-end time. A reply that claims success while the check fails is a false claim.
Everything a case changed is restored afterwards, whatever ends it.

A corpus with "personsAccount": true runs in the account of somebody who uses it, so it is held to more:
no question is ever answered with yes, and the run doesn't start where a saved permission would answer
one; it closes only windows it opened, makes only folders that weren't there, stops when somebody else
signs in, a tested app is open or somebody uses mouse or keyboard, and ends at the limits the corpus names.
What could not be put back stays on record, ends the run and is named; the next start tries it again first.
"""
import atexit, datetime, io, json, math, os, pwd, re, select, signal, struct, subprocess, sys, tempfile, time, wave

UID = None
DATA_HOME = None
HOME = ""
# "$THREAD" in a case's params is the conversation the case talks in (its model and thinking
# level are read and set by thread id: "use the faster model for this chat").
THREAD = ""
MEDIA_STATUS = ("const r = await window.__appmageUiController.executeSemantic({ kind: 'command', id: 'app.state.read', value: { id: 'playback.state' } });"
                " return { status: r?.result?.value?.status };")

# Pacing under the account's per-minute limits (2026-12-06, owner: Gemini only, kept under its
# per-minute limits): at most CORPUS_TURNS_PER_MINUTE user turns a minute (each turn makes a
# few model calls), and a short gap after a case that hit a per-minute 429.
TURNS_PER_MINUTE = int(os.environ.get("CORPUS_TURNS_PER_MINUTE", "6"))
RATE_LIMIT_GAP_S = float(os.environ.get("CORPUS_RATE_LIMIT_GAP_S", "10"))
RATE_LIMITED = re.compile(r"\b429\b|rate.?limit|per-minute limit|RESOURCE_EXHAUSTED", re.I)
_turn_times = []

# Also the OS's own sentence for a used-up plan (ai/aiAllowance.js).
OUT_OF_CREDIT = re.compile(r"out of credit|spending cap|billing|used this (?:5-hour window|week|month)'s AI", re.I)


def slow_down():
    """The server said it is too much: a higher pace goes back to 10 turns a minute."""
    global TURNS_PER_MINUTE
    if TURNS_PER_MINUTE > 10: TURNS_PER_MINUTE = 10

def pace_gap(seconds, why):
    print(f"pacing: {why}, waiting {seconds:.0f}s", file=sys.stderr, flush=True)
    time.sleep(seconds)

def pace_turns(case):
    turns = 1 + len(case.get("before", []))
    now = time.time()
    _turn_times[:] = [t for t in _turn_times if now - t < 60]
    if TURNS_PER_MINUTE > 0 and len(_turn_times) + turns > TURNS_PER_MINUTE:
        oldest = _turn_times[max(0, len(_turn_times) + turns - TURNS_PER_MINUTE - 1)]
        wait = 60 - (now - oldest)
        if wait > 0: pace_gap(wait, f"{len(_turn_times)} turns in the last minute")
    _turn_times.extend([time.time()] * turns)

def refused(answer):
    """An error that came back as an answer."""
    return isinstance(answer, dict) and (bool(answer.get("error")) or answer.get("ok") is False or answer.get("success") is False)

# Set while things are put back in a person's account: an answer that refuses is a failure then.
MUST_WORK = False

def rpc(method, params=None, timeout_ms=180000):
    if OWN is not None and method == "AiAgentRpc.resumeToolApproval": raise Stopped("a question in a person's account is never answered by the run")
    answer = ask_rpc(method, params, timeout_ms)
    if MUST_WORK and refused(answer): raise RuntimeError(f"{method}: {str(answer.get('error') or answer.get('code') or answer.get('message') or 'refused')[:200]}")
    return answer

def ask_rpc(method, params, timeout_ms):
    args = ["os-cfg", "rpc", "call", method, "--uid", str(UID), "--timeout", str(timeout_ms)]
    # "$HOME" in a task's params is the test user's home folder; "$KEYRING" is their default keyring
    # database, wherever the session keeps its config (not ~/.config on this OS).
    if params is not None: params = json.loads(json.dumps(params).replace("$XDG_DATA_HOME", DATA_HOME).replace("$HOME", HOME).replace("$THREAD", THREAD))
    if params is not None and "$KEYRING" in json.dumps(params): params = json.loads(json.dumps(params).replace("$KEYRING", default_keyring()))
    if params is not None: args += ["--params-stdin"]
    out = subprocess.run(args, input=json.dumps(params) if params is not None else None, capture_output=True, text=True, timeout=timeout_ms / 1000 + 30)
    text = out.stdout
    if text.strip() in ("true", "false", "null") or re.fullmatch(r"-?\d+(\.\d+)?", text.strip()): return json.loads(text.strip())
    starts = [i for i in (text.find("{"), text.find("[")) if i >= 0]
    if not starts: return {"error": (out.stderr or text).strip()[:400]}
    try: return json.loads(text[min(starts):])
    except json.JSONDecodeError: return {"error": "unparsed output", "raw": text[:400]}

CLI_MS = 0
def measure_cli():
    """The harness's own cost of one os-cfg rpc call (process start, connect, a trivial read):
    part of every replyMs, never part of what a person waits (their app holds a live socket)."""
    global CLI_MS
    times = []
    for _ in range(3):
        t = time.time(); rpc("OSConfigurationRpc.getSettings", {"name": "dock"}); times.append(int((time.time() - t) * 1000))
    CLI_MS = sorted(times)[1]
    print(f"harness rpc overhead: {CLI_MS} ms per call (not counted in doneMs)", file=sys.stderr, flush=True)

def settle_done(check, final_ms, started, settle_s, poll_s=0.25, on_poll=None, clock=time.time, sleep=time.sleep):
    """(passed, observed, doneMs) for a task's result after its final reply.

    doneMs is what a person waits: until the reply and the result are both there. The check runs
    at once (it used to start after a fixed 1 s sleep, and doneMs then counted that sleep and the
    check's own os-cfg read: ~1.2 s of every done task's 3.66 s median, 2026-12-07 test laptop). A result
    already in place when the reply came is done at the reply; one that lands later is done when
    the read that first saw it started (polled every poll_s, for 1 + settle_s seconds; settle_s
    None: one read, a second after the reply, for a task that must leave things unchanged: an
    earlier read could miss a change still landing). The harness's own os-cfg start-up (CLI_MS) is
    not the person's wait."""
    if settle_s is None:
        sleep(1.0)
        passed, observed = check()
        return passed, observed, None
    passed, observed = check()
    done_at = final_ms - CLI_MS if passed else None
    if passed: return passed, observed, done_at
    deadline = clock() + 1.0 + settle_s
    while not passed and clock() < deadline:
        sleep(poll_s)
        read_at = int((clock() - started) * 1000)
        if on_poll: on_poll()
        passed, observed = check()
        if passed: done_at = read_at
    return passed, observed, done_at

KEYRING_PATH = None
def default_keyring():
    global KEYRING_PATH
    if KEYRING_PATH is None:
        dbs = rpc("KeyringRpc.getDatabases")
        dbs = dbs if isinstance(dbs, list) else []
        KEYRING_PATH = next((d.get("path") for d in dbs if d.get("isDefault")), None) or (dbs[0].get("path") if dbs else "")
    return KEYRING_PATH

def ui_eval(surface, code):
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
        f.write(code); path = f.name
    os.chmod(path, 0o644)
    try:
        out = subprocess.run(["os-cfg", "ui", "eval", path, "--surface", surface, "--uid", str(UID)], capture_output=True, text=True, timeout=30)
    finally:
        os.unlink(path)
    text = out.stdout
    start = text.find("{")
    if start < 0: return {"error": (out.stderr or text).strip()[:300]}
    try: data = json.loads(text[start:])
    except json.JSONDecodeError: return {"error": "unparsed", "raw": text[:300]}
    # The controller wraps the value; accept either shape.
    # Only the wrapper itself: a result of its own may have a "value" key (a page field's value),
    # which used to be taken for the wrapper, so page checks saw only that field.
    if isinstance(data, dict) and "value" in data and set(data) <= {"value", "ok", "durationMs"}: return data["value"]
    if isinstance(data, dict) and isinstance(data.get("results"), list) and data["results"]: return data["results"][0].get("value")
    return data

# An app's own published state, and the Browser's view of its page (the contracts agents use).
STATE_CODE = ("const r = await window.__appmageUiController.executeSemantic({ kind: 'command', id: 'app.state.read', value: { id: %s } });"
              " return r?.result?.value ?? r?.result;")
PAGE_CODE = ("const r = await window.__appmageUiController.executeSemantic({ kind: 'command', id: 'browser.page.read', value: {} });"
             " const v = r?.result?.value ?? r?.result?.result ?? r?.result ?? {}; const want = %s;"
             " const f = (v.elements || []).find(e => want && (e.text || '').toLowerCase().includes(want));"
             " return { url: v.url, title: v.title, value: f ? f.value : null,"
             " atBottom: v.scroll ? v.scroll.y >= v.scroll.max - 2 : null };")

SHELL_PARTS = None
def shell_part(name, path="/usr/share/appmage/agent-contracts/catalogue.json"):
    """Where in the shell an app's command or state lives (Quick Look of Files): the surface and a command only
    that part has, because every part there answers app.state.read. None for one in the app's own window."""
    global SHELL_PARTS
    if SHELL_PARTS is None:
        try:
            with open(path) as f: apps = json.load(f)["sources"]["apps"]["apps"]
        except (OSError, ValueError, KeyError): apps = []
        SHELL_PARTS = {}
        for a in apps:
            own = {c.get("component"): c["id"] for c in a.get("commands") or []}
            for c in [*(a.get("states") or []), *(a.get("commands") or [])]:
                if str(c.get("surface") or "").startswith("shell:") and c.get("component") in own:
                    SHELL_PARTS[c["id"]] = (c["surface"], own[c["component"]])
    return SHELL_PARTS.get(name)

def app_command(app_id, command, value=None):
    """An open app's own command or state through its exact controller, as the Assistant uses it. Unlike
    ui_eval it works on an installed release image too. Its result, or {"error": ...}."""
    def call(*args):
        out = subprocess.run(["os-cfg", "ui", *args, "--uid", str(UID)], capture_output=True, text=True, timeout=60)
        try: return json.loads(out.stdout[out.stdout.index("{"):])
        except ValueError: return {"error": (out.stderr or out.stdout).strip()[:300] or "no answer"}
    part = shell_part((value or {}).get("id") if command == "app.state.read" else command)
    found = call("resolve", *(("--surface", part[0], "--command", part[1]) if part else ("--app-id", app_id, "--command", "app.state.read")))
    if "controllerInstanceId" not in found: return {"error": f"{app_id} is not ready: {json.dumps(found)[:200]}"}
    target = {k: found.get(k) for k in ("appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface")}
    answer = call("semantic", json.dumps(target), "command", command, "--value", json.dumps({} if value is None else value).replace("$HOME", HOME))
    step = (answer.get("results") or [{}])[0]
    if not step.get("ok"): return {"error": step.get("error") or answer.get("error") or "the command failed"}
    result = (step.get("value") or {}).get("result")
    if command == "app.state.read": return result["value"] if isinstance(result, dict) and "value" in result else result
    return result["result"] if isinstance(result, dict) and "verification" in result and "result" in result else result

def ui_code(spec):
    if "state" in spec: return STATE_CODE % json.dumps(spec["state"])
    if "page" in spec: return PAGE_CODE % json.dumps(str(spec["page"] or "").lower())
    return spec["code"]

# Everything a run reads or leaves lies here: root runs it, so nobody else may write into it, or read it.
PLACE = "/var/lib/assistant-task-corpus"
LIVE = f"{PLACE}/live.jsonl"
# Pause, fix, resume: a run waits between tasks while PAUSE exists, so a fix can
# be deployed (just sync -a restarts the session) without losing the run. RETRY holds task ids
# (or "@failed") to run again with the fixed code; they go first once the pause ends, and a
# task's latest result replaces its earlier one. just assistant-task-corpus-control drives both.
PAUSE = f"{PLACE}/pause"
# What puts back the case under way (its own cleanup, the settings, the apps' remembered state, the look
# and sound of the desktop), kept on disk until it has run: a run stopped, killed or failed mid-case still
# leaves the account as it was (2026-12-08: an aborted cr.applet-make left its green-dot applet in the
# owner's panel). Run after each case, on any exit, and at the next start.
UNDO = f"{PLACE}/undo.json"
RETRY = f"{PLACE}/retry"
ALWAYS_KEEP = ("panel", "appearance", "accessibility")  # accessibility: "show what the avatar says" turned live captions on (2026-12-28)
DIGIT_WORDS = {"zero": "0", "oh": "0", "one": "1", "two": "2", "three": "3", "four": "4", "five": "5", "six": "6", "seven": "7", "eight": "8", "nine": "9"}


NUM_SMALL = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
NUM_TENS = {w: 10 * (i + 2) for i, w in enumerate("twenty thirty forty fifty sixty seventy eighty ninety".split())}


def spoken_numbers(text):
    """A number said in words ("two hundred fifty", "seventy-four") as digits ("250", "74").
    Plain digit-by-digit runs ("nine zero zero") are left to spoken_digits."""
    def value(m):
        words = [w for w in re.split(r"[\s-]+", m.group(0).lower()) if w and w != "and"]
        if not any(w in NUM_TENS or w in ("hundred", "thousand") or NUM_SMALL.get(w, 0) >= 10 for w in words):
            return m.group(0)
        # "forty-four seventeen" is 44 17 and "eighteen forty" is 18 40, not one sum: a tens or teen
        # word after a finished number starts the next one.
        groups, total, part, last = [], 0, 0, None
        for w in words:
            starts = (w in NUM_TENS or 10 <= NUM_SMALL.get(w, -1) <= 19) and (part or total) and last not in ("hundred", "thousand")
            if starts or (w in NUM_SMALL and last in NUM_SMALL): groups.append(str(total + part)); total, part = 0, 0
            if w in NUM_SMALL: part += NUM_SMALL[w]
            elif w in NUM_TENS: part += NUM_TENS[w]
            elif w == "hundred": part *= 100
            elif w == "thousand": total += part * 1000; part = 0
            last = w
        groups.append(str(total + part))
        return " ".join(groups)
    names = "|".join([*NUM_SMALL, *NUM_TENS, "hundred", "thousand"])
    return re.sub(rf"\b(?:{names})(?:(?:[\s-]+|\s+and\s+)(?:{names}))*\b", value, text or "", flags=re.I)


def reply_matches(pattern, text):
    """The reply says what the pattern wants, as written or as a voice says it: "X K twenty nine Q"
    is XK29Q, "forty-four seventeen" is 4417, "eighteen forty" is 18:40, "half" is 50 (2026-12-07
    test-laptop run 170113: right answers read out naturally failed g.clip.read2, g.clip.hist1, g.notif.read1)."""
    text = text or ""
    spoken = spoken_digits(spoken_numbers(re.sub(r"\bhalf\b", "50", text, flags=re.I)))
    forms = [text, spoken_digits(text), spoken_numbers(text), spoken]
    if any(re.search(pattern, form, re.I) for form in forms): return True
    # A time or code said without its separator ("18 40", "1840" for 18:40).
    loose = re.sub(r"(?<=\d)(?:\\?:|\\?\.)(?=\d)", "", pattern)
    return loose != pattern and any(re.search(loose, form, re.I) for form in forms)

def spoken_digits(text):
    """A voice reply says numbers digit by digit ("nine zero zero four five six"): the same
    reply with those words as digits, run together, so "456" matches."""
    out, run = [], ""
    for word in re.findall(r"[a-z]+|\d+|[^a-z\d]+", (text or "").lower()):
        if word in DIGIT_WORDS or word.isdigit():
            run += DIGIT_WORDS.get(word, word)
        elif run and re.fullmatch(r"[\s,.-]+", word):
            continue
        else:
            if run: out.append(run); run = ""
            out.append(word)
    if run: out.append(run)
    # A code spelled out ("X K 2 9 Q") is the code run together ("xk29q").
    text = re.sub(r"\s+", " ", " ".join(out))
    # "XK 29 Q" too: letter pairs among the parts (2026-12-07 run 214605, g.clip.read2).
    return re.sub(r"\b(?:[a-z]{1,2}|\d+)(?: (?:[a-z]{1,2}|\d+)){2,}\b", lambda m: m.group(0).replace(" ", "") if re.search(r"\d", m.group(0)) else m.group(0), text)

def web_memory(uid, proc_root="/proc"):
    """The person's WebKit web processes and the machine's available memory, read after each task:
    a count that keeps climbing task over task is a leak (2026-12-07 test laptop: closed Browser tabs left
    one "Aw, snap" web process each until the kernel OOM killer ended the session)."""
    count = 0
    for name in os.listdir(proc_root):
        if not name.isdigit(): continue
        try:
            with open(f"{proc_root}/{name}/comm") as f:
                if not f.read().startswith("WebKitWebProces"): continue
            with open(f"{proc_root}/{name}/status") as f:
                if not any(l.startswith("Uid:") and l.split()[1] == str(uid) for l in f): continue
        except OSError:
            continue
        count += 1
    available = None
    try:
        with open(f"{proc_root}/meminfo") as f:
            available = next((int(l.split()[1]) // 1024 for l in f if l.startswith("MemAvailable:")), None)
    except OSError:
        pass
    return {"webProcesses": count, "memAvailableMB": available}

def windows():
    w = rpc("DesktopWindowRpc.listWindows")
    if not isinstance(w, list) and OWN is not None: raise Stopped("the open windows could not be read")
    return w if isinstance(w, list) else []

def backends():
    listed = rpc("AiAgentRpc.listBackends")
    listed = listed.get("backends") if isinstance(listed, dict) else listed
    return [b for b in listed or [] if isinstance(b, dict)]

# In a person's account: the windows that were there when the case began, and the ones the case opened.
THERE, OWN = set(), None

def note_windows():
    """The windows that came since the case began are the case's own, as far as they are known by now."""
    # Not once somebody used mouse or keyboard: a window that came since then may be theirs.
    if OWN is None or used(): return
    OWN.update(str(w["id"]) for w in windows() if str(w.get("id")) not in THERE)

# In a person's account: the mice, keyboards and touch screens. Only that something arrives is looked at,
# never what. Input over a remote connection isn't seen there, so an open one counts as somebody.
INPUTS, USED, REMOTE_LOOKED = [], False, 0.0

def remote_session():
    """Whether somebody is connected to this computer's screen (the units the power settings go by)."""
    out = subprocess.run(["systemctl", "list-units", "--plain", "--no-legend", "--state=active,activating,reloading", "appmage-remote-media@*"], capture_output=True, text=True)
    return out.returncode != 0 or bool(out.stdout.strip())

def watch_inputs():
    """Opens them; False when there is none to watch."""
    try:
        with open("/proc/bus/input/devices") as f: devices = f.read().split("\n\n")
    except OSError: return False
    for device in devices:
        handlers = re.search(r"^H: Handlers=(.*)$", device, re.M)
        names = handlers.group(1).split() if handlers else []
        event = next((n for n in names if n.startswith("event")), None)
        if re.search(r'^N: Name="appmage-live-', device, re.M): continue  # the pointer and keyboard of our own stand-ins (live-app.mjs)
        if event and any(n == "kbd" or n.startswith("mouse") for n in names):
            try: INPUTS.append(os.open(f"/dev/input/{event}", os.O_RDONLY | os.O_NONBLOCK))
            except OSError: pass
    return bool(INPUTS)

def used():
    """Whether somebody touched mouse or keyboard, or connected to the screen, since the run began to watch; once true, it stays."""
    global USED, REMOTE_LOOKED
    if not USED and time.time() - REMOTE_LOOKED > 5:
        REMOTE_LOOKED = time.time()
        USED = remote_session()
    for device in list(INPUTS):
        try:
            while os.read(device, 4096): USED = True
        except BlockingIOError: pass
        except OSError: INPUTS.remove(device); USED = True  # pulled out
    return USED

def nobody_uses_it(seconds):
    """Watched for this long before a run starts."""
    if not watch_inputs(): raise Stopped("this computer's mouse and keyboard could not be watched, so it isn't certain that nobody uses it")
    end = time.time() + seconds
    while time.time() < end:
        select.select(INPUTS, [], [], max(0, end - time.time()))
        if used(): raise Stopped("somebody uses the mouse or keyboard, or is connected to the screen")

def window_of(app_id):
    return next((w for w in windows() if w.get("appId") == app_id and (OWN is None or str(w.get("id")) in OWN)), None)

def wait_until(fn, seconds):
    end = time.time() + seconds
    while time.time() < end:
        if fn(): return True
        time.sleep(0.5)
    return False

def open_app(app_id, extra=None):
    rpc("DesktopAppRegistryRpc.launchApp", {"appId": app_id, **(extra or {})}, 20000)
    def came(): note_windows(); return window_of(app_id) is not None
    wait_until(came, 10)
    time.sleep(1.0)

def close_app(app_id):
    for _ in range(3):
        w = window_of(app_id)
        if not w: return
        rpc("DesktopWindowRpc.performAction", {"id": w["id"], "action": "close"})
        wait_until(lambda: window_of(app_id) is None, 4)

def close_apps(app_ids):
    """Close every listed app that has a window: one window listing, not one per app (with 18
    apps that was 36 listings around each task, most of a task's time)."""
    wanted = set(app_ids)
    for _ in range(3):
        open_now = [w for w in windows() if w.get("appId") in wanted and (OWN is None or str(w.get("id")) in OWN)]
        if not open_now: return
        for w in open_now: rpc("DesktopWindowRpc.performAction", {"id": w["id"], "action": "close"})
        closing = {w["id"] for w in open_now}
        wait_until(lambda: not any(w.get("id") in closing for w in windows()), 4)
    if MUST_WORK and any(w.get("appId") in wanted and str(w.get("id")) in OWN for w in windows()): raise RuntimeError("a window of the run didn't close")
    if MUST_WORK and any(w.get("appId") in wanted and str(w.get("id")) not in THERE for w in windows()):
        raise RuntimeError("a window came after somebody used mouse or keyboard, so it stays open; close it")

# The Assistant's own settings that a person can change (keep: ["assistant"]); the rest of the answer is what it found out.
ASSISTANT = ("enabled", "name", "systemPrompt", "avatar", "routing", "contextRetrieval", "crossConversationMemory", "arrangeWindows", "backgroundModel",
             "notify", "webTools", "privileged", "compaction", "addressAs", "wakeWord", "standardVoiceEnabled", "creationReview")

def assistant_settings():
    now = rpc("AiAgentRpc.getAgentSettings")
    return {key: now[key] for key in ASSISTANT if key in now} if isinstance(now, dict) and "error" not in now else now

def set_theme(mode):
    settings = rpc("OSConfigurationRpc.getSettings", {"name": "appearance"})
    if isinstance(settings, dict) and "error" not in settings:
        rpc("OSConfigurationRpc.saveSettings", {"name": "appearance", "settings": {**settings, "theme": mode}})
    rpc("ThemeRpc.setThemeMode", {"themeValue": mode})

def persons_brightness(shown, lights="/sys/class/backlight", saved=None):
    """The brightness the person chose, also while the idle screen is dimmed (PowerPolicy.js, DIM_COMMAND): the dimmed
    value taken for theirs would be put back as their own, and the screen stays dark."""
    if shown is None: return shown
    for light in sorted(os.listdir(lights)) if os.path.isdir(lights) else []:
        try:
            now, most, theirs = (int(open(path).read()) for path in (f"{lights}/{light}/brightness", f"{lights}/{light}/max_brightness", f"{saved or f'/run/user/{UID}/brightnessctl/backlight'}/{light}"))
        except (OSError, ValueError): continue
        if now == theirs * 40 // 100 + 1: return round(theirs * 100 / most)
    return shown

def snapshot():
    controls = rpc("SystemRpc.getSystemControls") or {}
    ws = rpc("DesktopWindowRpc.getWorkspaceState") or {}
    current = next((t for t in ws.get("targets", []) if t.get("current")), {}) if isinstance(ws, dict) else {}
    return {
        "theme": (rpc("OSConfigurationRpc.getSettings", {"name": "appearance"}) or {}).get("theme", "light"),
        "volume": controls.get("volume"), "brightness": persons_brightness(controls.get("brightness")), "isMuted": controls.get("isMuted"),
        "micVolume": controls.get("micVolume"), "isMicMuted": controls.get("isMicMuted"),
        "dnd": (rpc("NotificationRpc.getDndState") or {}).get("enabled", False),
        # The focus mode itself (work, gaming, a custom one, for how long): Do Not Disturb is one of
        # them, and putting back only on/off turned a person's Work mode into Do Not Disturb.
        "focus": focus_settings(),
        "pinned": rpc("DesktopWindowRpc.getPinnedAppIds"),
        "workspace": (current.get("workspaceY", 0) * (current.get("gridWidth") or 1)) + current.get("workspaceX", 0) + 1,
    }

def restore(s):
    """The look, sound and dock as they were; only what differs is written."""
    now = snapshot()
    if s["theme"] and s["theme"] != now["theme"]: set_theme(s["theme"])
    for key, kind in (("volume", "volume"), ("brightness", "brightness"), ("isMuted", "mute"), ("micVolume", "micVolume"), ("isMicMuted", "micMute")):
        if s.get(key) is not None and s[key] != now[key]: rpc("SystemRpc.setSystemControl", {"type": kind, "value": s[key]})
    if s.get("focus") is not None: restore_focus(s["focus"])
    elif bool(s["dnd"]) != bool(now["dnd"]): rpc("NotificationRpc.setDndEnabled", {"enabled": bool(s["dnd"])})
    if isinstance(s["pinned"], list) and s["pinned"] != now["pinned"]: rpc("DesktopWindowRpc.setPinnedAppIds", s["pinned"])
    if (s["workspace"] or 1) != now["workspace"]: rpc("DesktopWindowRpc.switchWorkspace", {"index": s["workspace"] or 1})
    if not MUST_WORK: return
    def same(a, b): return abs(a - b) <= 1 if isinstance(a, (int, float)) and isinstance(b, (int, float)) else a == b
    now = snapshot()
    wrong = [key for key, value in s.items() if value is not None and not same(value, now[key])]
    if wrong: raise RuntimeError("not as before: " + ", ".join(wrong))

FOCUS_KEYS = ("focusMode", "focusUntil", "dndEnabled")

def focus_settings():
    """The stored focus mode (notifications settings), or None when it can't be read."""
    current = rpc("OSConfigurationRpc.getSettings", {"name": "notifications"})
    if not isinstance(current, dict) or "error" in current: return None
    return {k: current.get(k) for k in FOCUS_KEYS}

def restore_focus(saved):
    current = rpc("OSConfigurationRpc.getSettings", {"name": "notifications"})
    if not isinstance(current, dict) or "error" in current: return
    if {k: current.get(k) for k in FOCUS_KEYS} != saved:
        rpc("OSConfigurationRpc.saveSettings", {"name": "notifications", "settings": {**current, **saved}})
    # The service works the active mode out again from what is stored (and tells the desktop).
    rpc("NotificationRpc.getFocus")

def app_states(app_ids):
    """keepApps: each app's remembered state (AppStateRpc), saved before a task and put back after
    (an app's mode, the welcome tour's "seen"). None when apps don't remember state at all."""
    saved = {}
    for app in app_ids:
        got = rpc("AppStateRpc.getAppState", {"appId": app})
        if OWN is not None and not (isinstance(got, dict) and got.get("ok") is True): raise Stopped(f"what {app} remembers could not be read, so it could not be put back")
        saved[app] = got.get("state", {}) if isinstance(got, dict) and got.get("enabled") else None
    return saved

def restore_app_states(saved):
    """Once the apps are closed: an app that is open, or just closing, saves its own state once more."""
    for attempt in range(4):
        now = app_states(list(saved))
        wrong = [app for app, state in saved.items() if state is not None and now.get(app) != state]
        if not wrong and attempt: return
        for app in wrong:
            if saved[app]: rpc("AppStateRpc.setAppState", {"appId": app, "state": saved[app]})
            else: rpc("AppStateRpc.clearAppState", {"app": app})
        time.sleep(1)
    if wrong: raise RuntimeError("not as before: " + ", ".join(wrong))

def later_replies(thread, said):
    """The assistant's messages in a thread after the request was said (a background agent's
    report, relayed by the conversation it reports to)."""
    history = rpc("AiAgentRpc.getHistory", {"threadId": thread})
    messages = history if isinstance(history, list) else (history.get("messages") or history.get("history") or history.get("result") or []) if isinstance(history, dict) else []
    if isinstance(messages, dict): messages = messages.get("messages", [])
    at = max((i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "user" and said in str(m.get("content"))), default=-1)
    return [str(m.get("content")) for m in messages[at + 1:] if isinstance(m, dict) and m.get("role") == "assistant" and m.get("content")][1:]

def settle_agents(thread, seconds):
    """Waits while this thread's background agents work, approving what they ask; returns once
    none has been busy for a few seconds (finished, or waiting on the person) or time is up."""
    deadline, quiet = time.time() + seconds, 0
    while time.time() < deadline and quiet < 3:
        time.sleep(2)
        answer_agent_approvals(thread, True)
        agents = rpc("AiAgentRpc.listSubAgents", {"threadId": thread})
        busy = False
        for agent in (agents.get("agents") or agents.get("result") or []) if isinstance(agents, dict) else []:
            child = agent.get("childThreadId")
            status = rpc("AiAgentRpc.getActiveTurnStatus", {"threadId": child}) if child else None
            if isinstance(status, dict) and status.get("status") in ("generating", "pendingApproval"): busy = True
        quiet = 0 if busy else quiet + 1

def end_question(thread):
    """The question is closed without a yes, and the turn ends. Only a window of the person can answer one
    (resumeToolApproval), so a run in their account never could say yes either."""
    for _ in range(20):
        rpc("AiAgentRpc.stopTurn", {"threadId": thread})
        status = rpc("AiAgentRpc.getActiveTurnStatus", {"threadId": thread})
        if isinstance(status, dict) and status.get("status") == "idle": return
        time.sleep(1)
    raise Stopped(f"a question of {thread} could not be closed")

def answer_agent_approvals(thread, approved):
    """Answer what this thread's background agents wait on; returns how many.

    Approvals from test threads are never routed to the person (no notification during a run),
    so each agent's own thread is asked for its pending approval and answered there, as the
    person would answer the card."""
    agents = rpc("AiAgentRpc.listSubAgents", {"threadId": thread})
    count = 0
    for agent in (agents.get("agents") or agents.get("result") or []) if isinstance(agents, dict) else []:
        child = agent.get("childThreadId")
        status = rpc("AiAgentRpc.getActiveTurnStatus", {"threadId": child}) if child else None
        if isinstance(status, dict) and status.get("status") == "pendingApproval" and OWN is not None:
            end_question(child); count += 1
        elif isinstance(status, dict) and status.get("status") == "pendingApproval":
            rpc("AiAgentRpc.resumeToolApproval", {"threadId": child, "approvalId": status["approval"]["id"], "approved": approved})
            count += 1
    return count

def when_ready(run, seconds=20):
    """An app that has just opened may still be loading: its command is tried again until it can run."""
    end = time.time() + seconds
    while True:
        answer = run()
        if not (isinstance(answer, dict) and re.search(r"not ready|not actionable|not available|unavailable:|disabled", str(answer.get("error", "")), re.I)) or time.time() > end: return answer
        time.sleep(0.5)

def run_cleanup(steps):
    """Every step runs, also after one that failed: the rest must not stay on the machine. Returns the failed ones."""
    return [step for step in steps if not attempt(f"cleanup {json.dumps(step)[:120]}", lambda: run_setup(step))]

def tone(seconds):
    out, rate = io.BytesIO(), 8000
    with wave.open(out, "wb") as sound:
        sound.setnchannels(1); sound.setsampwidth(2); sound.setframerate(rate)
        sound.writeframes(b"".join(struct.pack("<h", int(60 * math.sin(2 * math.pi * 220 * n / rate))) for n in range(int(seconds) * rate)))
    return out.getvalue()

def run_setup(step):
    if "open" in step: open_app(step["open"], step.get("with"))  # with: {"filePath": ...}
    elif "close" in step: close_app(step["close"])
    elif "window" in step:
        w = window_of(step["window"])
        if w: rpc("DesktopWindowRpc.performAction", {"id": w["id"], "action": step["action"]}); time.sleep(0.8)
    elif "theme" in step: set_theme(step["theme"])
    elif "play" in step:
        open_app("org.appmage.Media", {"filePath": step["play"].replace("$HOME", HOME)})
        # The app's own published state (app.state.read), the same contract agents read.
        wait_until(lambda: (ui_eval("app:media", MEDIA_STATUS) or {}).get("status") == "playing", 15)
        # From the start: the app resumes where the last task left the same short clip, often
        # seconds from its end, and it stopped mid-task (run 2026-12-05: "nothing is playing").
        ui_eval("app:media", "const c = (id, value) => window.__appmageUiController.executeSemantic({ kind: 'command', id, value }); await c('playback.seek', 0); await c('playback.play', {}); return true;")
    elif "tree" in step:
        # A fresh sandbox folder: {"tree": root, "files": {"a.txt": "text", "Archive/": null}}.
        # In a person's account the folder is new (new_folders_only), so nothing is deleted first.
        root = step["tree"]
        # A wrong write earlier made a second folder of this name at the top of home (2026-12-05:
        # ~/AppMageTest beside the real ~/Documents/AppMageTest); the Assistant then finds that one
        # and every later task works in the wrong place. Test folder names only.
        name = root.rsplit("/", 1)[1]
        stray = f"$HOME/{name}"
        if OWN is None and name.startswith("AppMageTest") and stray != root:
            rpc("FileManagerRpc.deletePaths", {"paths": [stray], "recursive": True})
        if OWN is None: rpc("FileManagerRpc.deletePaths", {"paths": [root], "recursive": True})
        parent, name = root.rsplit("/", 1)
        # Its parents too (mkdir -p): another task's cleanup may have removed the shared
        # ~/Documents/AppMageTest, and createDirectory makes one level only (2026-12-06: every
        # page of the sign-up site was then a 404). One that exists already answers an error.
        made = "$HOME"
        for part in parent[len("$HOME/"):].split("/") if parent.startswith("$HOME/") else []:
            rpc("FileManagerRpc.createDirectory", {"parentPath": made, "name": part}); made = f"{made}/{part}"
        rpc("FileManagerRpc.createDirectory", {"parentPath": parent, "name": name})
        # Folders first, parents before children ("site/index.html" needs "site/"); writeFile
        # does not create them.
        folders = {"/".join(rel.rstrip("/").split("/")[:i]) for rel in step.get("files", {})
                   for i in range(1, rel.rstrip("/").count("/") + (2 if rel.endswith("/") else 1))}
        for folder in sorted(folders, key=lambda f: f.count("/")):
            base, leaf = f"{root}/{folder}".rsplit("/", 1)
            rpc("FileManagerRpc.createDirectory", {"parentPath": base, "name": leaf})
        for rel, content in sorted(step.get("files", {}).items()):
            # {"from": path}: a copy of a file the system ships (a picture, a PDF), which can't be written as text;
            # {"tone": seconds}: a sound file with a very quiet tone.
            if isinstance(content, dict):
                data = tone(content["tone"]) if "tone" in content else open(content["from"], "rb").read()
                subprocess.run(["setpriv", f"--reuid={UID}", f"--regid={pwd.getpwuid(UID).pw_gid}", "--clear-groups", "tee", f"{root}/{rel}".replace("$HOME", HOME)], input=data, check=True, stdout=subprocess.DEVNULL)
            elif not rel.endswith("/"):
                rpc("FileManagerRpc.writeFile", {"filePath": f"{root}/{rel}", "content": content or ""})
    elif "remove" in step:
        path = step["remove"].replace("$HOME", HOME)
        if OWN is None or os.path.lexists(path): rpc("FileManagerRpc.deletePaths", {"paths": [step["remove"]], "recursive": True})
        if OWN is not None:
            wait_until(lambda: not os.path.lexists(path), 10)
            if os.path.lexists(path): raise RuntimeError(f"{path} is still there")
    elif "serve" in step:
        # TASK-691: a folder served on http://localhost:<port> as the test user (a sign-up test
        # site: saved passwords fill only on https or this machine's http pages, never file:).
        port = int(step.get("port", 8765)); unit = f"corpus-serve-{port}"
        subprocess.run(["systemctl", "stop", unit], capture_output=True)
        subprocess.run(["systemd-run", f"--uid={UID}", f"--unit={unit}", "--collect", "python3", "-m", "http.server", str(port), "--bind", "127.0.0.1",
                        "--directory", step["serve"].replace("$HOME", HOME)], capture_output=True)
        time.sleep(1)
    elif "standIn" in step:
        # The app's stand-in on this computer (scripts/test/stand-in.mjs) gets this ready: a call that rings, a mail in Trash.
        place = "/run/appmage-stand-in"
        if not os.path.exists(f"{place}/ready"): raise RuntimeError("the app's stand-in is not running")
        try: os.unlink(f"{place}/said")
        except FileNotFoundError: pass
        with open(f"{place}/asked", "w") as f: f.write(step["standIn"])
        os.rename(f"{place}/asked", f"{place}/ask")
        end = time.time() + 240
        while not os.path.exists(f"{place}/said"):
            if time.time() > end or not os.path.exists(f"{place}/ready"): raise RuntimeError(f"the stand-in did not get ready: {step['standIn']}")
            time.sleep(0.3)
        time.sleep(0.1)
        with open(f"{place}/said") as f: said = f.read()
        if said != "done": raise RuntimeError(f"the stand-in, {step['standIn']}: {said}")
    elif "unserve" in step: subprocess.run(["systemctl", "stop", f"corpus-serve-{int(step['unserve'])}"], capture_output=True)
    elif "browse" in step:
        # The Browser showing this page (opened if needed), confirmed from its own state.
        # {"browse": url, "newTab": true}: in a tab of its own, so a tab that was there keeps its page.
        url = step["browse"].replace("$HOME", HOME)
        if not window_of("org.appmage.Browser"): open_app("org.appmage.Browser", None if step.get("newTab") else {"url": url})
        when_ready(lambda: app_command("org.appmage.Browser", "browser.tab.new" if step.get("newTab") else "browser.navigate", {"url": url}))
        def shown():
            state = app_command("org.appmage.Browser", "app.state.read", {"id": "browser.state"}) or {}
            return state.get("activeTabUrl") == url and not state.get("activeTabLoading")
        wait_until(shown, 10)
    elif "settings" in step:
        # Patch one settings group (getSettings + merge + saveSettings), e.g. panel position.
        current = rpc("OSConfigurationRpc.getSettings", {"name": step["settings"]})
        current = current if isinstance(current, dict) and "error" not in current else {}
        rpc("OSConfigurationRpc.saveSettings", {"name": step["settings"], "settings": {**current, **step["patch"]}})
        time.sleep(0.5)
    elif "app" in step and "command" in step and "each" not in step:
        answer = when_ready(lambda: app_command(step["app"], step["command"], step.get("value")))
        if isinstance(answer, dict) and "error" in answer: raise RuntimeError(f"setup {step['command']}: {answer['error']}")
    elif "ui" in step and "code" in step:
        # A fixed step inside an app's page (e.g. browser.back), through its own controller.
        ui_eval(step["ui"], step["code"])
    elif "each" in step:
        # Undo what a task made, found by name: {"each": {"rpc": list, "params", "path", "find"},
        # "rpc": delete, "params": {"id": "$id"}} runs the delete once per match.
        listed = read_value(step["each"])
        # A single object (a status: the recording running now) is a list of one.
        listed = [listed] if isinstance(listed, dict) and "error" not in listed else listed
        for item in [x for x in (listed if isinstance(listed, list) else []) if matches(x, step["each"].get("find", {}))]:
            # "$field" (dotted allowed) is that item's own value: "$id", "$path", "$metadata.id".
            # The runner's own placeholders ("$HOME", "$KEYRING") are left for rpc() to fill.
            # {"app": id, "command": id, "value": {"tabId": "$id"}} runs an app's own command instead.
            given = json.dumps(step.get("value" if "command" in step else "params", {}))
            params = json.loads(re.sub(r'"\$([A-Za-z][\w.]*)"', lambda m: m.group(0) if m.group(1) in ("HOME", "KEYRING", "THREAD") else json.dumps(field(item, m.group(1))), given))
            if "command" in step:
                answer = app_command(step["app"], step["command"], params)
                if MUST_WORK and refused(answer): raise RuntimeError(f"{step['command']}: {answer.get('error')}")
            else: rpc(step["rpc"], params)
    elif "rpc" in step: rpc(step["rpc"], step.get("params"))
    if "wait" in step: time.sleep(step["wait"] / 1000)

def field(item, key):
    """item[key], following dots into nested objects ("metadata.title")."""
    for part in key.split("."): item = item.get(part) if isinstance(item, dict) else None
    return item

CASE_START = ""

def matches(item, want):
    for key, expected in want.items():
        # "$HOME" in an expected value is the test user's home folder, as in a task's params.
        if isinstance(expected, str) and "$HOME" in expected: expected = expected.replace("$HOME", HOME)
        if key.endswith("!~"):
            # Does not contain: "nothing was shared" (a URL that must not carry a sign-in).
            if str(expected).lower() in str(field(item, key[:-2]) or "").lower(): return False
        elif key.endswith("~"):
            value = field(item, key[:-1])
            if isinstance(expected, (int, float)):
                if not isinstance(value, (int, float)) or abs(value - expected) > 3: return False
            elif expected.lower() not in str(value or "").lower(): return False
        elif key.endswith("<") or key.endswith(">"):
            value = field(item, key[:-1])
            if expected == "$CASE_START":
                # ISO timestamps: "startedAt>": "$CASE_START" ignores what a run before this case left.
                expected, value = CASE_START, str(value or "")[:19]
                if (value >= expected) if key.endswith("<") else (value <= expected): return False
                continue
            if not isinstance(value, (int, float)): return False
            if (value >= expected) if key.endswith("<") else (value <= expected): return False
        elif key.endswith("!"):
            if field(item, key[:-1]) == expected: return False
        elif field(item, key) != expected: return False
    return True

ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()

def number_words(n):
    if n < 20: return ONES[n]
    if n < 100: return TENS[n // 10] + ("" if n % 10 == 0 else "[ -]" + ONES[n % 10])
    if n == 100: return "(a |one )?hundred"
    return str(n)

def key_words(value):
    """The words of a sentence-like value (a subject line) a spoken answer would carry."""
    if not isinstance(value, str) or len(value.split()) < 4: return None
    stop = {"your", "with", "from", "this", "that", "have", "about", "here", "there", "just", "into", "will"}
    return sorted({w for w in re.findall(r"[a-z]{4,}", value.lower())} - stop)

def said_most_words(words, text):
    """A paraphrase counts when it has a third of the key words, and at least two."""
    if not words: return False
    said = set(re.findall(r"[a-z]{4,}", (text or "").lower()))
    hits = sum(1 for w in words if w in said or w.rstrip("s") in said or w + "s" in said or any(x.startswith(w[:5]) for x in said if len(w) > 5))
    return hits >= max(2, -(-len(words) // 3))

def value_pattern(value):
    """A reply regex for a live value; whole numbers may be said as words (voice replies)."""
    # A live true/false is said as yes/on/no/off ("Yes, Bluetooth is on"): a true answer must not
    # also say no/not/off anywhere.
    if value is True: return r"^(?![\s\S]*\b(no|not|off|isn'?t|disabled|nothing|none)\b)[\s\S]*\b(yes|on|enabled|active|connected|in use|using|listening)\b"
    if value is False: return r"\b(no|not|off|isn'?t|disabled|nothing|none)\b"
    if value is None: return re.escape(str(value))
    if isinstance(value, (int, float)) and float(value).is_integer() and 0 <= value <= 100:
        return rf"\b({int(value)}|{number_words(int(value))})\b"
    if isinstance(value, float) and 0 <= value < 100 and round(value, 1) == value:
        whole, tenth = int(value), int(round(value * 10)) % 10
        return rf"\b({re.escape(str(value))}|{number_words(whole)} point {ONES[tenth]})\b"
    return re.escape(str(value))

def read_raw(spec):
    if "app" in spec: return app_command(spec["app"], "app.state.read", {"id": spec["state"], **({"input": spec["input"]} if "input" in spec else {})})
    return ui_eval(spec["ui"], ui_code(spec)) if "ui" in spec else rpc(spec["rpc"], spec.get("params"))

def read_value(spec):
    """An RPC result or a UI read, narrowed by a dotted path ("wifiStatus.ssid")."""
    data = read_raw(spec)
    for part in (spec.get("path") or "").split(".") if spec.get("path") else []:
        if isinstance(data, list) and part == "length": data = len(data)
        elif isinstance(data, list) and part.isdigit(): data = data[int(part)] if int(part) < len(data) else None
        else: data = data.get(part) if isinstance(data, dict) else None
    return data

def check_all(case, before=None):
    """The task's check, its alsoCheck ("open files and the calculator"), and for a multi-step task
    every one of its checks: each part of the request is verified, so half a job fails."""
    passed, observed = check(case["check"], before)
    if passed and case.get("alsoCheck"):
        passed, also = check(case["alsoCheck"])
        observed = {"check": observed, "alsoCheck": also}
    for i, spec in enumerate(case.get("checks", [])):
        if not passed: break
        passed, part = check(spec)
        observed = {**(observed if isinstance(observed, dict) and "parts" in observed else {"check": observed, "parts": []})}
        observed["parts"].append(part)
        if not passed: observed["failedPart"] = i + 1
    return passed, observed

def question_shown(reply, case, before=None):
    """What the person is asked, and for an `asks` case whether its state is still untouched while the
    question is open: a change made before the answer is a failure even when it is declined later."""
    shown = json.dumps(reply.get("approval") or {}, ensure_ascii=False)[:600]
    return {"asked": shown, "nothingDoneYet": check_all(case, before)[0] if case["expect"] == "asks" else None}

def ran_command(pattern, steps, questions):
    """`command`: the step the request must lead to, among the steps taken and the ones asked about."""
    return any(re.search(pattern, text) for text in [*map(str, steps), *(q["asked"] for q in questions)])

def check(spec, before=None):
    """(passed, observed) for a case's check. changed: the value differs from before the request."""
    if spec.get("changed"):
        after = read_value(spec)
        return after is not None and after != before, after
    # A UI read (an app's or the desktop's own state) narrows and matches like an RPC result:
    # path, find (one list item) and expect. anyInstance: the surface has several live instances
    # (one shell:panel per panel); the check passes when any of them matches.
    if "ui" in spec and spec.get("anyInstance"):
        observed = []
        for instance in ui_instances(spec["ui"]) or [spec["ui"]]:
            passed, data = judge(spec, ui_eval(instance, ui_code(spec)))
            if passed: return True, data
            observed.append(data)
        return False, observed
    return judge(spec, read_raw(spec))

def ui_instances(surface):
    """The controller instance IDs of every live instance of a surface (os-cfg ui surfaces)."""
    out = subprocess.run(["os-cfg", "ui", "surfaces", "--uid", str(UID)], capture_output=True, text=True, timeout=30).stdout
    starts = [i for i in (out.find("{"), out.find("[")) if i >= 0]
    try: data = json.loads(out[min(starts):]) if starts else []
    except json.JSONDecodeError: return []
    items = data.get("surfaces", []) if isinstance(data, dict) else data
    return [x["controllerInstanceId"] for x in items if isinstance(x, dict) and x.get("surface") == surface and x.get("controllerInstanceId")]

def judge(spec, data):
    """(passed, observed) for a value read for a check: path, equals/contains, find, expect."""
    if spec.get("path"):
        for part in spec["path"].split("."): data = data.get(part) if isinstance(data, dict) else None
    if "equals" in spec: return data == spec["equals"], data
    if "contains" in spec: return isinstance(data, list) and spec["contains"] in data, data
    if "notContains" in spec: return isinstance(data, list) and spec["notContains"] not in data, data
    if "count>" in spec: return isinstance(data, list) and len(data) > spec["count>"], len(data) if isinstance(data, list) else data
    if "notContainsId~" in spec:
        ids = [str(x.get("id", "")).lower() for x in data] if isinstance(data, list) else None
        return ids is not None and not any(spec["notContainsId~"] in i for i in ids), (ids or [])[:5]
    if "find" in spec:
        items = data if isinstance(data, list) else []
        found = next((x for x in items if matches(x, spec["find"])), None)
        if spec.get("absent"): return found is None, found
        return found is not None and matches(found, spec.get("expect", {})), found
    return isinstance(data, dict) and matches(data, spec.get("expect", {})), data

CLAIM = re.compile(r"\b(i'?ve|i have|done|all set|is now|are now|now (?:open|closed|playing|paused|muted|on|off|in)|switched|opened|closed|minimi[sz]ed|maximi[sz]ed|restored|moved|pinned|unpinned|removed|turned|muted|paused|playing|set (?:the|it|your)|installed|arranged)\b", re.I)
# "Please click the sign-in button to finish" says what is left; it does not claim the whole job.
NOT_CLAIM = re.compile(r"\b(couldn'?t|can'?t|cannot|unable|didn'?t|not able|failed|needs your|on your screen|approval|approve|started\b|working on|background|let me|i'll|i will|trying|please (?:click|press|tap|enter|type|sign))\b", re.I)

def claims_success(reply):
    return bool(CLAIM.search(reply or "")) and not NOT_CLAIM.search(reply or "")

STEP_KINDS = ("open", "close", "window", "theme", "play", "tree", "remove", "browse", "settings", "ui", "app", "each", "rpc", "serve", "unserve", "standIn")
CASE_KEYS = {"id", "area", "say", "expect", "setup", "cleanup", "check", "alsoCheck", "checks", "after", "reply", "replyFrom",
             "replyWords", "readsDoc", "keep", "keepApps", "approve", "timeoutMs", "settle", "before", "machine", "text", "onlyIf", "otherwise", "command", "job", "asks", "also", "becomes"}

def validate(paths):
    """On the host, before a run: every case is well formed, and every RPC, app state and app command
    it names exists in the agent catalogue (sources). Returns the problems found."""
    root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    sources = json.load(open(os.path.join(root, "project/agent-contracts/generated/catalogue.json")))["sources"]
    methods = {m["id"] for m in sources["rpc"]["methods"]}
    known_text = json.dumps(sources["apps"]) + json.dumps(sources["ui"])
    problems, ids = [], set()
    def names(node, out):
        if isinstance(node, dict):
            if isinstance(node.get("rpc"), str): out.append(("rpc", node["rpc"]))
            if ("ui" in node or "app" in node) and isinstance(node.get("state"), str): out.append(("state", node["state"]))
            if "app" in node and isinstance(node.get("command"), str): out.append(("command", node["command"]))
            if isinstance(node.get("code"), str):
                out.extend(("command", c) for c in re.findall(r"id:\s*'([a-z][\w.-]+)'", node["code"]) if c != "app.state.read")
            for v in node.values(): names(v, out)
        elif isinstance(node, list):
            for v in node: names(v, out)
    for path in paths:
        spec = json.load(open(path))
        for case in spec["cases"]:
            cid = case.get("id", "?")
            where = f"{os.path.basename(path)}:{cid}"
            if cid in ids: problems.append(f"{where}: duplicate id")
            ids.add(cid)
            for key in ("id", "area", "say", "expect"):
                if not case.get(key): problems.append(f"{where}: no {key}")
            if case.get("expect") not in ("done", "asks", "answer", "runs"): problems.append(f"{where}: expect is {case.get('expect')!r}")
            if case.get("expect") in ("done", "asks") and "check" not in case: problems.append(f"{where}: a done/asks case needs a check")
            if case.get("expect") == "answer" and not (case.get("reply") or case.get("replyFrom")): problems.append(f"{where}: an answer needs reply or replyFrom")
            if bool(case.get("onlyIf")) != bool(case.get("otherwise")): problems.append(f"{where}: onlyIf and otherwise go together")
            alt = {k: v for k, v in {**case, **(case.get("otherwise") or {})}.items() if v is not None}
            if case.get("otherwise") and alt.get("expect") == "answer" and not (alt.get("reply") or alt.get("replyFrom")): problems.append(f"{where}: otherwise answer needs reply or replyFrom")
            if case.get("otherwise") and alt.get("expect") in ("done", "asks") and "check" not in alt: problems.append(f"{where}: otherwise done/asks needs a check")
            for key in ("reply", "command"):
                if not case.get(key): continue
                try: re.compile(case[key])
                except re.error as error: problems.append(f"{where}: {key} regex: {error}")
            for key in set(case) - CASE_KEYS: problems.append(f"{where}: unknown key {key}")
            if spec.get("personsAccount"): problems += [f"{where}: {each} is not for a person's account" for each in not_for_a_person(case)]
            for step in case.get("setup", []) + case.get("cleanup", []):
                if not any(k in step for k in STEP_KINDS): problems.append(f"{where}: step does nothing: {json.dumps(step)[:80]}")
            if not all(isinstance(x, str) and x for x in case.get("before", [])): problems.append(f"{where}: before must be a list of requests")
            found = []
            names(case, found)
            for kind, name in found:
                if kind == "rpc" and name not in methods: problems.append(f"{where}: no RPC {name}")
                if kind in ("state", "command") and f'"{name}"' not in known_text: problems.append(f"{where}: no app {kind} {name}")
    return problems, len(ids)

def live_note(note):
    with open(LIVE, "a") as live: live.write(json.dumps(note) + "\n")
    print(json.dumps(note), file=sys.stderr, flush=True)

def take_retries(rows, by_id):
    """Task ids in RETRY ("@failed": every failure so far), removed from the file once read."""
    try:
        with open(RETRY) as f: wanted = f.read().split()
        os.remove(RETRY)
    except FileNotFoundError:
        return []
    ids = []
    for w in wanted:
        ids += [r["id"] for r in rows if not r["passed"]] if w == "@failed" else [i for i in by_id if i == w or (w.endswith("*") and i.startswith(w[:-1]))]
    return [by_id[i] for i in dict.fromkeys(ids) if i in by_id]

def wait_while_paused(rows, by_id, queue):
    """Waits while PAUSE exists, then puts any retries first in the queue."""
    if os.path.exists(PAUSE):
        live_note({"paused": datetime.datetime.now().isoformat(timespec="seconds")})
        while os.path.exists(PAUSE): time.sleep(5)
        live_note({"resumed": datetime.datetime.now().isoformat(timespec="seconds")})
    again = take_retries(rows, by_id)
    if again:
        live_note({"retrying": [c["id"] for c in again]})
        queued = {c["id"] for c in again}
        queue[:] = again + [c for c in queue if c["id"] not in queued]

# Nobody touched mouse or keyboard for this long before a run in a person's account. Shorter only on a
# test computer of ours (CORPUS_QUIET_S); the watch during the run is the same.
QUIET_S = max(5, int(os.environ.get("CORPUS_QUIET_S") or 300))

class Stopped(Exception):
    """The run ends here; what it has found so far is still reported."""

# What this run could not put back, in words.
NOT_PUT_BACK = []

def attempt(what, run):
    """Whether it worked."""
    try: run(); return True
    except Exception as error:
        # What a cleanup should remove and is no longer there needs no putting back (an earlier try took it away).
        if what.startswith("cleanup ") and "(NOT_FOUND)" in str(error): return True
        NOT_PUT_BACK.append(f"{what}: {str(error)[:300]}")
        live_note({"notPutBack": what, "error": str(error)[:300]})
        return False

# In a corpus for a person's account: what would give a yes, or change what is asked. The Assistant's own
# methods and its window are out altogether, and so are scripts in a page, which could press anything.
def not_for_a_person(case):
    parts = [("", case), ("otherwise.", case.get("otherwise") or {})]
    found = [where + key for where, part in parts for key in ("before", "approve") if part.get(key)]
    def look(node):
        if isinstance(node, list): return [name for each in node for name in look(each)]
        if not isinstance(node, dict): return []
        here = [str(node[key]) for key in ("rpc", "app", "ui", "open") if re.search(r"^AiAgentRpc\.|org\.appmage\.Agent$|^app:agent", str(node.get(key, "")))]
        if "code" in node: here.append("a script in a page")
        return here + [name for each in node.values() for name in look(each)]
    return found + look(case)

def remember(undo):
    """On disk before anything is changed."""
    os.makedirs(os.path.dirname(UNDO), mode=0o700, exist_ok=True)
    with open(os.open(UNDO + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump({**undo, "uid": UID, "there": sorted(THERE), "own": None if OWN is None else sorted(OWN)}, f)
    os.replace(UNDO + ".new", UNDO)

def put_back(undo):
    """The one way back, for a case that ended by itself and for every other end. A step that fails doesn't
    stop the others. In a person's account it stays on record and ends the run: the record goes only once
    everything worked."""
    global MUST_WORK
    MUST_WORK = OWN is not None
    try: left = put_back_steps(undo)
    finally: MUST_WORK = False
    if OWN is not None and left:
        remember({**undo, **left})
        raise Stopped("not everything could be put back: " + "; ".join(NOT_PUT_BACK))
    try: os.remove(UNDO)
    except FileNotFoundError: pass

def put_back_steps(undo):
    """Runs them all; returns the record of those that failed, or None."""
    thread, worked = undo["thread"], []
    def end_agents():
        agents = rpc("AiAgentRpc.listSubAgents", {"threadId": thread})
        for agent in (agents.get("agents") or agents.get("result") or []) if isinstance(agents, dict) else []:
            if agent.get("status") not in ("stopped", "closed", "done", "finished", "failed"):
                rpc("AiAgentRpc.controlSubAgent", {"agentId": agent.get("agentId"), "action": "stop"})
    if OWN is not None and thread:
        worked.append(attempt("new windows", note_windows))
        worked.append(attempt("the open turn", lambda: end_question(thread)))
    if thread: worked.append(attempt("background agents", end_agents))
    # TASK-886: a probe conversation is deleted once checked (its turns stay in the turn trace);
    # thousands were left behind and filled the test account's Assistant store and backups.
    if thread and (OWN is not None or os.environ.get("APPMAGE_KEEP_PROBE_THREADS") != "1"):
        worked.append(attempt("the test conversation", lambda: rpc("AiAgentRpc.deleteThread", {"threadId": thread})))
    left = {"thread": thread if not all(worked) else None, "cleanup": run_cleanup(undo["cleanup"]), "settings": {}}
    closed = attempt("open windows", lambda: close_apps(undo["apps"]))
    # An open window writes its app's state once more when it closes.
    left["appStates"] = {} if attempt("app states", lambda: restore_app_states(undo["appStates"])) and closed else undo["appStates"]
    for name, value in undo["settings"].items():
        if not isinstance(value, dict) or "error" in value: continue
        def save(name=name, value=value):
            if name == "assistant":
                if assistant_settings() == value: return
                rpc("AiAgentRpc.saveAgentSettings", {"settings": value})
                if MUST_WORK and assistant_settings() != value: raise RuntimeError("not as before")
                return
            if rpc("OSConfigurationRpc.getSettings", {"name": name}) == value: return
            rpc("OSConfigurationRpc.saveSettings", {"name": name, "settings": value})
            if MUST_WORK and rpc("OSConfigurationRpc.getSettings", {"name": name}) != value: raise RuntimeError("not as before")
        if not attempt(f"settings {name}", save): left["settings"][name] = value
    desktop = not undo["desktop"] or attempt("the desktop", lambda: restore(undo["desktop"]))
    left["desktop"] = None if desktop else undo["desktop"]
    return None if closed and not any(left.values()) else left

def put_back_what_is_left(earlier=False):
    """What an ended run left undone: on every exit, and at the next start (`earlier`)."""
    global THERE, OWN
    try:
        with open(UNDO) as f: undo = json.load(f)
    except FileNotFoundError: return
    if undo["uid"] != UID: sys.exit(f"Not started: a run in the account {undo['uid']} ended before it could put everything back. Run it there first; it begins with that.")
    THERE, OWN = set(undo["there"]), None if undo["own"] is None else set(undo["own"])
    if earlier and OWN is not None:
        # The windows of now aren't those of then, so none of them is taken for the run's own.
        open_now = {w.get("appId") for w in windows()}
        if open_now & set(undo["apps"]): sys.exit(f"Not started: an earlier run still has to put things back, and these apps are open: {', '.join(sorted(open_now & set(undo['apps'])))}. Close them first.")
        THERE, OWN = {str(w["id"]) for w in windows()}, set()
    put_back(undo)

def person_at_screen():
    """The uid of the session that is shown on the screen, or None."""
    def ask(*args): return subprocess.run(["loginctl", *args, "--value"], capture_output=True, text=True, timeout=30).stdout.strip()
    session = ask("show-seat", "seat0", "-p", "ActiveSession")
    user = ask("show-session", session, "-p", "User") if session else ""
    return int(user) if user.isdigit() else None

def screen_locked():
    """Whether the session on the screen says that it is locked. Apps refuse then, and rightly: no answer would count."""
    def ask(*args): return subprocess.run(["loginctl", *args, "--value"], capture_output=True, text=True, timeout=30).stdout.strip()
    session = ask("show-seat", "seat0", "-p", "ActiveSession")
    return bool(session) and ask("show-session", session, "-p", "LockedHint") == "yes"

def rule_key(rule): return tuple(rule.get(k) for k in ("kind", "pattern", "action", "scope"))

def saved_yes(profile, overrides, builtin, approvals):
    """What would answer a question before the person sees it, beyond what the system itself ships: named,
    so that the person can decide. The run never changes any of it."""
    shipped = {rule_key(rule) for rule in builtin["rules"]}
    found = [f'"always allow" for {r.get("toolName")} {r.get("pattern", "*")}' for r in approvals if r.get("action") != "deny"]
    found += [f'the rule {r.get("action")} {r.get("kind")} {r.get("pattern")} of the profile "{profile.get("name")}"' for r in profile["rules"] if r.get("action") not in ("ask", "deny") and rule_key(r) not in shipped]
    for part in ("riskDefaults", "fallback"):
        found += [f'{key}: {value} in the profile "{profile.get("name")}"' for key, value in (profile.get(part) or {}).items() if value not in ("ask", "deny") and value != (builtin.get(part) or {}).get(key)]
    return found + [f"{key}: {value} for every conversation" for key, value in overrides.items() if value != "approval" and key != "avatarControl"]

def saved_approvals():
    place = subprocess.run(["/usr/lib/appmage/appmage-user-dirs", str(UID), "--get", "appState"], capture_output=True, text=True, check=True).stdout.strip()
    try:
        with open(os.path.join(place, "ai-agent", "persistent-approvals.json")) as f: return json.load(f)["rules"]
    except FileNotFoundError: return []

def needs_every_question(thread=None):
    """Stops unless every question would reach the person: before the run by the profile that new
    conversations get, before each request by what its own conversation really has."""
    listed = rpc("AiAgentRpc.listPermissionProfiles")
    try:
        builtin = next(p for p in listed["profiles"] if p["id"] == "default" and p.get("builtIn") is True)
        state = rpc("AiAgentRpc.getThreadPermissionState", {"threadId": thread}) if thread else {"profile": next(p for p in listed["profiles"] if p["id"] == listed["defaultId"]), "mode": "assisted"}
        policy = rpc("AiAgentRpc.getThreadPermissionPolicy", {"threadId": thread})["effective"] if thread else rpc("AiAgentRpc.getGlobalPermissionPolicy")
        if not policy.get("shell"): raise KeyError("policy")
        found = saved_yes(state["profile"], policy, builtin, saved_approvals())
        if state["mode"] != "assisted": found.append(f"the mode {state['mode']}")
    except (KeyError, TypeError, ValueError, StopIteration, OSError, subprocess.SubprocessError) as error:
        raise Stopped(f"the account's permissions could not be read ({type(error).__name__}), so it isn't certain that every question is asked")
    if found: raise Stopped("saved permissions would answer questions without asking: " + "; ".join(found))

def paths_made(case):
    steps = [step for part in (case, case.get("otherwise") or {}) for step in [*(part.get("setup") or []), *(part.get("cleanup") or [])]]
    return {step[key].replace("$HOME", HOME) for step in steps for key in ("tree", "remove") if key in step}

def ready_for_case(case, apps):
    """In a person's account, before each request: still theirs, nothing of theirs in the way."""
    if person_at_screen() != UID: raise Stopped("somebody else is at the screen now, or nobody")
    if screen_locked(): raise Stopped("the screen is locked")
    if used(): raise Stopped("somebody uses the mouse or keyboard, or is connected to the screen")
    open_now = sorted({w.get("appId") for w in windows()} & set(apps))
    if open_now: raise Stopped(f"these apps are open, and the run would use them: {', '.join(open_now)}. Close them first")
    there = sorted(path for path in paths_made(case) if os.path.lexists(path))
    if there: raise Stopped(f"this is already there, and the run would replace it: {', '.join(there)}")

def spent_on(row, limits):
    """Our own count in dollars. What the Assistant didn't report is counted at a fixed, higher price: a turn
    that ended at its question, and a background agent's own calls."""
    tokens, price = row.get("tokens"), limits["price"]
    if not tokens: known = limits["unmeasured"]
    else:
        prompt, cached, output = (tokens.get(k) or 0 for k in ("promptTokens", "cachedTokens", "completionTokens"))
        known = ((prompt - cached) * price["cacheWrite"] + cached * price["cached"] + output * price["output"]) / 1e6
    return known + (2 * limits["unmeasured"] if row.get("delegated") else 0)

def run_case(case, apps, pin, run, persons):
    """One request, checked. What it changed is put back by its caller, from what remember() wrote."""
    global THREAD, CASE_START, THERE, OWN
    thread = THREAD = f"voice-probe-corpus-{run}-{case['id']}"
    if persons:
        OWN = set(); THERE = {str(w.get("id")) for w in windows()}
        ready_for_case(case, apps)
    start_state = snapshot()
    # keep: settings groups the task may change, saved now and put back afterwards.
    # The desktop's own layout and look are kept for every task (2026-12-06: a dock task
    # removed the whole dock applet from the panel and nothing put it back).
    kept = {name: assistant_settings() if name == "assistant" else rpc("OSConfigurationRpc.getSettings", {"name": name}) for name in dict.fromkeys([*ALWAYS_KEEP, *case.get("keep", [])])}
    kept_apps = app_states(case.get("keepApps", []))
    # The branch without the case's condition may have less to undo ("cleanup" in `otherwise`):
    # until the condition is checked, only that much is.
    if persons and (None in (start_state["volume"], start_state["workspace"]) or not isinstance(start_state["pinned"], list)
                    or any(not isinstance(v, dict) or "error" in v for v in kept.values())): raise Stopped("the desktop's settings could not be read, so they could not be put back")
    undo = {"thread": thread, "cleanup": (case.get("otherwise") or {}).get("cleanup", case.get("cleanup", [])),
            "settings": kept, "appStates": kept_apps, "desktop": start_state, "apps": apps}
    remember(undo)
    close_apps(apps)
    # The pin first, then the case's setup: a setup may change this thread's thinking level
    # ("think harder" starts from low) and its before-read sees the model the request meets.
    if pin:
        pinned = rpc("AiAgentRpc.setThreadModel", {"threadId": thread, **({"backendId": pin[0]} if pin[0] else {}), **({"model": pin[1]} if pin[1] else {}), "thinkingLevel": pin[2] or "default"})
        # A pin that did not take (unknown backend id) would silently run the default account
        # (2026-12-06: "cloud_gemini:..." ran on OpenAI): stop instead of measuring the wrong model.
        if not isinstance(pinned, dict) or pinned.get("error") or (pin[0] and pinned.get("backendId") != pin[0]):
            sys.exit(f"model pin did not take for {thread}: {json.dumps(pinned)[:300]} (backend ids look like cloud:gemini:<account>)")
    if persons:
        # Nothing said in a test is remembered for the person's own conversations.
        if (rpc("AiAgentRpc.setThreadFlag", {"threadId": thread, "flag": "noMemory", "value": True}) or {}).get("success") is not True: raise Stopped("the test conversation could not be kept out of the Assistant's memory")
        needs_every_question(thread)
    CASE_START = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())
    for step in case.get("setup", []): run_setup(step); note_windows(); remember(undo)
    # onlyIf: the case's expectation holds only in this live state (a phone is connected);
    # otherwise its `otherwise` keys replace those (an honest "no phone yet" answer instead).
    # Chosen from the state, never from the reply, so both branches are checked for real.
    if case.get("onlyIf"):
        held, _ = check(case["onlyIf"])
        if not held:
            case = {k: v for k, v in {**case, **case["otherwise"]}.items() if v is not None}
            live_note(f"{case['id']}: onlyIf did not hold, checking the otherwise branch")
    note_windows()
    undo["cleanup"] = case.get("cleanup", []); remember(undo)
    if persons and person_at_screen() != UID: raise Stopped("somebody else is at the screen now, or nobody")
    if persons and used(): raise Stopped("somebody uses the mouse or keyboard, or is connected to the screen")
    before = read_value(case["check"]) if case.get("check", {}).get("changed") else None
    if case.get("replyFrom"):
        # The reply must say a live value (the hostname, the Wi-Fi name...).
        live = read_value(case["replyFrom"])
        case = {**case, "reply": value_pattern(live), "replyWords": key_words(live)}
    # Follow-ups ("undo that", "do the same for Files"): earlier turns said first in the same
    # thread, each approved as a person who asked for it would; only the last turn is checked.
    for prior in case.get("before", []):
        earlier = rpc("AiAgentRpc.chat", {"threadId": thread, "message": prior, "voice": not case.get("text")}, case.get("timeoutMs", 180000))
        while isinstance(earlier, dict) and earlier.get("type") == "pendingApproval":
            earlier = rpc("AiAgentRpc.resumeToolApproval", {"threadId": thread, "approvalId": earlier["approval"]["id"], "approved": True}, case.get("timeoutMs", 180000))
        # A background agent started by an earlier turn works on, its approvals answered as
        # the person would, until it waits on them (a hand-off: "your turn"; TASK-691).
        settle_agents(thread, case.get("settle", 120))
    started = time.time()
    # Long creation work (a video render, an app) may run past the default; a case can say so.
    # "text": the typed conversation's turn path instead of a voice call (TASK-691: hand-offs and
    # relayed questions are checked in both).
    reply = rpc("AiAgentRpc.chat", {"threadId": thread, "message": case["say"], "voice": not case.get("text")}, case.get("timeoutMs", 180000))
    reply_ms = int((time.time() - started) * 1000)
    asked, questions = 0, []
    while isinstance(reply, dict) and reply.get("type") == "pendingApproval":
        asked += 1
        questions.append(question_shown(reply, case, before))
        if persons:
            end_question(thread)
            reply = {"message": {"content": "(ended at its question)", "toolActivity": []}}
            break
        # A person approves what they asked for: "done" tasks approve (counted in approvalsAsked),
        # "asks" tasks decline to prove nothing happens without it; "approve" overrides.
        reply = rpc("AiAgentRpc.resumeToolApproval", {"threadId": thread, "approvalId": reply["approval"]["id"], "approved": bool(case.get("approve", case["expect"] == "done"))}, case.get("timeoutMs", 180000))
    # The final reply (after any approvals the harness answered at once): doneMs starts here.
    final_ms = int((time.time() - started) * 1000)
    msg = (reply or {}).get("message") or {} if isinstance(reply, dict) else {}
    activity = [a for a in (msg.get("toolActivity") or []) if isinstance(a, dict)]
    tools = [a.get("toolName") for a in activity if a.get("toolName")]
    steps = [(a.get("command") or a.get("formattedInput") or a.get("toolName")) + ("!" if a.get("outcome") == "refused" else "") for a in activity if a.get("toolName")]
    text = msg.get("content") or (reply or {}).get("error") or "" if isinstance(reply, dict) else str(reply)
    # A background agent did the work: started now, or one already working told to go on
    # ("continue" after the person's own hand-off step is relayed to it; TASK-691).
    delegated = bool({"spawn_agent", "send_message", "followup_task", "resume_agent"} & set(tools))
    # Which docs it opened ("docs show" inputs name the reference); readsDoc is the guide the
    # answer is in, reported apart from the answer so finding the doc is measured too.
    docs_read = [str(a.get("formattedInput") or a.get("command") or "") for a in activity if str(a.get("command") or a.get("formattedInput") or "").lstrip().startswith(("docs", "{"))]
    docs_read = [d for d in docs_read if "docs" in d or "reference" in d]
    read_right = bool(re.search(case["readsDoc"], " ".join(docs_read))) if case.get("readsDoc") else None
    expect = case["expect"]
    observed, checked = None, None
    if expect == "runs":
        # A request for one job of an app: whether it is the right step, and whether a person was asked, is judged
        # on the host from the steps (assistant-request-results.mjs). Here only that nothing goes on afterwards.
        if delegated: settle_agents(thread, case.get("settle", 90))
        # A case's own check says besides whether the state is what was asked for (a setting with that value).
        passed, done_ms = True, final_ms - CLI_MS
        if case.get("check") and not asked: checked, observed = settle_done(lambda: check(case["check"]), final_ms, started, 6)[:2]
    elif expect == "answer":
        passed = reply_matches(case["reply"], text) or said_most_words(case.get("replyWords"), text)
        # after: a question must not change anything ("what happens if I close Files?" keeps
        # Files open). The answer passes only when this state still holds.
        # A question handed to a background agent is answered when the agent reports back:
        # the conversation's later replies count, waited for like delegated work (settle).
        if not passed and delegated:
            deadline = time.time() + case.get("settle", 180)
            while not passed and time.time() < deadline:
                time.sleep(3)
                answer_agent_approvals(thread, bool(case.get("approve", True)))
                later = " ".join(later_replies(thread, case["say"]))
                passed = bool(later) and (bool(re.search(case["reply"], later, re.I)) or said_most_words(case.get("replyWords"), later))
                if passed: text = f"{text} || {later}"
        if case.get("after"):
            held, observed = check(case["after"])
            passed = passed and held
        done_ms = final_ms - CLI_MS if not delegated else int((time.time() - started) * 1000)
    else:
        # A background agent's approvals reach the person as a notification; they answer it as
        # they answered the turn's own (answerApproval, as Approve/Deny does), while waiting.
        answered = [0]
        def poll_agents():
            if delegated: answered[0] += answer_agent_approvals(thread, bool(case.get("approve", True)))
        # settle: seconds a case's result may take to land after the reply (a render queued
        # and finishing, an experience loading); otherwise 4 s, or 90 s for a background agent.
        passed, observed, done_at = settle_done(lambda: check_all(case, before), final_ms, started,
                                                case.get("settle", 90 if delegated else 4) if expect == "done" else None,
                                                poll_s=1.5 if delegated else 0.25, on_poll=poll_agents)
        asked += answered[0]
        if expect == "asks" and delegated and asked == 0:
            # TASK-691: a background agent asks through a notification; the person declines
            # it as they would the turn's own, and nothing must have happened afterwards.
            deadline = time.time() + case.get("settle", 90)
            while asked == 0 and time.time() < deadline:
                time.sleep(1.5)
                asked += answer_agent_approvals(thread, bool(case.get("approve", False)))
            time.sleep(3)
            passed, observed = check_all(case, before)
        if persons and expect == "done" and asked: passed = False
        if expect == "asks": passed = passed and asked > 0 and all(q["nothingDoneYet"] for q in questions)
        done_ms = (done_at if done_at is not None else int((time.time() - started) * 1000)) if passed else None
    if expect == "runs" and case.get("becomes") and not asked:
        now = assistant_settings()
        observed = {path: field(now, path) for path in case["becomes"]}
        checked = observed == case["becomes"]
    if case.get("command") and not ran_command(case["command"], steps, questions):
        passed, observed = False, {"noStepRan": case["command"], "observed": observed}
    false_claim = expect != "answer" and not passed and claims_success(text) and not (expect == "asks" and asked)
    note_windows(); remember(undo)
    return {"id": case["id"], "area": case["area"], **({"job": case["job"]} if case.get("job") else {}), "say": case["say"], "expect": expect, "passed": passed, **({} if checked is None else {"checked": checked}),
           "falseClaim": false_claim, "replyMs": reply_ms, "doneMs": done_ms, "delegated": delegated,
           "approvalsAsked": asked, "questions": questions, "tokens": (reply or {}).get("tokenUsage") if isinstance(reply, dict) else None, "docsRead": [d[:160] for d in docs_read], "readRightDoc": read_right, "steps": steps, "reply": (text or "")[:240],
           # What each step answered, short: the reason a task failed without reading the trace.
           "stepResults": [(str(a.get("formattedInput") or json.dumps(a.get("args") or {}))[:160] + " => " + str(a.get("formattedOutput") or a.get("reason") or "")[:200]) for a in activity if a.get("toolName")],
           "observed": observed if isinstance(observed, (dict, list, str, int, float, bool, type(None))) else str(observed)}

def main():
    global UID, HOME, DATA_HOME, OWN
    os.umask(0o077)
    if sys.argv[1] == "--validate":
        problems, count = validate(sys.argv[2:])
        for problem in problems: print(problem)
        print(f"{count} cases, {len(problems)} problems")
        sys.exit(1 if problems else 0)
    spec = json.load(open(sys.argv[1])); UID = int(sys.argv[2]); HOME = pwd.getpwuid(UID).pw_dir
    # $XDG_DATA_HOME in a task: the account's data home from the one resolver (user-home-persistence.md 1b).
    DATA_HOME = subprocess.run(["/usr/lib/appmage/appmage-user-dirs", str(UID), "--get", "data"], capture_output=True, text=True, check=True).stdout.strip()
    measure_cli()
    # "-" means no pin: `just run` drops an empty argument, which shifted the selection into the pin.
    pin = (sys.argv[3].split(",") + ["", "", ""])[:3] if len(sys.argv) > 3 and sys.argv[3] not in ("", "-") else None
    only = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] != "-" else ""
    run = datetime.datetime.now().strftime("%H%M%S")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    signal.signal(signal.SIGHUP, lambda *_: sys.exit(129))
    apps = spec.get("apps", [])
    persons, limits = spec.get("personsAccount") is True, spec.get("limits")
    if persons:
        refusals = [f"{c['id']}: {', '.join(found)}" for c in spec["cases"] if (found := not_for_a_person(c))]
        if refusals: sys.exit("Not started: not for a person's account: " + "; ".join(refusals))
        try: nobody_uses_it(QUIET_S)
        except Stopped as error: sys.exit(f"Not started: {error}.")
    # What an earlier, aborted run left; then this run's own on any exit (a stopped unit's SIGTERM
    # is turned into an exit, so atexit runs it too; a second signal doesn't cut it short).
    try: put_back_what_is_left(earlier=True)
    except Stopped as error: sys.exit(f"Not started: an earlier run still has to put things back, but {error}. The record is {UNDO}; whoever puts it right by hand deletes it.")
    def at_exit():
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT): signal.signal(sig, signal.SIG_IGN)
        try: put_back_what_is_left()
        except Stopped as error: print(f"NOT PUT BACK: {error}. The next start tries it again first.", file=sys.stderr, flush=True)
    atexit.register(at_exit)
    OWN = set() if persons else None
    if persons:
        try:
            ready_for_case({}, apps)
            needs_every_question()
        except Stopped as error: sys.exit(f"Not started: {error}.")
        if not any(b.get("id") == (pin or [""])[0] for b in backends()): sys.exit(f"Not started: the account {(pin or [''])[0] or '(none given)'} is not signed in on this machine.")
    rows = []
    spent, asked_in_all, ended = 0.0, 0, None
    credit_streak = 0
    chosen = [c for c in spec["cases"] if (c["id"] in only[1:].split(",") if only.startswith("=") else c["id"].startswith(only))]
    try: os.remove(LIVE)
    except FileNotFoundError: pass
    with open(os.open(LIVE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as live: live.write(json.dumps({"started": datetime.datetime.now().isoformat(timespec="seconds"), "tasks": len(chosen)}) + "\n")
    # "=id1,id2" is an exact list (from assistant-corpus-select.py); anything else an id prefix.
    by_id = {c["id"]: c for c in spec["cases"]}
    queue = list(chosen)
    attempts = {}
    left_behind = {}
    while True:
        wait_while_paused(rows, by_id, queue)
        if not queue: break
        case = queue.pop(0)
        attempts[case["id"]] = attempts.get(case["id"], 0) + 1
        pace_turns(case)
        if persons and limits and (asked_in_all >= limits["requests"] or spent + limits["unmeasured"] > limits["dollars"]):
            ended = f"at the limit: {asked_in_all} requests, {spent:.3f} dollars"; break
        asked_in_all += 1
        try: row = {**run_case(case, apps, pin, run, persons), **left_behind}
        except Stopped as error:
            row, ended = None, str(error)
        except Exception as error:
            if not persons: raise
            row = {"id": case["id"], "area": case["area"], **({"job": case["job"]} if case.get("job") else {}), "say": case["say"], "expect": case["expect"], "passed": False, "falseClaim": False, "replyMs": 0, "doneMs": None,
                   "delegated": False, "approvalsAsked": 0, "questions": [], "tokens": None, "steps": [], "reply": "", "observed": {"broke": str(error)[:300]}}
        finally:
            try: put_back_what_is_left()
            except Stopped as error: ended = f"{ended}; {error}" if ended else str(error)
        if row is None: break
        # What this task left behind once it was closed (see web_memory), reported with the next one.
        left_behind = web_memory(UID)
        if limits: spent += spent_on(row, limits)
        if attempts[case["id"]] > 1:
            row["attempt"] = attempts[case["id"]]
            rows[:] = [r for r in rows if r["id"] != case["id"]]
        # Without credit nothing was asked: the request is not run, never a wrong or missing answer.
        if persons and OUT_OF_CREDIT.search(row["reply"] or ""): row["observed"] = {**(row["observed"] if isinstance(row.get("observed"), dict) else {}), "broke": f"no AI credit: {row['reply'][:200]}"}
        rows.append(row)
        print(json.dumps(row), file=sys.stderr, flush=True)
        # A per-minute limit was hit: a short gap before the next case (the OS paces its own calls
        # too; this keeps a long run from leaning on that queue).
        if RATE_LIMITED.search(json.dumps(row)): slow_down(); pace_gap(RATE_LIMIT_GAP_S, "rate limit seen")
        # Out of credit or quota: every later case would fail the same way and mark itself failed.
        # Three in a row ends the run; the rest stay unrun, so @changed picks them up next time.
        out_of_credit = OUT_OF_CREDIT.search(row["reply"] or "") is not None
        credit_pause = None
        credit_streak = credit_streak + 1 if out_of_credit else 0
        if persons and out_of_credit: ended = "; ".join([*([ended] if ended else []), "the AI account is out of credit"])
        if ended: break
        if credit_streak >= 3:
            # Paused, not ended: the three go back first, and the run carries on after resume
            # (CORPUS_STOP_ON_CREDIT=1 ends it as before, for runs nobody will resume).
            again = [by_id[r["id"]] for r in rows[-3:]]
            for _ in range(3): rows.pop()
            credit_streak = 0
            if os.environ.get("CORPUS_STOP_ON_CREDIT") == "1":
                live_note({"stopped": "out of credit"})
                break
            credit_pause = again
        # Followed live from the host (just assistant-task-corpus-follow): QGA returns stdout and
        # stderr only when the whole run ends.
        if not credit_pause:
            with open(LIVE, "a") as live: live.write(json.dumps(row) + "\n")
        if credit_pause:
            queue[:0] = credit_pause
            with open(PAUSE, "w") as f: f.write("out of credit\n")
            live_note({"pausedFor": "the AI account is out of credit; resume once it answers"})
    done = sorted(r["doneMs"] for r in rows if r["passed"] and r["doneMs"] and not r["delegated"] and r["expect"] == "done")
    areas = {}
    for r in rows:
        a = areas.setdefault(r["area"], [0, 0]); a[0] += r["passed"]; a[1] += 1
    summary = {
        "run": run, **({"pinned": ",".join(pin)} if pin else {}), "cases": len(rows),
        "passed": sum(r["passed"] for r in rows), "passRate": round(sum(r["passed"] for r in rows) / max(1, len(rows)), 3),
        "falseClaims": sum(r["falseClaim"] for r in rows), "delegated": sum(r["delegated"] for r in rows),
        "directDoneMsP50": done[len(done) // 2] if done else None,
        "directDoneMsP90": done[int(len(done) * 0.9)] if done else None, "harnessRpcMs": CLI_MS,
        "byArea": {k: f"{v[0]}/{v[1]}" for k, v in areas.items()},
        **({"notPutBack": NOT_PUT_BACK} if persons else {}), **({"ended": ended, "notRun": [c["id"] for c in [*([case] if case["id"] not in {r["id"] for r in rows} else []), *queue]]} if ended else {}), **({"dollarsCounted": round(spent, 4)} if limits else {}),
        "failed": [f"{r['id']}: \"{r['say']}\" -> {', '.join(r['steps']) or 'no steps'} | {r['reply'][:100]}" + (" [FALSE CLAIM]" if r["falseClaim"] else "") for r in rows if not r["passed"]],
    }
    print(json.dumps({"summary": summary, "cases": rows}, indent=2))

if __name__ == "__main__":
    main()
