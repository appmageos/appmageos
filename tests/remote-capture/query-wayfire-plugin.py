#!/usr/bin/env python3
import json
import os
import socket
import struct


def call(method):
    payload = json.dumps({"method": method, "data": {}}, separators=(",", ":")).encode()
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    connection.connect(os.environ["WAYFIRE_SOCKET"])
    connection.sendall(struct.pack("=I", len(payload)) + payload)
    size = struct.unpack("=I", connection.recv(4))[0]
    response = b""
    while len(response) < size:
        response += connection.recv(size - len(response))
    connection.close()
    return json.loads(response)


print(call("list-methods"))
print(call("appmage-remote/list-targets"))
