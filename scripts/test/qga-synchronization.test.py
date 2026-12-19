import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("qga_client", Path(__file__).parents[1] / "qga-client.py")
qga = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qga)


class FakeSocket:
    def __init__(self, stale=b'', echo=True):
        self.stale = stale
        self.echo = echo
        self.sent = []
        self.chunks = []

    def sendall(self, data):
        self.sent.append(data)
        request = json.loads(data[1:])
        token = request['arguments']['id']
        stream = self.stale
        if self.echo:
            stream += b'\xff' + json.dumps({'return': token}).encode() + b'\n'
        # Split every byte: stale partial JSON and the sentinel may span reads.
        self.chunks = [stream[i:i + 1] for i in range(len(stream))]

    def recv(self, count):
        return self.chunks.pop(0) if self.chunks else b''

    def settimeout(self, value):
        self.timeout = value


class SynchronizationTests(unittest.TestCase):
    def test_stale_execution_and_errors_are_discarded_before_matching_echo(self):
        socket = FakeSocket(b'{"return":{"pid":"ld"}}\n{"error":{"desc":"stale"}}\npartial-json')
        qga.synchronize(socket)
        self.assertEqual(len(socket.sent), 1)
        self.assertTrue(socket.sent[0].startswith(b'\xff'))
        self.assertEqual(json.loads(socket.sent[0][1:])['execute'], 'guest-sync-delimited')

    def test_wrong_token_cannot_admit_an_operation(self):
        socket = FakeSocket(b'\xff{"return":-1}\n', echo=False)
        with self.assertRaises(ConnectionError):
            qga.synchronize(socket)
        self.assertEqual(len(socket.sent), 1, "only synchronization, no execution")

    def test_each_connection_uses_a_fresh_positive_integer(self):
        sockets = [FakeSocket(), FakeSocket()]
        for socket in sockets:
            qga.synchronize(socket)
        tokens = [json.loads(socket.sent[0][1:])['arguments']['id'] for socket in sockets]
        self.assertTrue(all(isinstance(token, int) and token >= 0 for token in tokens))
        self.assertNotEqual(tokens[0], tokens[1])


if __name__ == '__main__':
    unittest.main()
