"""One honest percentage for every installation path (erase, encrypted, coexist, reinstall,
portable USB): appmage-installerd's progress model.

Rules (installation-and-cloud-init.md §8.1):
- One overall number. Every phase declares its weight up front in bytes the target has to take;
  work that writes next to nothing has a small fixed weight. Nothing restarts at 0.
- It follows bytes the target drive has ACCEPTED (/proc/diskstats), not bytes handed to the page
  cache: a copy that is only in memory has not moved the bar, so the final flush is part of the
  copy's own share instead of a pause at the end of it.
- It never goes down, is at most 99 while anything is left to do, and is 100 only together with
  success.
- No invented movement: when nothing moves, "idleSeconds" grows and the window says in words what
  is being waited for ("activity").

Reporter state goes to one tmpfs file through `write`, so a window that is closed and opened
again reads the same number.
"""
import pathlib
import threading
import time

MIB = 1024 * 1024
# What a phase that writes almost nothing counts for, in bytes of writing.
SMALL_WORK = 48 * MIB
SECTOR = 512

# What the installer is waiting for while the number stands still.
WORKING, WRITING, FLUSHING = "working", "writing", "flushing"


def sectors_written(name, stats_path="/proc/diskstats"):
    """Sectors the block device NAME (a disk or one partition) has completed writing, or None."""
    try:
        for line in pathlib.Path(stats_path).read_text().splitlines():
            fields = line.split()
            if len(fields) > 9 and fields[2] == name:
                return int(fields[9])
    except (OSError, ValueError):
        pass
    return None


class Phase:
    __slots__ = ("key", "label", "weight", "step")

    def __init__(self, key, label, weight, step=None):
        self.key, self.label, self.weight, self.step = key, label, max(1, int(weight)), step


class InstallProgress:
    """prepare() says the install has begun; plan() then names its phases in the order they run.
    Until the plan is known there are no steps and no number (stepTotal 0). Phases next to each
    other with the same label are one "Step X of Y" for the person. `write(payload)` stores a
    payload; `clock` only ever moves forward."""

    def __init__(self, write, clock=time.monotonic):
        self._write, self._clock = write, clock
        self._lock = threading.Lock()
        self.phases, self.step_total, self.total = [], 0, 1
        self._index, self._fraction, self._activity = 0, 0.0, WORKING
        self._percent, self._units, self._moved_at = 0, 0.0, clock()

    def prepare(self, label):
        with self._lock:
            self.phases = [Phase("prepare", label, SMALL_WORK, step=0)]
            self._moved_at = self._clock()
            self._write(self._payload())

    def plan(self, phases):
        with self._lock:
            self.phases = self.phases[:1] + list(phases)
            step, last = -1, None
            for phase in self.phases:
                if phase.label != last:
                    step, last = step + 1, phase.label
                phase.step = step
            self.step_total = step + 1
            self.total = sum(phase.weight for phase in self.phases)
            self._write(self._payload())

    @property
    def percent(self):
        return self._percent

    def _position(self, key):
        for index, phase in enumerate(self.phases):
            if phase.key == key:
                return index
        raise KeyError(key)

    def start(self, key, activity=WORKING):
        """KEY begins; everything before it is done (a phase this install skipped counts as done)."""
        self._set(self._position(key), 0.0, activity)

    def update(self, fraction, activity=None):
        """The current phase is at FRACTION (0..1) of its own work."""
        self._set(self._index, min(1.0, max(0.0, float(fraction))), activity or self._activity)

    def done(self):
        self._set(self._index, 1.0, self._activity)

    def _set(self, index, fraction, activity):
        with self._lock:
            if index < self._index:
                return   # phases only go forward
            if index == self._index:
                fraction = max(fraction, self._fraction)
            self._index, self._fraction, self._activity = index, fraction, activity
            units = sum(phase.weight for phase in self.phases[:index]) + self.phases[index].weight * fraction
            if units > self._units:
                self._units, self._moved_at = units, self._clock()
            # 100 is said only by finish(): everything measured is at most 99.
            self._percent = max(self._percent, min(99, int(self._units * 100 / self.total)))
            self._write(self._payload())

    def _payload(self, **extra):
        phase = self.phases[self._index]
        return {"stepIndex": phase.step, "stepTotal": self.step_total, "label": phase.label, "percent": self._percent,
                "activity": self._activity, "movedAt": round(self._moved_at, 1),
                "complete": False, "success": None, "error": None, "result": None, **extra}

    def finish(self, result, label="Finishing installation"):
        """The installation succeeded: the only way to 100."""
        with self._lock:
            self._percent = 100
            self._index, self._fraction = len(self.phases) - 1, 1.0
            self._write(self._payload(label=label, complete=True, success=True, result=result))


def with_idle_seconds(payload, clock=time.monotonic):
    """PAYLOAD for the window: how long nothing has moved, counted now (a blocking step writes no
    payload of its own). movedAt is this boot's monotonic clock, so it stays inside the daemon."""
    if not payload or "movedAt" not in payload:
        return payload
    answer = dict(payload)
    moved_at = answer.pop("movedAt")
    if not answer.get("complete"):
        answer["idleSeconds"] = max(0, int(clock() - float(moved_at)))
    return answer


class WriteMeter:
    """How much of EXPECTED bytes the device has really taken since the meter was made."""

    def __init__(self, device_name, expected, read=sectors_written):
        self.name, self.expected, self._read = device_name, int(expected), read
        self._before = read(device_name)

    def fraction(self):
        """0..1, or None when the kernel does not count writes for this device."""
        now = self._read(self.name)
        if self._before is None or now is None or self.expected <= 0:
            return None
        return min(1.0, max(0.0, (now - self._before) * SECTOR / self.expected))
