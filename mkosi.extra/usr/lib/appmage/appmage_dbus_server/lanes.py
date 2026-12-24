"""Slow Root1 methods run beside the main loop, never on it.

Root1 has one main loop that receives every request. A method that waits there (a program, the
network, a person at a password question) makes everyone else wait too. So a slow method has a lane
in ``authorization.LANES``: one worker thread for one area (updates, subsystems, storage, ...). The
methods of one area run one after another, as they always did; the areas do not wait for each other.

The system bus connection belongs to the main loop. Code that needs it (who is calling, a question
to polkit) goes through ``on_main``, which hands it over and waits for the answer.
"""
from __future__ import annotations

import queue
import threading
from concurrent.futures import Future

_here = threading.local()
# How long a worker waits for the main loop, which itself never waits long.
MAIN_LOOP_SECONDS = 60


def _idle_add(work):
    from gi.repository import GLib
    GLib.idle_add(work)


def on_main(work):
    """WORK's result, from the main loop. Called on the main loop (or in a test) it just runs."""
    post = getattr(_here, "post", None)
    if post is None:
        return work()
    answer = Future()

    def run():
        try:
            answer.set_result(work())
        except Exception as error:  # noqa: BLE001 - raised again in the worker
            answer.set_exception(error)
        return False

    post(run)
    return answer.result(timeout=MAIN_LOOP_SECONDS)


def tell_main(work):
    """Run WORK on the main loop without waiting for it (a signal). In order with the lane's answers."""
    post = getattr(_here, "post", None)
    if post is None:
        work()
    else:
        post(lambda: work() and False)


class Lanes:
    def __init__(self, post=_idle_add):
        self._post = post
        self._lock = threading.Lock()
        self._queues = {}
        self._shared = {}
        self._waiting = {}

    def busy(self, lane):
        """Whether LANE has work, running or waiting."""
        with self._lock:
            return self._waiting.get(lane, 0) > 0

    def run(self, lane, work, reply, error, shared=None):
        """Run WORK in LANE; REPLY or ERROR is called on the main loop. Callers that ask for the same
        SHARED work while it has not finished get that one result."""
        with self._lock:
            if shared is not None:
                if shared in self._shared:
                    self._shared[shared].append((reply, error))
                    return
                self._shared[shared] = [(reply, error)]
            self._waiting[lane] = self._waiting.get(lane, 0) + 1
            waiting = self._queues.get(lane)
            if waiting is None:
                waiting = self._queues[lane] = queue.SimpleQueue()
                threading.Thread(target=self._serve, args=(lane, waiting), name=f"root1-{lane}", daemon=True).start()
        waiting.put((work, reply, error, shared))

    def _serve(self, lane, waiting):
        _here.post = self._post
        while True:
            work, reply, error, shared = waiting.get()
            try:
                value, failed = work(), False
            except Exception as problem:  # noqa: BLE001 - every failure goes back to the caller
                value, failed = problem, True
            with self._lock:
                self._waiting[lane] -= 1
                callers = self._shared.pop(shared) if shared is not None else [(reply, error)]
            for answer, refuse in callers:
                self._answer(refuse if failed else answer, value)

    def _answer(self, answer, value):
        def run():
            answer(value)
            return False
        self._post(run)
