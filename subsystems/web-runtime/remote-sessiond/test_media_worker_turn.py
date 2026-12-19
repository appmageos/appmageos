"""TURN servers for the media worker's webrtcbin (F4): every edge the portal
handed out, so the stream's relay can move when the edge carrying it dies.
Run: python3 -m unittest test_media_worker_turn (from this directory)."""
import sys
import types
import unittest

# The helpers under test are pure; where the worker's runtime modules (websockets, the
# GStreamer WebRTC typelibs) aren't installed, stand-ins let the module import.
try:
    import websockets  # noqa: F401
except ImportError:
    sys.modules["websockets"] = types.ModuleType("websockets")
try:
    import gi
    gi.require_version("GstWebRTC", "1.0")
except (ImportError, ValueError):
    fake_gi = types.ModuleType("gi")
    fake_gi.require_version = lambda *a: None
    repo = types.ModuleType("gi.repository")
    for name in ("Gio", "GLib", "Gst", "GstSdp", "GstWebRTC"):
        setattr(repo, name, types.SimpleNamespace())
    fake_gi.repository = repo
    sys.modules["gi"], sys.modules["gi.repository"] = fake_gi, repo
import media_worker  # noqa: E402


class TurnUris(unittest.TestCase):
    def test_every_edge_with_the_credential(self):
        uris = media_worker.turn_uris({
            "urls": ["turn:e1.edge.test:3478", "turn:e2.edge.test:3478"],
            "username": "1797159600:sub-1:s-1:k1",
            "credential": "a/b+c=",
        })
        self.assertEqual(uris, [
            "turn://1797159600%3Asub-1%3As-1%3Ak1:a%2Fb%2Bc%3D@e1.edge.test:3478",
            "turn://1797159600%3Asub-1%3As-1%3Ak1:a%2Fb%2Bc%3D@e2.edge.test:3478",
        ])

    def test_no_single_url_form(self):
        # P4-TURN-2: only `urls`; the old single `url` is not read.
        self.assertEqual(media_worker.turn_uris({"url": "turn:e1.edge.test:3478", "username": "u", "credential": "c"}), [])

    def test_stun_from_the_edges_only(self):
        self.assertEqual(media_worker.stun_uri({"stun": ["stun:e1.edge.test:3478", "stun:e2.edge.test:3478"]}), "stun://e1.edge.test:3478")
        self.assertIsNone(media_worker.stun_uri({"urls": ["turn:e1.edge.test:3478"]}))
        self.assertIsNone(media_worker.stun_uri(None))

    def test_no_third_party_stun_in_the_pipelines(self):
        import pathlib
        src = pathlib.Path(media_worker.__file__).read_text()
        self.assertNotIn("stun.l.google", src)
        self.assertNotIn("13478", src)

    def test_none(self):
        self.assertEqual(media_worker.turn_uris({}), [])
        self.assertEqual(media_worker.turn_uris(None), [])


if __name__ == "__main__":
    unittest.main()
