"""Offline provider tests. Never start a paid job here."""
import runpy
import unittest
from unittest.mock import patch

class Campaign(unittest.TestCase):
    def test_candidate_packages_and_browser_only_switch(self):
        from pathlib import Path
        soup = 'libsoup3-3.8.1-1.1-x86_64.pkg.tar.zst'
        self.assertEqual(self.api["SOUP"], soup)
        self.assertEqual(self.api["RICE"], "appmage-librice-0.4.3-3-x86_64.pkg.tar.zst")
        self.assertEqual(self.api["PKG"], 'webkitgtk-6.0-2.54.5-1.4-x86_64.pkg.tar.zst')
        for path in ["scripts/just/webkit-guest.sh",
                     "mkosi.custom-packages/webkitgtk-6.0/Dockerfile",
                     "mkosi.custom-packages/webkitgtk-6.0/webkit-container.sh"]:
            text = Path(path).read_text()
            for package in [soup, self.api["PKG"], self.api["RICE"]]:
                self.assertIn(package, text)
        systemd = Path("subsystems/web-runtime/apps/user-session-server/systemd")
        self.assertIn("Environment=APPMAGE_SOUP_H2_REUSE=1", (systemd/"appmage-browser.service").read_text())
        for name in ["appmage-desktop-shell.service", "appmage-web-shell.conf"]:
            self.assertNotIn("APPMAGE_SOUP_H2_REUSE", (systemd/name).read_text())

    def test_build_stages_copy_only_their_own_recipe(self):
        from pathlib import Path
        docker = Path("mkosi.custom-packages/webkitgtk-6.0/Dockerfile").read_text()
        for stage, package in (("rice", "librice"), ("soup", "libsoup3")):
            body = docker.split(" AS " + stage + "\n", 1)[1].split("\nFROM ", 1)[0]
            copies = [line.split()[-3:] for line in body.splitlines()
                      if line.startswith("COPY ") and line.endswith(" PKGBUILD")]
            self.assertEqual(len(copies), 1)
            self.assertIn(copies[0][0], ("COPY", "--chown=builder:builder"))
            self.assertEqual(copies[0][1:], [package + ".PKGBUILD", "PKGBUILD"])

    def test_runtime_dependencies_precede_soup_override(self):
        from pathlib import Path
        docker = Path("mkosi.custom-packages/webkitgtk-6.0/Dockerfile").read_text()
        stage = docker.split(" AS dependencies\n", 1)[1]
        self.assertLess(stage.index("pacman -Syu"), stage.index("pacman -U --noconfirm /opt/libsoup3-"))
        self.assertIn("pacman -Q libsoup3", stage)

    def setUp(self):
        with patch('subprocess.check_output', side_effect=AssertionError):
            self.api = runpy.run_path('scripts/just/webkit-campaign.py')

    def test_missing_campaign_bucket_stops_before_creation(self):
        check = self.api["ensure_bucket"]
        with patch.dict(check.__globals__, request=lambda path, *, missing: None):
            with self.assertRaisesRegex(RuntimeError, "bucket missing"):
                check()

    def test_cleanup_keeps_references_and_unknown_images(self):
        plan = runpy.run_path("scripts/just/webkit-root-clean.py")["removals"]
        def image(i, parent="", tags=None):
            return dict(Id=i, Parent=parent, RepoTags=tags, RepoDigests=[])
        images = [image("base"),image("tag","base",["webkit-builder:latest"]),
                  image("unknown","base"),image("used","base"),image("old","base"),image("leaf","old")]
        approved = {"tag","used","base","old","leaf"}
        self.assertEqual(plan(images, approved, {"used"}), ["leaf","old"])
        self.assertEqual(plan(images, approved - {"leaf"}, {"used"}), [])
        self.assertEqual(self.api["deadline"]("clean-root"),600)

    def test_observer_rejects_other_jobs_before_stop(self):
        check = self.api["observed_instance"]
        vm = self.api["plan"]("original", "script", "session", 250)
        with patch.dict(check.__globals__, instance=lambda: vm):
            self.assertIs(check("original"), vm)
            with self.assertRaises(RuntimeError):
                check("different")
            vm["scheduling"]["maxRunDuration"]["seconds"] = "600"
            with self.assertRaises(RuntimeError):
                check("original")

    def test_observer_waits_without_restarting_or_resetting_deadline(self):
        observe = self.api["observe_until_stop"]
        from unittest.mock import Mock
        old = dict(status="RUNNING", lastStartTimestamp="2026-12-13T15:23:15Z")
        stopped = dict(old, status="TERMINATED")
        stop = Mock()
        with patch.dict(observe.__globals__, observed_instance=Mock(side_effect=[
                OSError("offline"), old, old, stopped]), state=lambda _: "compile",
                heartbeat=lambda _: 1797175400, stop=stop, listing=lambda: "TERMINATED",
                operation=Mock(side_effect=AssertionError)), patch("time.sleep"), patch("time.time",return_value=1797200000):
            self.assertEqual(observe("original"), stopped)
            stop.assert_called_once()

    def test_observer_preserves_live_compile_and_checks_teardown(self):
        observe = self.api["observe_until_stop"]
        from unittest.mock import Mock
        vm = dict(status="RUNNING", lastStartTimestamp="2026-12-13T15:23:15Z")
        stopped = dict(vm, status="TERMINATED")
        for listed in ["RUNNING", "TERMINATED"]:
            stop = Mock()
            with patch.dict(observe.__globals__, observed_instance=Mock(side_effect=[vm, vm, vm, stopped]),
                            state=Mock(side_effect=["compile", "done-fixture"]), heartbeat=lambda _: 1797175400,
                            stop=stop, listing=lambda: listed, operation=Mock(side_effect=AssertionError)), \
                    patch("time.sleep") as sleep, patch("time.time",return_value=1797175401):
                if listed == "RUNNING":
                    with self.assertRaisesRegex(RuntimeError, "stop not verified"):
                        observe("original")
                else:
                    self.assertEqual(observe("original"), stopped)
                sleep.assert_called_once_with(30)
                stop.assert_called_once_with("original")

    def test_root_inspection(self):
        api = self.api
        self.assertEqual(api["deadline"]("inspect-root"), 600)
        self.assertEqual(api["deadline"]("spot"), 12000)
        guest = api["Path"]("scripts/just/webkit-guest.sh").read_text()
        check = guest.split("if [[ $mode == inspect-root ]]; then",1)[1].split("exit 0",1)[0]
        self.assertIn("du -x", check)
        self.assertIn("docker system df", check)
        self.assertLess(guest.index("docker system df"), guest.index("apt-get"))
        self.assertNotRegex(check, r"\b(rm|prune|mount|pull|build|install|mkfs)\b")
        self.assertIn("logfile=/run/", guest)
        self.assertIn("--inspect-root", api["Path"]("scripts/just/build-webkit.sh").read_text())

    def test_disk_preflight(self):
        import subprocess
        guest = self.api["Path"]("scripts/just/webkit-guest.sh").read_text()
        block = guest[guest.index("require_space()"):guest.index("systemctl stop docker.service")]
        for root, data, expected in [(512,65536,None),(511,65536,"/ "),(512,65535,"/mnt/webkit ")]:
            fake = 'df() { echo available; if [[ "${!#}" == / ]]; then echo %d; else echo %d; fi; }' % (root, data)
            result = subprocess.run(["bash","-euc",fake+"\n"+block],capture_output=True,text=True)
            self.assertEqual(result.returncode == 0, expected is None, result.stderr)
            if expected:
                self.assertIn("Insufficient space on "+expected, result.stderr)

    def test_image_on_data_disk(self):
        guest = self.api["Path"]("scripts/just/webkit-guest.sh").read_text()
        steps = ['mount "$device" /mnt/webkit', 'systemctl stop docker.service docker.socket',
                 'mount --bind /mnt/webkit/docker /var/lib/docker', 'systemctl start docker',
                 'docker info --format', 'stat -c %d /var/lib/docker', 'docker build --target']
        indexes = [guest.index(step) for step in steps]
        self.assertEqual(indexes, sorted(indexes))
        self.assertIn('stat -c %d /mnt/webkit', guest)
        self.assertNotIn('docker system prune', guest)

    def test_guest_bridge(self):
        import subprocess
        guest = self.api["Path"]("scripts/just/webkit-guest.sh").read_text()
        body = guest.split("# Same digest", 1)[1].split("cp PKGBUILD", 1)[0]
        self.assertIn("docker network create --driver bridge --ipv6", body)
        self.assertIn('docker network rm "$build_network"', guest)
        self.assertIn('docker build --target dependencies --network "$build_network"', body)
        self.assertLess(body.index("[::1]"), body.index("docker build"))
        self.assertNotIn("--network host", body)
        fake = """
job=fixture
sleep() { echo delay; }
awk() { echo docker.io/library/archlinux@sha256:abc; }
sed() { :; }
docker() {
 echo "$1 $2" >&2
 case "$1" in
 network) echo owned;;
 image|pull) return "$pull";;
 run) return "$probe";;
 build) return 7;;
 esac
}
"""
        for pull, probe, attempts, builds in [(0,0,0,1),(1,0,3,0),(0,1,0,0)]:
            run = subprocess.run(["bash", "-euc", fake + f"pull={pull}; probe={probe}\n#" + body],
                                 capture_output=True, text=True)
            self.assertNotEqual(run.returncode, 0)
            self.assertEqual(run.stderr.count("pull "), attempts, run.stderr)
            self.assertEqual(run.stderr.count("build "), builds, run.stderr)

    def test_plan(self):
        vm = self.api['plan']('fixture', 'script', 'session', 250)
        self.assertEqual(vm['serviceAccounts'], [])
        policy = vm['scheduling']
        self.assertEqual(policy['instanceTerminationAction'], 'STOP')
        self.assertEqual(policy['provisioningModel'], 'SPOT')
        self.assertEqual(policy['maxRunDuration']['seconds'], '12000')
        self.assertTrue(vm['machineType'].endswith('/n2d-highmem-16'))
        self.assertNotIn('natIP', vm['networkInterfaces'][0]['accessConfigs'][0])
        for disk in vm['disks']:
            self.assertEqual(disk['initializeParams']['labels'], vm['labels'])
        self.assertFalse(vm['disks'][1]['autoDelete'])
        self.assertEqual(vm['disks'][1]['initializeParams']['diskSizeGb'], '250')
        self.assertNotIn('session', str(vm['metadata']['items'][0]))

    def test_key_renewal(self):
        script = self.api["Path"]("mkosi.custom-packages/webkitgtk-6.0/webkit-container.sh").read_text()
        self.assertLess(script.index("keys.openpgp.org/vks/v1/by-fingerprint/"), script.index("makepkg --verifysource"))
        self.assertIn("--with-colons", script)

    def test_streamed_recipe(self):
        import subprocess
        import tempfile
        from pathlib import Path
        guest = Path('scripts/just/webkit-guest.sh').read_text()
        pipeline = next(line for line in guest.splitlines() if 'base64 -d | tar' in line)
        with tempfile.TemporaryDirectory() as tmp:
            run = subprocess.run
            def prepare(args, **kwargs):
                if '--prepare' not in args:
                    return run(args, **kwargs)
                Path(args[-1]).write_bytes(b'fixture')
            with patch.dict(self.api['recipe'].__globals__, ROOT=Path(tmp)):
                (Path(tmp)/'upstream').touch()
                with patch('subprocess.run', side_effect=prepare):
                    recipe, _ = self.api['recipe']()
            subprocess.run(['bash', '--norc', '-ec', 'set -o pipefail; '+pipeline], env={'recipe':recipe}, cwd=tmp, check=True)
            self.assertEqual((Path(tmp)/'PKGBUILD').read_bytes(), b'fixture')
            self.assertEqual((Path(tmp)/'Dockerfile').read_bytes(), Path('mkosi.custom-packages/webkitgtk-6.0/Dockerfile').read_bytes())
            self.assertEqual((Path(tmp)/'librice.PKGBUILD').read_bytes(), Path('mkosi.custom-packages/librice/PKGBUILD').read_bytes())
            soup = Path('mkosi.custom-packages/libsoup3')
            self.assertEqual((Path(tmp)/'libsoup3.PKGBUILD').read_bytes(), (soup/'PKGBUILD').read_bytes())
            for source in (soup/'patches').glob('*.patch'):
                self.assertEqual((Path(tmp)/source.name).read_bytes(), source.read_bytes())
            patches = [source for package in ("librice", "webkitgtk-6.0")
                       for source in (Path("mkosi.custom-packages")/package/"patches").glob("*.patch")]
            self.assertGreaterEqual(len(patches), 18)
            for source in patches:
                self.assertEqual((Path(tmp)/source.name).read_bytes(), source.read_bytes())

    def test_failure_evidence(self):
        guest = self.api["Path"]("scripts/just/webkit-guest.sh").read_text()
        self.assertIn("log-upload", guest)
        self.assertIn("21300", self.api["Path"]("scripts/just/webkit-campaign.py").read_text())

    def test_build_preflight(self):
        import subprocess
        check = self.api["preflight"]
        with patch("subprocess.run", side_effect=subprocess.CalledProcessError(1, "configure")) as run:
            for mode in ("spot", "resume"):
                with self.assertRaises(subprocess.CalledProcessError):
                    check(mode)
                run.assert_called_with(["bash", "scripts/test/webkit-bootstrap.sh"], check=True)
        self.assertEqual(self.api["REMAINING"], 12000)

    def test_archive_limits(self):
        api = self.api
        self.assertEqual(api["deadline"]("wind-up"), 1800)
        vm = api["plan"]("fixture", "script", "session", 250)
        vm["status"] = "TERMINATED"
        with patch.dict(api["instance"].__globals__, REMAINING=1800, request=lambda *a, **kw: vm):
            self.assertIs(api["instance"](), vm)
            self.assertAlmostEqual(api["cost"](0.481408), 0.240704)
            with self.assertRaises(ValueError):
                api["cost"](0.501)
            vm["status"] = "RUNNING"
            with self.assertRaises(RuntimeError):
                api["instance"]()
            vm["scheduling"]["maxRunDuration"]["seconds"] = "1800"
            self.assertIs(api["instance"](), vm)
        with patch.dict(api["instance"].__globals__, request=lambda *a, **kw: vm):
            self.assertIs(api["instance"](), vm)

    def test_archive_space(self):
        from pathlib import Path
        guest = Path("scripts/just/webkit-guest.sh").read_text().split("if [[ $mode == wind-up ]]; then")[1]
        self.assertLess(guest.index("available >= required"), guest.index("tar -I"))
        self.assertLess(guest.index("zstd -t"), guest.index("upload cache.tar.zst"))

    def test_prior_stopped_deadline(self):
        fn = self.api["instance"]
        vm = self.api["plan"]("fixture", "script", "session", 250)
        vm["status"] = "TERMINATED"
        vm["scheduling"]["maxRunDuration"]["seconds"] = "13200"
        with patch.dict(fn.__globals__, request=lambda *a, **kw: vm):
            self.assertIs(fn(), vm)
            vm["status"] = "RUNNING"
            with self.assertRaises(RuntimeError):
                fn()

    def test_warm_headers(self):
        import subprocess
        import tempfile
        import os
        from pathlib import Path
        script = Path("mkosi.custom-packages/webkitgtk-6.0/webkit-container.sh").read_text()
        invalidate = script.split("<<'PCH_CHECK'\n", 1)[1].split("\nPCH_CHECK", 1)[0]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tree = root / "src/build/CMakeFiles/test.dir"
            tree.mkdir(parents=True)
            pch = tree / "cmake_pch.hxx.pch"
            other = tree / "cmake_pch.h.pch"
            keep = tree / "foo.pch"
            old = root / ".packages-built"
            new = root / ".packages-current"
            for file in [pch,other,keep]:
                file.touch()
            new.write_text("lib 1")
            def check():
                subprocess.run(["python3", "-c", invalidate], cwd=root, check=True)
            check()
            self.assertTrue(keep.exists())
            self.assertFalse(pch.exists() or other.exists())
            old.write_text("lib 1")
            pch.touch()
            other.touch()
            check()
            self.assertTrue(pch.exists() and other.exists())
            dep = Path(str(pch)+".d")
            dep.write_text("pch: /usr/include/stdio.h")
            os.utime(pch, (1,1))
            check()
            self.assertFalse(pch.exists())
            self.assertTrue(other.exists())
            pch.touch()
            new.write_text("lib 2")
            check()
            self.assertFalse(pch.exists() or other.exists())

    def test_idle(self):
        idle = self.api['idle']
        self.assertFalse(idle('compile', 1000, 1030))
        self.assertTrue(idle('compile', 1000, 1400))
        self.assertTrue(idle('done', 1000, 1010))
        self.assertTrue(idle('starting', None, 1040))

    def test_snapshot_proof(self):
        proof = self.api['snapshot_receipt']
        sha = 'a'*64
        md5 = '0'*32
        metadata = dict(md5Hash='AAAAAAAAAAAAAAAAAAAAAA==', generation='111', size='123')
        receipt = proof('cache/test.tar.zst', 'archived-'+sha+'-'+md5, metadata, 100000000000)
        self.assertEqual(receipt['sha256'], sha)
        self.assertEqual(receipt['diskGB'], 120)
        self.assertEqual(proof("cache/test.tar.zst","archived-"+sha+"-"+md5,metadata,18103984128)["diskGB"],30)
        with self.assertRaises(ValueError):
            proof('cache/test.tar.zst','archived-'+sha+'-'+'a'*32, metadata, 100)
        with self.assertRaises(ValueError):
            proof('cache/test.tar.zst','failed-archive',metadata,100)

    def test_inventory_uses_campaign_label(self):
        inventory = self.api["disk_list"]
        with patch.dict(inventory.__globals__, cloud=lambda *args: "[]" if "--filter=labels.campaign=webkit" in args else "null"):
            self.assertEqual(inventory(), [])

    def test_foreign_disk_refused(self):
        validate = self.api['check_disks']
        labels = dict(campaign='webkit')
        labels['appmage-owner'] = 'cli-webkit'
        disks = [dict(name=self.api['VM']+suffix, labels=labels.copy()) for suffix in ['-boot','-data']]
        validate(disks)
        disks[1]['labels'] = {}
        with self.assertRaises(ValueError):
            validate(disks)

    def test_budget(self):
        check = self.api['cost']
        self.assertAlmostEqual(check(0.506784), 1.68928)
        for rate in (0.553, 0.565, 2, -1, 0, float('nan')):
            with self.assertRaises(ValueError):
                check(rate)

    def test_watch_stops_idle_job_after_grace(self):
        watch = self.api['watch']
        with patch.dict(watch.__globals__, instance=lambda: {"status":"RUNNING"},
                        state=lambda job: "compile", heartbeat=lambda job: None), \
                patch("time.monotonic", side_effect=[100, 101, 300, 301]), patch("time.sleep"):
            with self.assertRaisesRegex(RuntimeError, "idle"):
                watch("test")

    def test_candidate_settings(self):
        check = self.api["verify_candidate"]
        settings = "\n".join([f"CMAKE_{flag}:STRING=-flto=thin" for flag in
            ("C_FLAGS", "CXX_FLAGS", "SHARED_LINKER_FLAGS", "EXE_LINKER_FLAGS")] +
            [f"{opt}:BOOL=ON" for opt in ("ENABLE_JIT", "ENABLE_DFG_JIT", "ENABLE_FTL_JIT", "ENABLE_WEBASSEMBLY", "ENABLE_WEBASSEMBLY_BBQJIT", "ENABLE_WEBASSEMBLY_OMGJIT", "USE_SKIA")] +
            ["CMAKE_BUILD_TYPE:STRING=Release", "CMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG"])
        check(settings)
        for token in ("USE_SKIA", "ENABLE_JIT", "ENABLE_DFG_JIT", "ENABLE_FTL_JIT", "ENABLE_WEBASSEMBLY_BBQJIT", "ENABLE_WEBASSEMBLY_OMGJIT", "Release",
                      "-flto=thin", "-O3", "-DNDEBUG", "SHARED_LINKER_FLAGS"):
            with self.assertRaises(ValueError):
                check(settings.replace(token, "missing"))

    def test_stop_even_on_failure(self):
        events = []
        def fail():
            events.append('build')
            raise RuntimeError('failed')
        with self.assertRaises(RuntimeError):
            self.api['supervise'](fail, lambda: events.append('stop'), lambda: events.append('list') or 'TERMINATED')
        self.assertEqual(events, ['build', 'stop', 'list'])
        with self.assertRaises(RuntimeError):
            self.api['supervise'](lambda: None, lambda: None, lambda: 'RUNNING')

if __name__ == '__main__':
    unittest.main()
