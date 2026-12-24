"""appmage-session-token: asks once more with the account's session secret (TASK-1004)."""
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from importlib.machinery import SourceFileLoader
from pathlib import Path

sys.dont_write_bytecode = True
SCRIPT = Path(__file__).resolve().parents[1] / "mkosi.extra/usr/lib/appmage/appmage-session-token"


class SessionToken(unittest.TestCase):
    def setUp(self):
        loader = SourceFileLoader("appmage_session_token", str(SCRIPT))
        self.tool = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(self.tool)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tool.SECRETS = folder.name
        self.secret_file = Path(folder.name) / str(os.getuid())
        self.asked = []
        self.makes_secret = True
        case = self

        class Gateway(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                case.asked.append(body["params"].get("sessionSecret"))
                good = case.secret_file.exists() and case.asked[-1] == case.secret_file.read_text().strip()
                if not good and case.makes_secret:
                    case.secret_file.write_text("s" * 64 + "\n")
                answer = {"result": {"success": True, "sessionToken": "token"}} if good else {"error": {"code": "SESSION_SECRET_REQUIRED"}}
                self.send_response(200 if good else 403)
                self.end_headers()
                self.wfile.write(json.dumps(answer).encode())

            def log_message(self, *_args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Gateway)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.tool.GATEWAY = f"http://127.0.0.1:{server.server_port}/rpc"

    def run_tool(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = self.tool.main()
        return code, out.getvalue()

    def test_first_request_of_a_boot_is_sent_again_with_the_secret(self):
        self.assertEqual(self.run_tool(), (0, "token"))
        self.assertEqual(self.asked, ["", "s" * 64])
        self.assertEqual(self.run_tool(), (0, "token"))
        self.assertEqual(len(self.asked), 3, "the secret is known now")

    def test_a_refusal_is_final_and_prints_nothing(self):
        self.makes_secret = False
        self.assertEqual(self.run_tool(), (1, ""))
        self.assertEqual(len(self.asked), 2)


if __name__ == "__main__":
    unittest.main()
