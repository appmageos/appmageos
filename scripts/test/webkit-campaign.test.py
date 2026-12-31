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

    def test_observer_waits_without_restarting_or_resetting_deadline(self):
        observe = self.api["observe_until_stop"]
        from unittest.mock import Mock
        old = dict(status="RUNNING", scheduling=dict(maxRunDuration=dict(seconds="9600")), lastStartTimestamp="2026-12-13T15:23:15Z")
        stopped = dict(old, status="TERMINATED")
        stop = Mock()
        with patch.dict(observe.__globals__, observed_instance=Mock(side_effect=[
                OSError("offline"), old, old, stopped]), state=lambda _: "compile",
                heartbeat=lambda _: 1797175400, stop=stop, listing=lambda: "TERMINATED",
                operation=Mock(side_effect=AssertionError)), patch("time.sleep"), patch("time.time",return_value=1797200000):
            self.assertEqual(observe("original"), (stopped, "compile"))
            stop.assert_called_once()

    def test_observer_gives_a_new_machine_time_to_report(self):
        observe = self.api["observe_until_stop"]
        from unittest.mock import Mock
        vm = dict(status="RUNNING", scheduling=dict(maxRunDuration=dict(seconds="9600")), lastStartTimestamp="2026-12-13T15:23:15Z")
        begin = self.api["datetime"].fromisoformat(vm["lastStartTimestamp"]).timestamp()
        with patch.dict(observe.__globals__, observed_instance=lambda job: vm, state=Mock(side_effect=["starting", "starting", "done-x"]),
                        heartbeat=lambda _: None, stop=lambda job: vm.update(status="TERMINATED"), listing=lambda: "TERMINATED"), \
                patch("time.sleep"), patch("time.time", side_effect=[begin+20, begin+50, begin+80]):
            self.assertEqual(observe("original")[1], "done-x")

    def test_observer_preserves_live_compile_and_checks_teardown(self):
        observe = self.api["observe_until_stop"]
        from unittest.mock import Mock
        vm = dict(status="RUNNING", scheduling=dict(maxRunDuration=dict(seconds="9600")), lastStartTimestamp="2026-12-13T15:23:15Z")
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
                    self.assertEqual(observe("original"), (stopped, "done-fixture"))
                sleep.assert_called_once_with(30)
                stop.assert_called_once_with("original")

    def test_root_inspection(self):
        api = self.api
        self.assertEqual(api["deadline"]("inspect-root"), 600)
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
        self.assertEqual(policy['provisioningModel'], 'STANDARD')
        self.assertFalse(policy['preemptible'])
        self.assertEqual(policy['maxRunDuration']['seconds'], str(self.api['REMAINING']))
        self.assertTrue(vm['machineType'].endswith('/n2d-standard-16'))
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

    def test_build_preflight(self):
        import subprocess
        check = self.api["preflight"]
        with patch("subprocess.run", side_effect=subprocess.CalledProcessError(1, "configure")) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                check("spot")
            run.assert_called_with(["bash", "scripts/test/webkit-bootstrap.sh"], check=True)

    def test_machine_always_has_a_deadline(self):
        api = self.api
        vm = api["plan"]("fixture", "script", "session", 250)
        limit = vm["scheduling"]["maxRunDuration"]
        with patch.dict(api["instance"].__globals__, request=lambda *a, **kw: vm):
            for status, seconds, fine in (("RUNNING", 2700, True), ("RUNNING", 14400, True), ("RUNNING", 0, False),
                                          ("RUNNING", 14401, False), ("TERMINATED", 21000, True)):
                vm["status"], limit["seconds"] = status, str(seconds)
                if fine:
                    self.assertIs(api["instance"](), vm)
                else:
                    with self.assertRaises(RuntimeError):
                        api["instance"]()

    def test_signed_address_needs_a_private_key_file_and_our_bucket(self):
        import os
        import tempfile
        sign = self.api["signed_url"]
        with tempfile.NamedTemporaryFile() as key, patch.dict(os.environ, WEBKIT_SIGNING_KEY=key.name):
            for host, fine in (("storage.googleapis.com", True), ("example.org", False)):
                address = "https://"+host+"/"+self.api["BUCKET"]+"/cache/webkit.tar.zst?sig=1"
                with patch.dict(sign.__globals__, cloud=lambda *a, **kw: address):
                    if fine:
                        self.assertEqual(sign("cache/webkit.tar.zst"), address)
                    else:
                        with self.assertRaises(ValueError):
                            sign("cache/webkit.tar.zst")
            os.chmod(key.name, 0o644)
            with self.assertRaisesRegex(RuntimeError, "private file"):
                sign("cache/webkit.tar.zst")

    def test_archive_space(self):
        from pathlib import Path
        guest = Path("scripts/just/webkit-guest.sh").read_text().split("if [[ $mode == wind-up ]]; then")[1]
        self.assertLess(guest.index("available >= required"), guest.index("tar -I"))
        self.assertLess(guest.index("zstd -t"), guest.index("upload cache.tar.zst"))
        # The archive counts as saved only once the uploaded copy was read back and matched.
        steps = [guest.index(step) for step in ("upload cache.tar.zst", "saved=$(fetch verify", '[[ $saved == "$digest" ]]', 'outcome="archived')]
        self.assertEqual(steps, sorted(steps))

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

    def test_build_time_leaves_the_money_for_saving(self):
        seconds = self.api["build_seconds"]
        for rate in (0.60, 0.676, 0.80):
            whole = seconds(rate) + self.api["ARCHIVE_SECONDS"] + self.api["START_STOP_SECONDS"]
            self.assertLessEqual(whole*rate/3600, 2.60)
        self.assertEqual(seconds(0.1), self.api["LONGEST_BUILD"])
        for rate in (0.95, 2, -1, 0, float('nan')):
            with self.assertRaises(ValueError):
                seconds(rate)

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

class Provider:
    """The cloud as the controller sees it: one bucket, one machine, two disks. No network."""
    def __init__(self, api):
        self.api, self.objects, self.version = api, {}, 100
        self.log, self.broken = [], set()
        self.labels = {"campaign":"webkit", "appmage-owner":"cli-webkit"}
        self.vm, self.disks = None, []

    def put(self, key, content=None, **more):
        self.version += 1
        self.objects[key] = dict(name=key, generation=str(self.version), size="9", content=content,
                                 md5Hash="AAAAAAAAAAAAAAAAAAAAAA==", **more)
        return self.objects[key]

    def machine(self, build, key="", status="TERMINATED"):
        name = self.api["VM"]
        self.vm = self.api["plan"]("job", "script", "session", 250, build, key)
        self.vm.update(status=status, selfLink="vm", id="vm1", disks=[dict(source="d/"+name+end) for end in ("-boot","-data")])
        self.disks = [dict(name=name+end, id=build+end, labels=self.labels, zone="z/"+self.api["ZONE"], users=["vm"])
                      for end in ("-boot","-data")]

    def request(self, url, data=None, method=None, session=False, missing=False):
        from urllib.parse import unquote, urlparse, parse_qs
        parts = urlparse(url)
        query = parse_qs(parts.query)
        if "/upload/" in url and not session:
            if "index" in self.broken:
                raise OSError("network")
            key = query["name"][0]
            assert query["ifGenerationMatch"][0] == self.objects.get(key, {}).get("generation", "0")
            return self.put(key, data)
        if "/disks/" in url:
            found = next((d for d in self.disks if d["name"] == url.rsplit("/", 1)[1]), None)
            return found and dict(found, users=[] if not self.vm else ["vm"])
        if "prefix" in query:
            return dict(items=[o for key, o in self.objects.items() if key.startswith(query["prefix"][0])])
        found = self.objects.get(unquote(parts.path.rsplit("/o/", 1)[1]))
        if found and query.get("generation", [found["generation"]])[0] != found["generation"]:
            found = None
        if method == "DELETE":
            self.log.append("drop "+found["name"])
            del self.objects[found["name"]]
            return {}
        if not found and not missing:
            raise AssertionError(url)
        return found["content"] if "alt" in query else found

    def operation(self, path, body=None, method=None):
        assert method == "DELETE", path
        self.log.append("delete "+path)
        if path.startswith("/instances/"):
            self.vm = None
            self.disks = [d for d in self.disks if not d["name"].endswith("-boot")]
        else:
            if "disk" in self.broken:
                raise OSError("network")
            self.disks = [d for d in self.disks if not path.endswith(d["name"])]

    def cloud(self, *args, **kw):
        if args[:3] in (("compute","instances","list"), ("compute","disks","list")):
            import json
            return json.dumps(([self.vm] if self.vm else []) if args[1] == "instances" else self.disks)
        if args[0] == "compute" and args[2] == "list":
            return "[]"
        if args[0] == "compute" and args[2] == "delete":
            self.operation("/"+args[1]+"/"+args[3], method="DELETE")
            return ""
        raise AssertionError(args)

    def patches(self, root):
        return dict(ROOT=root, request=self.request, operation=self.operation, cloud=self.cloud, instance=lambda: self.vm,
                    listing=lambda: self.vm["status"] if self.vm else "", disk_list=lambda: list(self.disks),
                    signed_url=lambda key, generation=None: "signed "+key)

class Saving(unittest.TestCase):
    phase = "archived-"+"a"*64+"-"+"0"*32
    build = "b"*12

    def setUp(self):
        import tempfile
        from pathlib import Path
        self.api = runpy.run_path("scripts/just/webkit-campaign.py")
        self.cloud = Provider(self.api)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        change = patch.dict(self.api["save_cache"].__globals__, self.cloud.patches(self.root))
        change.start()
        self.addCleanup(change.stop)
        quiet = patch("time.sleep")
        quiet.start()
        self.addCleanup(quiet.stop)

    def set(self, **names):
        change = patch.dict(self.api["save_cache"].__globals__, names)
        change.start()
        self.addCleanup(change.stop)

    def checked(self, build):
        (self.root/build).mkdir()
        (self.root/build/"usage.json").write_text('{"peak": 100000000000}')

    def saved(self, number, build="0"*12, disk="old"):
        """A confirmed cache with its object."""
        obj = self.cloud.put(f"cache/webkit-{number:012x}.tar.zst")
        return dict(key=obj["name"], sha256="c"*64, generation=obj["generation"], size=9, diskGB=98, build=build, disk=disk)

    def index(self):
        return self.cloud.objects["cache/current.json"]["content"]["caches"]

    def begin(self):
        """Two confirmed caches, a finished build on the machine, its upload under a new name."""
        self.checked(self.build)
        self.old = [self.saved(2), self.saved(1)]
        self.cloud.put("cache/current.json", dict(caches=self.old))
        self.new = self.cloud.put("cache/webkit-"+"d"*12+".tar.zst")["name"]
        self.cloud.machine(self.build, self.new)

    def test_new_cache_becomes_current_and_the_one_before_stays(self):
        self.begin()
        self.cloud.put("cache/webkit-"+"e"*12+".tar.zst")
        self.cloud.put("cache/webkit-by-hand.tar.zst")
        self.api["finish_saving"](self.phase)
        self.assertEqual([c["key"] for c in self.index()], [self.new, self.old[0]["key"]])
        self.assertEqual(self.index()[0]["diskGB"], 120)
        self.assertEqual((self.cloud.vm, self.cloud.disks), (None, []))
        self.assertEqual(self.cloud.log[:2], ["drop "+self.old[1]["key"], "drop cache/webkit-"+"e"*12+".tar.zst"])
        self.assertIn("cache/webkit-by-hand.tar.zst", self.cloud.objects)

    def test_unread_cache_changes_nothing(self):
        self.begin()
        for phase in ("failed-readback", "archived-"+"a"*64+"-"+"1"*32):
            with self.assertRaises(ValueError):
                self.api["finish_saving"](phase)
        self.assertEqual((self.index(), self.cloud.log), (self.old, []))

    def test_unrecorded_cache_keeps_the_machine_and_a_repeat_finishes(self):
        self.begin()
        self.cloud.broken.add("index")
        self.set(state=lambda job: self.phase, start=lambda mode: self.fail("saved twice"))
        with self.assertRaises(OSError):
            self.api["save_cache"]()
        self.assertEqual((self.index(), self.cloud.log), (self.old, []))
        self.cloud.broken.clear()
        self.api["save_cache"]()
        self.assertEqual((self.index()[0]["key"], self.cloud.vm, self.cloud.disks), (self.new, None, []))

    def test_interrupted_release_is_finished_by_a_repeat(self):
        self.begin()
        self.cloud.broken.add("disk")
        with self.assertRaises(OSError):
            self.api["finish_saving"](self.phase)
        self.assertEqual((self.cloud.vm, len(self.cloud.disks)), (None, 1))
        self.cloud.broken.clear()
        self.api["save_cache"]()
        self.assertEqual(self.cloud.disks, [])
        self.api["save_cache"]()

    def test_interrupted_saving_starts_again(self):
        self.begin()
        def start(mode):
            self.assertEqual(mode, "wind-up")
            self.new = self.cloud.put("cache/webkit-"+"f"*12+".tar.zst")["name"]
            self.cloud.machine(self.build, self.new)
            return self.phase
        self.set(state=lambda job: "archive", start=start)
        self.api["save_cache"]()
        self.assertEqual((self.index()[0]["key"], self.cloud.vm), (self.new, None))

    def test_only_a_finished_and_checked_build_is_saved(self):
        self.cloud.machine(self.build)
        self.set(start=lambda mode: self.fail("started"))
        with self.assertRaisesRegex(RuntimeError, "not finished and checked"):
            self.api["save_cache"]()
        self.cloud.vm["status"] = "RUNNING"
        with self.assertRaisesRegex(RuntimeError, "still running"):
            self.api["save_cache"]()

    def test_release_refuses_a_disk_that_was_not_saved(self):
        self.begin()
        for change in (dict(build="other"), dict(disk="other")):
            cache = dict(self.old[0], build=self.build, disk=self.build+"-data", **{})
            self.cloud.put("cache/current.json", dict(caches=[dict(cache, **change)]))
            with self.assertRaisesRegex(RuntimeError, "not saved"):
                self.api["release"]()
        self.assertEqual(self.cloud.log, [])

    def test_restore_falls_back_to_the_cache_before(self):
        self.begin()
        restore = self.api["restore_options"]
        self.assertEqual([c["key"] for c, _ in restore()], [c["key"] for c in self.old])
        del self.cloud.objects[self.old[0]["key"]]
        self.assertEqual([c["key"] for c, _ in restore()], [self.old[1]["key"]])
        del self.cloud.objects[self.old[1]["key"]]
        with self.assertRaisesRegex(RuntimeError, "No saved"):
            restore()

    def test_cache_from_before_the_index_is_used_with_its_checksum(self):
        obj = self.cloud.put("cache/webkit.tar.zst")
        self.assertEqual(self.api["saved_caches"](), ([], "0"))
        obj["metadata"] = dict(sha256="a"*64, diskGB="98")
        self.assertEqual(self.api["restore_options"]()[0][1], "signed cache/webkit.tar.zst")

    def test_earlier_versions_of_the_old_name_are_leftovers_and_its_live_one_is_not(self):
        old = dict(name="cache/webkit.tar.zst", generation="3", timeDeleted="2026-12-20T00:00:00Z")
        self.cloud.put("cache/webkit.tar.zst")
        plain = self.cloud.request
        def request(url, *a, **kw):
            answer = plain(url, *a, **kw)
            return dict(items=answer["items"]+[old]) if "prefix=" in url else answer
        self.set(request=request)
        self.assertEqual(self.api["unconfirmed"](), [("cache/webkit.tar.zst", "3")])

    def test_clean_up_says_that_a_finished_build_is_not_saved(self):
        self.begin()
        for saved in (False, True):
            if saved:
                self.cloud.put("cache/current.json", dict(caches=[dict(self.old[0], build=self.build)]))
            with self.assertLogs("webkit", "INFO") as seen:
                self.api["clean_up"]()
            self.assertEqual("finished build "+self.build in "\n".join(seen.output), not saved)

    def test_clean_up_removes_only_what_was_shown(self):
        import re
        self.begin()
        self.cloud.put("cache/webkit-"+"e"*12+".tar.zst")
        def shown():
            with self.assertLogs("webkit", "INFO") as seen:
                self.api["clean_up"]()
            return re.search(r"--clean-up ([0-9a-f]{8})", seen.output[-1])[1]
        code = shown()
        self.assertEqual(self.cloud.log, [])
        self.cloud.put("cache/webkit-"+"9"*12+".tar.zst")
        self.api["clean_up"](code)
        self.assertEqual(self.cloud.log, [])
        foreign = dict(name="appmage-webkit-other", id="7", labels={}, zone="z/a", users=[])
        self.cloud.disks.append(foreign)
        self.api["clean_up"](shown())
        self.assertEqual((self.cloud.vm, self.cloud.disks), (None, [foreign]))
        self.assertEqual(self.index(), self.old)
        self.assertEqual([k for k in self.cloud.objects if k.startswith("cache/webkit-")], [c["key"] for c in self.old])

    def test_clean_up_keeps_the_only_copy_and_a_working_builder(self):
        import re
        self.cloud.machine(self.build)
        def attempt():
            with self.assertLogs("webkit", "INFO") as seen:
                self.api["clean_up"]()
            self.api["clean_up"](re.search(r"--clean-up ([0-9a-f]{8})", seen.output[-1])[1])
        with self.assertRaisesRegex(RuntimeError, "only copy"):
            attempt()
        self.cloud.vm["status"] = "RUNNING"
        self.set(state=lambda job: "compile", heartbeat=lambda job: self.api["time"].time())
        with self.assertRaisesRegex(RuntimeError, "at work"):
            attempt()
        self.assertEqual(self.cloud.log, [])

class Steps(unittest.TestCase):
    def setUp(self):
        self.api = runpy.run_path("scripts/just/webkit-campaign.py")

    def test_price_page_stops_a_build_but_never_saving(self):
        rate = self.api["rate_for"]
        def price():
            raise ValueError("page changed")
        with patch.dict(rate.__globals__, price=price):
            self.assertEqual(rate("wind-up"), 0.0)
            with self.assertRaises(ValueError):
                rate("spot")

    def test_missing_key_or_cache_stops_before_the_machine(self):
        start = self.api["start"]
        def refuse(*a, **kw):
            raise RuntimeError("no key")
        never = lambda *a, **kw: self.fail("too late")
        for name in ("restore_options", "ensure_bucket"):
            fakes = dict(instance=lambda: None, disk_list=lambda: [], ensure_bucket=lambda: None, restore_options=lambda: [],
                         preflight=never, price=never, operation=never, request=never)
            fakes[name] = refuse
            with patch.dict(start.__globals__, fakes), self.assertRaisesRegex(RuntimeError, "no key"):
                start("spot")
        with patch.dict(start.__globals__, instance=lambda: None, disk_list=lambda: [dict(name="left")], operation=never):
            with self.assertRaisesRegex(RuntimeError, "earlier run"):
                start("spot")

    def test_google_tool_writes_no_log_files(self):
        with patch("subprocess.check_output", return_value="ok") as run:
            self.api["cloud"]("version")
        self.assertEqual(run.call_args.kwargs["env"]["CLOUDSDK_CORE_DISABLE_FILE_LOGGING"], "1")
        self.assertIn('CLOUDSDK_CORE_DISABLE_FILE_LOGGING="1"', self.api["Path"]("scripts/just/webkit-admission.py").read_text())

    def test_reads_survive_a_short_failure_and_changes_are_not_repeated(self):
        request, error = self.api["request"], self.api["CloudError"]
        for data, failure, calls in ((None, OSError("net"), 3), (None, error(503, "busy"), 3), (None, error(403, "no"), 1),
                                     ({"a": 1}, OSError("net"), 1)):
            seen = []
            def send(*a):
                seen.append(a)
                if len(seen) < 3:
                    raise failure
                return {}
            with patch.dict(request.__globals__, send=send), patch("time.sleep"):
                if calls == 3:
                    self.assertEqual(request("url", data), {})
                else:
                    with self.assertRaises((OSError, RuntimeError)):
                        request("url", data)
            self.assertEqual(len(seen), calls)

    def test_watch_survives_a_short_failure(self):
        watch = self.api["watch"]
        answers = iter([OSError("net"), {"status": "RUNNING"}])
        def instance():
            answer = next(answers)
            if isinstance(answer, Exception):
                raise answer
            return answer
        with patch.dict(watch.__globals__, instance=instance, state=lambda job: "done-x", heartbeat=lambda job: None), patch("time.sleep"):
            self.assertEqual(watch("job"), "done-x")

    def test_failed_creation_reports_its_own_error(self):
        def run():
            raise RuntimeError("quota")
        with self.assertRaisesRegex(RuntimeError, "quota"):
            self.api["supervise"](run, lambda: None, lambda: "")

    def guest(self, body, folder, **values):
        import subprocess
        head = "set -euo pipefail; report() { :; }\n"+"".join(f'{k}="{v}"\n' for k, v in values.items())
        return subprocess.run(["bash", "-c", head+body], cwd=folder, capture_output=True, text=True)

    def test_restore_is_marked_only_when_complete_and_falls_back(self):
        import hashlib
        import subprocess
        import tempfile
        from pathlib import Path
        text = Path("scripts/just/webkit-guest.sh").read_text()
        body = "rm -f tree-built\n"+text.split("\nrm -f tree-built\n", 1)[1].split("\nstage=space", 1)[0]
        for name, good, calls in (("first", "restore", 1), ("second", "restore-previous", 2), ("none", "", 2)):
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root/"src/build").mkdir(parents=True)
                (root/"src/build/file").write_text("result")
                (root/"disk/build").mkdir(parents=True)
                (root/"disk/build/half").write_text("cut off")
                (root/"disk/cache.tar.zst").write_text("cut off")
                (root/"disk/tree-built").write_text("old")
                subprocess.run(["tar", "--zstd", "-cf", root/"good", "-C", root/"src", "build"], check=True)
                sha = hashlib.sha256((root/"good").read_bytes()).hexdigest()
                fetch = f'fetch() {{ echo x >> ../calls; if [[ $1 == "{good}" ]]; then cat ../good; else echo damaged; fi; }}\n'
                run = self.guest(fetch+body, root/"disk", restore_shas=sha+" "+sha)
                self.assertEqual(run.returncode == 0, bool(good), run.stderr)
                self.assertEqual((root/"disk/tree-ready").exists(), bool(good))
                self.assertFalse((root/"disk/tree-built").exists() or (root/"disk/build/half").exists())
                self.assertEqual(len((root/"calls").read_text().splitlines()), calls)
                if good:
                    self.assertEqual((root/"disk/build/file").read_text(), "result")

    def test_archive_takes_only_the_checked_build_and_replaces_a_cut_off_archive(self):
        import tempfile
        from pathlib import Path
        text = Path("scripts/just/webkit-guest.sh").read_text()
        body = text.split("if [[ $mode == wind-up ]]; then", 1)[1].split("  tree=$(du", 1)[0]
        for built, ready, fine in (("job1", True, True), ("job2", True, False), (None, True, False), ("job1", False, False)):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root/"build").mkdir()
                (root/"cache.tar.zst").write_text("cut off")
                if built:
                    (root/"tree-built").write_text(built+"\n")
                if ready:
                    (root/"tree-ready").touch()
                run = self.guest(body, root, build="job1")
                self.assertEqual(run.returncode == 0, fine, run.stderr)
                self.assertEqual((root/"cache.tar.zst").exists(), not fine)
        steps = [text.index(step) for step in ("upload result.tar\n", 'echo "$job" > tree-built')]
        self.assertEqual(steps, sorted(steps))

    def test_containers_cannot_read_the_upload_addresses(self):
        text = self.api["Path"]("scripts/just/webkit-guest.sh").read_text()
        steps = [text.index(step) for step in ("systemctl start docker", "iptables -I DOCKER-USER -d 169.254.169.254", "docker run", "docker build")]
        self.assertEqual(steps, sorted(steps))

if __name__ == '__main__':
    unittest.main()
