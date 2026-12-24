"""scripts/check-rust-tls.py: a client library without TLS is refused, a server or a secured one is not."""
import importlib.util
import tomllib
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("check_rust_tls", Path(__file__).resolve().parents[1] / "check-rust-tls.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

CONNECTS = "let (ws, _) = connect_async(&url).await?;"
ANSWERS = "let ws = tokio_tungstenite::accept_async(stream).await?;"


def problems(dependencies, source="", workspace=None):
    return check.problems_in(tomllib.loads(f"[dependencies]\n{dependencies}"), source, workspace)


class RustTls(unittest.TestCase):
    def test_a_websocket_client_needs_tls(self):
        plain = 'tokio-tungstenite = { version = "0.24", default-features = false, features = ["connect", "handshake"] }'
        self.assertEqual(len(problems(plain, CONNECTS)), 1)
        self.assertEqual(len(problems('tokio-tungstenite = "0.24"', CONNECTS)), 1, "its default has no TLS either")
        self.assertEqual(problems(plain.replace('"handshake"', '"handshake", "rustls-tls-native-roots"'), CONNECTS), [])

    def test_a_server_needs_none(self):
        self.assertEqual(problems('tokio-tungstenite = "0.24"', ANSWERS), [])

    def test_http_clients(self):
        self.assertEqual(problems('reqwest = { version = "0.11", features = ["json"] }'), [])
        self.assertEqual(len(problems('reqwest = { version = "0.11", default-features = false, features = ["json"] }')), 1)
        self.assertEqual(problems('reqwest = { version = "0.11", default-features = false, features = ["rustls-tls"] }'), [])
        self.assertEqual(len(problems('hyper = { version = "1", features = ["client"] }')), 1)
        self.assertEqual(problems('hyper = { version = "1", features = ["client"] }\nhyper-rustls = "0.27"'), [])

    def test_renamed_target_and_workspace_dependencies(self):
        self.assertEqual(len(problems('http = { package = "reqwest", version = "0.11", default-features = false }')), 1)
        manifest = tomllib.loads('[target."cfg(unix)".dependencies]\nminreq = "2"')
        self.assertEqual(len(check.problems_in(manifest, "")), 1)
        shared = {"reqwest": {"version": "0.11", "default-features": False}}
        self.assertEqual(len(problems("reqwest.workspace = true", workspace=shared)), 1)
        self.assertEqual(problems('reqwest = { workspace = true, features = ["rustls-tls"] }', workspace=shared), [])


if __name__ == "__main__":
    unittest.main()
