"""Run an ephemeral loopback-only mesh edge for the WebKit video fixture."""
import atexit
import base64
import hashlib
import hmac
import json
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time
from urllib.parse import quote


SUMMARY = {}


def start_edge(binary):
    state = tempfile.TemporaryDirectory()
    atexit.register(state.cleanup)
    root = Path(state.name)
    secret = secrets.token_urlsafe(32)
    (root / "turn.json").write_text(json.dumps({"k1": secret}))
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
                    "ec_paramgen_curve:P-256", "-nodes", "-keyout", "key.pem",
                    "-out", "cert.pem", "-days", "1", "-subj", "/CN=edge.test",
                    "-addext", "subjectAltName=DNS:turn.edge.test,DNS:e1.edge.test"],
                   cwd=root, check=True, timeout=10)
    files = {name: str(root / "cert.pem") for name in ("edgeCert", "meshCert", "meshCa")}
    files.update(edgeKey=str(root / "key.pem"), meshKey=str(root / "key.pem"),
                 turnSecrets=str(root / "turn.json"))
    config = dict(edgeId="e1", edgeDomain="edge.test", files=files,
                  tlsListen="127.0.0.1:14431", meshListen="127.0.0.1:17441",
                  udpListen="127.0.0.1:13471",
                  tokenKeys={"1f5fe64ec2f8c901": "QwRr/kCSs+lJlOraFdzCDYqqB7ZY/TlU644O+4vcpd4="})
    (root / "edge.json").write_text(json.dumps(config))
    import os, re, sys
    from collections import Counter
    level = os.environ.get("WEBKIT_EDGE_LOG", "warn")
    edge_log = open(root / "edge.log", "wb")
    child = subprocess.Popen(["timeout", "155", str(binary), "serve", "--config",
                              "edge.json", "--log-level", level], cwd=root,
                             stdout=edge_log, stderr=edge_log)

    def stop():
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=5)
        if not edge_log.closed:
            edge_log.close()
        # Redacted summary: digits, hex and quoted values collapse, so no
        # addresses, ports or credentials are printed.
        lines = (root / "edge.log").read_text(errors="replace").splitlines()
        norm = Counter(re.sub(r"[0-9a-f]{6,}|\d+|\"[^\"]*\"", "#", re.sub(r"^\S+\s+", "", l))[:160] for l in lines)
        # Per-router data counts from the debug trace (counts and drop reasons only, no
        # addresses): the last line of each router.
        stats = {}
        for l in lines:
            try:
                msg = json.loads(l).get("msg", "")
            except ValueError:
                continue
            m = re.match(r"turn stats (?:final )?(\{.*\})$", msg)
            if m:
                s = json.loads(m.group(1))
                stats[s["router"]] = s
        return {"edge-log": norm.most_common(40), "turn-stats": [stats[k] for k in sorted(stats)]}

    atexit.register(stop)
    SUMMARY["edge"] = stop
    for _ in range(50):
        if child.poll() is not None:
            raise RuntimeError("edge exited")
        try:
            with socket.create_connection(("127.0.0.1", 14431), timeout=0.2):
                break
        except OSError:
            time.sleep(0.1)
    else:
        raise RuntimeError("edge startup timeout")

    def credentials():
        name = f"{int(time.time())+200}:fixture:{secrets.token_hex(8)}:k1"
        password = base64.b64encode(hmac.new(secret.encode(), name.encode(), hashlib.sha256).digest()).decode()
        return name, password

    user, key = credentials()
    worker = f"turn://{quote(user, safe='')}:{quote(key, safe='')}@127.0.0.1:13471"
    user, key = credentials()
    return worker, dict(urls=["turn:127.0.0.1:13471"], username=user, credential=key)

