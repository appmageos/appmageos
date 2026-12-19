"""Exercise routed Android traffic in three throwaway Linux network namespaces."""
import os
from pathlib import Path
import socket
import subprocess
import sys
import unittest


def run(*args, **kwargs):
    subprocess.run(args, check=True, timeout=5, **kwargs)


def isolated_probe():
    from appmage_dbus_server.firewall import default_policy, render_ruleset
    # Never install a policy in an inherited network namespace.
    parent = os.readlink("/proc/self/ns/net")
    os.unshare(os.CLONE_NEWNET)
    if os.readlink("/proc/self/ns/net") == parent or socket.if_nameindex() != [(1, "lo")]:
        raise RuntimeError("Expected a fresh isolated router namespace")
    router = os.open("/proc/self/ns/net", os.O_RDONLY)
    peers = []
    try:
        # Disable duplicate address detection only inside the disposable router.
        Path("/proc/sys/net/ipv6/conf/default/accept_dad").write_text("0")
        policy = render_ruleset(default_policy()).encode()
        run("nft", "--check", "-f", "-", input=policy)
        for n, name in enumerate(("external0", "waydroid0"), 1):
            run("ip", "link", "add", name, "type", "veth", "peer", "name", "peer")
            run("ip", "addr", "add", f"192.0.{n}.1/24", "dev", name)
            run("ip", "-6", "addr", "add", f"fd00:{n}::1/64", "dev", name, "nodad")
            run("ip", "link", "set", name, "up")
            os.unshare(os.CLONE_NEWNET)
            peer = os.open("/proc/self/ns/net", os.O_RDONLY)
            peers.append(peer)
            os.setns(router, os.CLONE_NEWNET)
            run("ip", "link", "set", "peer", "netns", f"/proc/{os.getpid()}/fd/{peer}")
            os.setns(peer, os.CLONE_NEWNET)
            Path("/proc/sys/net/ipv6/conf/peer/accept_dad").write_text("0")
            run("ip", "link", "set", "peer", "up")
            run("ip", "addr", "add", f"192.0.{n}.2/24", "dev", "peer")
            run("ip", "-6", "addr", "add", f"fd00:{n}::2/64", "dev", "peer", "nodad")
            run("ip", "route", "add", "default", "via", f"192.0.{n}.1")
            run("ip", "-6", "route", "add", "default", "via", f"fd00:{n}::1")
            os.setns(router, os.CLONE_NEWNET)
        Path("/proc/sys/net/ipv4/ip_forward").write_text("1")
        Path("/proc/sys/net/ipv6/conf/all/forwarding").write_text("1")

        def endpoint(peer, family, address):
            os.setns(peer, os.CLONE_NEWNET)
            try:
                sock = socket.socket(family, socket.SOCK_DGRAM)
                sock.settimeout(1)
                sock.bind((address, 0))
                return sock
            finally:
                os.setns(router, os.CLONE_NEWNET)

        def exercise(blocked):
            for family, host, guest in [(socket.AF_INET, "192.0.1.2", "192.0.2.2"),
                                        (socket.AF_INET6, "fd00:1::2", "fd00:2::2")]:
                with endpoint(peers[0], family, host) as external, endpoint(peers[1], family, guest) as android:
                    external.sendto(b"inbound", android.getsockname())
                    try:
                        data = android.recv(32)
                    except TimeoutError:
                        if not blocked:
                            raise
                    else:
                        if blocked or data != b"inbound":
                            raise AssertionError("unexpected inbound packet")
                    # A fresh source port ensures the reply has its own conntrack entry.
                    with endpoint(peers[1], family, guest) as client:
                        client.sendto(b"request", external.getsockname())
                        data, sender = external.recvfrom(32)
                        if data != b"request":
                            raise AssertionError("outbound failed")
                        external.sendto(b"response", sender)
                        if client.recv(32) != b"response":
                            raise AssertionError("reply failed")

        exercise(False)
        run("nft", "-f", "-", input=policy)
        exercise(True)
    finally:
        for fd in [router, *peers]:
            os.close(fd)


@unittest.skipUnless(hasattr(os, "setns") and os.environ.get("APPMAGE_TEST_NETNS") == "1",
                     "requires opt-in Linux user namespaces and Python 3.12")
class AndroidNetworkTests(unittest.TestCase):
    def test_unsolicited_forwarding_and_return_traffic(self):
        root = Path(__file__).resolve().parents[2]
        env = dict(os.environ,
                   PYTHONPATH=str(root / "mkosi.extra/usr/lib/appmage"))
        subprocess.run(["unshare", "--user", "--map-root-user", sys.executable,
                        "-B", __file__, "--probe"], env=env, timeout=30, check=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--probe"]:
        isolated_probe()
    else:
        unittest.main()
