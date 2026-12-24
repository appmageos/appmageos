"""A program in a Box is offered window protocols only; the compositor decides by where the program runs."""
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

PLUGIN = pathlib.Path(__file__).resolve().parents[1] / "subsystems/wayfire-remote"
CAPTURE = PLUGIN / "src/capture/appmage-capture.cpp"


@unittest.skipUnless(shutil.which("g++"), "needs g++")
class ClientPolicy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.scratch.cleanup)
        cls.tool = pathlib.Path(cls.scratch.name) / "policy"
        subprocess.run(["g++", "-std=c++17", "-Wall", "-Werror", "-o", str(cls.tool), str(PLUGIN / "tests/client-policy-test.cpp")], check=True)

    def test_who_is_in_a_container(self):
        with tempfile.TemporaryDirectory() as name:
            lines = {"self": "NSpid:\t100\n", "200": "NSpid:\t200\n",  # an app of the session, a system service
                     "300": "NSpid:\t300\t7\n",                        # a Box: Linux, Windows or Android
                     "303": ""}                                         # cannot be told
            for pid, nspid in lines.items():
                (pathlib.Path(name) / pid).mkdir()
                (pathlib.Path(name) / pid / "status").write_text(f"Name:\tx\nPid:\t1\n{nspid}Threads:\t1\n")
            expected = {"200": "host", "300": "contained", "303": "contained", "999": "contained", "0": "contained"}
            for pid, verdict in expected.items():
                said = subprocess.run([self.tool, name, pid], capture_output=True, text=True, check=True).stdout.strip()
                self.assertEqual(said, verdict, pid)
        own = subprocess.run([self.tool, "/proc", str(os.getpid())], capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(own, "host", "the real /proc")

    def test_every_box_has_a_pid_namespace_of_its_own(self):
        boxes = pathlib.Path(__file__).resolve().parents[1] / "subsystems/web-runtime/apps/machines/src/server/services/machines/boxes"
        for source in boxes.glob("*.js"):
            self.assertNotRegex(source.read_text(), r"--pid[= \"',]+(?:host|container)", source.name)

    def test_a_container_is_offered_no_privileged_protocol(self):
        offered = subprocess.run([self.tool, "--globals"], capture_output=True, text=True, check=True).stdout.split()
        self.assertIn("xdg_wm_base", offered)
        for name in offered:
            self.assertNotRegex(name, r"virtual|data_control|input_method|screencopy|capture|export_dmabuf|layer_shell|foreign_toplevel|output_management|"
                                      r"output_power|gamma|session_lock|input_inhibit|security_context|shortcuts_inhibit|transient_seat|wayfire|zwf_|keyboard_grab|idle_notif", name)

    def test_the_compositor_asks_where_a_client_runs_before_anything_else(self):
        source = CAPTURE.read_text()
        body = re.search(r"bool global_filter\(.*?\n}\n", source, re.S).group(0)
        self.assertLess(body.index("contained"), body.index("restrict_clients"), "a switch for capture never opens a Box")
        self.assertIn("CONTAINER_GLOBALS", body)


if __name__ == "__main__":
    unittest.main()
