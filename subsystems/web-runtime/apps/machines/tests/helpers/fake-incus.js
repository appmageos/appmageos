import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { rm } from "node:fs/promises";

/**
 * A stand-in Incus daemon on a real socket, with the rules that decide whether a disk survives, as in Incus itself
 * (driver_qemu.go onStop: "Destroy ephemeral virtual machines"; instance_patch.go: `ephemeral` can be changed while running):
 * stopping an ephemeral instance deletes it, and a running instance can't be deleted. `disk` stands for what is inside.
 */
export async function fakeIncus() {
  const instances = new Map();
  const requests = [];
  const refuse = { patch: null };   // set to an HTTP status to make every PATCH fail
  const socketPath = path.join(os.tmpdir(), `incus-${crypto.randomUUID().slice(0, 8)}.sock`);
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = new URL(req.url, "http://incus");
      requests.push(`${req.method} ${url.pathname}`);
      const send = (metadata, status = 200) => { res.writeHead(status); res.end(JSON.stringify(status < 300 ? { metadata } : { error: metadata, error_code: status })); };
      if (url.pathname === "/1.0/instances" && req.method === "GET") return send([...instances.values()]);
      if (url.pathname === "/1.0/instances") {
        instances.set(body.name, { name: body.name, type: body.type, status: "Stopped", ephemeral: body.ephemeral === true, config: body.config || {}, devices: body.devices || {}, disk: "fresh" });
        return send({});
      }
      const [, name, state] = /^\/1\.0\/instances\/([^/]+)(\/state)?$/u.exec(url.pathname) || [];
      const instance = instances.get(name);
      if (!instance) return send("Instance not found", 404);
      if (state && req.method === "PUT") {
        instance.status = body.action === "stop" ? "Stopped" : "Running";
        if (body.action === "stop" && instance.ephemeral) instances.delete(name);
        return send({});
      }
      if (req.method === "PATCH") {
        if (refuse.patch) return send("Failed to write database: disk full", refuse.patch);
        if (typeof body.ephemeral === "boolean") instance.ephemeral = body.ephemeral;
        return send({});
      }
      if (req.method === "DELETE") {
        if (instance.status === "Running") return send("Instance is running", 400);
        instances.delete(name);
        return send({});
      }
      return send(instance);
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return { instances, requests, refuse, socketPath, close: async () => { server.closeAllConnections?.(); server.close(); await rm(socketPath, { force: true }); } };
}
