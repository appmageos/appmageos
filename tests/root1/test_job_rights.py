"""A job's worker gives up the rights to act as another account before it does anything, except in the one job that reads a
file with the rights of the person who hands it over. On the old code rclone and restic had them in every job."""
import importlib.machinery, importlib.util, pathlib, re, subprocess, sys, unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[2]
LIB = ROOT / "mkosi.extra/usr/lib/appmage"
sys.path[:0] = [str(LIB), str(ROOT / "tests/root1")]
from dbus_isolation import fake_dbus_module
sys.modules.setdefault("dbus", fake_dbus_module())

NAMES = {5: "KILL", 6: "SETGID", 7: "SETUID"}
# As in the unit: root with these rights ambient, and no new privileges. The child is a plain program that root starts.
CHILD = """
import ctypes, importlib.machinery, importlib.util, subprocess, sys
sys.path[:0] = [{lib!r}, {tests!r}]
from dbus_isolation import fake_dbus_module
sys.modules["dbus"] = fake_dbus_module()
loader = importlib.machinery.SourceFileLoader("job_worker", {worker!r})
worker = importlib.util.module_from_spec(importlib.util.spec_from_loader("job_worker", loader)); loader.exec_module(worker)
libc = ctypes.CDLL(None)
assert not libc.prctl(38, 1, 0, 0, 0)
show = lambda: print(subprocess.run(["cat", "/proc/self/status"], capture_output=True, text=True, check=True).stdout)
show(); worker.give_up_person_rights(); show()
"""


def load():
    loader = importlib.machinery.SourceFileLoader("job_worker_rights", str(LIB / "appmage-job-worker"))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


class JobRightsTests(unittest.TestCase):
    def test_a_program_started_afterwards_has_none_of_them_in_any_set(self):
        code = CHILD.format(lib=str(LIB), tests=str(ROOT / "tests/root1"), worker=str(LIB / "appmage-job-worker"))
        user_ns = ["unshare", "--user", "--map-root-user"]
        if subprocess.run([*user_ns, "true"], capture_output=True).returncode:
            self.skipTest("no user namespaces here")
        run = subprocess.run([*user_ns, "setpriv", "--inh-caps", "+all", "--ambient-caps", "+all", sys.executable, "-c", code],
                             capture_output=True, text=True, timeout=60)
        self.assertEqual(0, run.returncode, run.stderr)
        sets = [int(value, 16) for value in re.findall(r"^Cap(?:Inh|Prm|Eff|Amb):\s*(\w+)$", run.stdout, re.M)]
        self.assertEqual(8, len(sets))
        for bit, name in NAMES.items():
            self.assertEqual([1] * 4 + [0] * 4, [value >> bit & 1 for value in sets], name)
        self.assertTrue(all(value >> 1 & 1 for value in sets), "the other rights stay (CAP_DAC_OVERRIDE)")

    def test_only_the_job_that_reads_as_the_person_keeps_them(self):
        worker = load()
        self.assertEqual({"storage.shared.add-model"}, worker.ACTS_AS_PERSON & set(worker.HANDLERS))
        for kind in worker.HANDLERS:
            steps = []
            store = mock.Mock(begin=lambda *_, kind=kind: {"state": "running", "kind": kind, "metadata": {}})
            with self.subTest(kind=kind), mock.patch.object(worker, "JobStore", return_value=store), \
                    mock.patch.object(worker.signal, "signal"), mock.patch.object(worker, "valid_job_id", return_value=True), \
                    mock.patch.object(worker.sys, "argv", ["worker", "x"]), \
                    mock.patch.object(worker, "give_up_person_rights", side_effect=lambda: steps.append("gave up")), \
                    mock.patch.dict(worker.HANDLERS, {kind: lambda *_: steps.append("ran") or True}):
                self.assertEqual(0, worker.main())
                self.assertEqual(["ran"] if kind in worker.ACTS_AS_PERSON else ["gave up", "ran"], steps)

    def test_a_worker_that_cannot_give_them_up_does_nothing(self):
        worker, ran, said = load(), [], []
        store = mock.Mock(begin=lambda *_: {"state": "running", "kind": "diagnostic.wait", "metadata": {}},
                          update=lambda _id, **changes: said.append(changes.get("state")))
        with mock.patch.object(worker, "JobStore", return_value=store), mock.patch.object(worker.signal, "signal"), \
                mock.patch.object(worker, "valid_job_id", return_value=True), mock.patch.object(worker.sys, "argv", ["worker", "x"]), \
                mock.patch.object(worker, "give_up_person_rights", side_effect=OSError(1, "capset")), \
                mock.patch.dict(worker.HANDLERS, {"diagnostic.wait": lambda *_: ran.append(1) or True}):
            self.assertEqual(1, worker.main())
        self.assertEqual(([], "failed"), (ran, said[-1]))


if __name__ == "__main__":
    unittest.main()
