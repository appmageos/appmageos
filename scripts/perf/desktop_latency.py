"""From an input to the picture on the screen, for `just desktop-latency`.

The screen is first left alone until nothing is drawn. Then one real key or click goes in through a virtual device, and the
kernel's display events say when new pictures reached the screen. The first one is the visible reaction; the run of pictures
that follows is the animation, and it is over once nothing new came for QUIET seconds. If the screen never gets quiet,
something keeps drawing: that is a finding of its own, and no reaction time is made up for it."""
import fcntl, os, struct, time

QUIET = 0.25
KEYS = {"ESC": 1, "BACKSPACE": 14, "TAB": 15, "ENTER": 28, "LEFTCTRL": 29, "LEFTSHIFT": 42, "LEFTALT": 56, "SPACE": 57, "UP": 103, "LEFT": 105, "RIGHT": 106, "DOWN": 108, "DELETE": 111, "LEFTMETA": 125, "SLASH": 53, "SEMICOLON": 39, "VOLUMEUP": 115, "VOLUMEDOWN": 114, "BRIGHTNESSDOWN": 224, "BRIGHTNESSUP": 225}
for row, first in (("QWERTYUIOP", 16), ("ASDFGHJKL", 30), ("ZXCVBNM", 44), ("1234567890", 2)): KEYS.update({c: first + i for i, c in enumerate(row)})
EV_SYN, EV_KEY, EV_REL, EV_ABS, WHEEL, LEFT, RIGHT = 0, 1, 2, 3, 8, 272, 273


def reaction(pictures, at, until, gone=0.0):
    """What the screen did after an input at `at`, from the picture times: all in milliseconds.

    reactionMs: to the first new picture; doneMs: to the last one of the run; longestGapMs: the longest pause inside the run
    (a smooth 60 Hz animation has 17). None for reactionMs: nothing on the screen changed."""
    after = [t for t in pictures if at + gone < t <= until]
    if not after: return {"reactionMs": None, "doneMs": None, "longestGapMs": None, "pictures": 0}
    run = [after[0]]
    for t in after[1:]:
        if t - run[-1] > QUIET: break
        run.append(t)
    gaps = [b - a for a, b in zip(run, run[1:])]
    return {"reactionMs": round((run[0] - at) * 1000), "doneMs": round((run[-1] - at) * 1000), "longestGapMs": round(max(gaps, default=0) * 1000), "pictures": len(run)}


def is_quiet(pictures, now, seconds=1.0, allowed=2):
    """nothing is being drawn: at most a clock tick or a cursor blink in the last second"""
    return sum(now - seconds <= t <= now for t in pictures) <= allowed


# What we aim for, in ms: (first visible reaction, finished, longest pause inside the animation). Our proposal, not the owner's numbers.
TARGETS = {"panel": (100, 150, 33), "key": (100, None, 33), "window": (100, None, 33), "switch": (100, None, 33), "motion": (None, None, 33), "warm start": (300, None, None), "cold start": (1000, None, None)}


def summary(samples):
    """the rounds of one action: median and slowest, and which target the median or, for pauses, the slowest round misses"""
    good = [s for s in samples if s.get("reactionMs") is not None]; kind = samples[0]["kind"]; out = {"action": samples[0]["action"], "kind": kind, "rounds": len(samples), "noReaction": len(samples) - len(good), "misses": []}
    for field, target in zip(("reactionMs", "doneMs", "longestGapMs"), TARGETS[kind]):
        v = sorted(s[field] for s in good if s.get(field) is not None)
        if not v: continue
        out[field] = [round((v[(len(v) - 1) // 2] + v[len(v) // 2]) / 2), v[-1]]
        if target is not None and out[field][field == "longestGapMs"] > target: out["misses"].append(field)
    if out["noReaction"]: out["misses"].append("noReaction")
    return out


class Input:
    """one virtual keyboard and one virtual mouse; every call returns the moment the deciding event went in"""

    def __init__(self):
        self.keyboard = self._device(b"desktop-latency-keyboard", sorted(set(KEYS.values())), False)
        self.mouse = self._device(b"desktop-latency-mouse", [LEFT, RIGHT], True); time.sleep(1.2)

    @staticmethod
    def _device(name, keys, pointer):
        code = lambda n, size: 1 << 30 | size << 16 | 0x55 << 8 | n
        f = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK); fcntl.ioctl(f, code(100, 4), EV_KEY); top = [0] * 64
        for k in keys: fcntl.ioctl(f, code(101, 4), k)
        if pointer:
            fcntl.ioctl(f, code(100, 4), EV_REL); fcntl.ioctl(f, code(102, 4), WHEEL); fcntl.ioctl(f, code(100, 4), EV_ABS)
            for axis in (0, 1): fcntl.ioctl(f, code(103, 4), axis); top[axis] = 65535
        os.write(f, struct.pack("80sHHHHi", name, 3, 1, 1, 1, 0) + struct.pack("64i", *top) + bytes(768)); fcntl.ioctl(f, 0x55 << 8 | 1)
        return f

    @staticmethod
    def _send(f, *events):
        at = time.monotonic(); os.write(f, b"".join(struct.pack("llHHi", 0, 0, *e) for e in (*events, (EV_SYN, 0, 0)))); return at

    def key(self, combo):
        """"LEFTMETA+SPACE": the time of the last key going down"""
        codes = [KEYS[k] for k in combo.split("+")]
        for k in codes: at = self._send(self.keyboard, (EV_KEY, k, 1)); time.sleep(.012)
        for k in reversed(codes): self._send(self.keyboard, (EV_KEY, k, 0)); time.sleep(.004)
        return at

    def move(self, x, y):
        """to a place given as fractions of the screen"""
        return self._send(self.mouse, (EV_ABS, 0, round(x * 65535)), (EV_ABS, 1, round(y * 65535)))

    def click(self, button=LEFT):
        """where the pointer already is: the time the button is let go, which is what a web page calls a click"""
        self._send(self.mouse, (EV_KEY, button, 1)); time.sleep(.03); return self._send(self.mouse, (EV_KEY, button, 0))

    def wheel(self, steps): return self._send(self.mouse, (EV_REL, WHEEL, steps))
