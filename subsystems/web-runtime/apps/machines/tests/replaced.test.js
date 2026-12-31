// What takes the place of something else is on the disk before that is deleted. docs/usage.md, "Reaching a machine".
import { test, expect } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { deleteReplaced, writeOut } from "../src/server/services/machines/managers/Replaced.js";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";
import { LinuxBox } from "../src/server/services/machines/boxes/LinuxBox.js";

const SOURCE = path.join(import.meta.dir, "../src/server");

// A new place that deletes an instance is added here with its reason, or uses deleteReplaced.
const ALLOWED = {
  "OpenPorts.js": ["next"],                                       // a copy that did not become the machine
  "ComponentManager.js": ["next", "leftover", "comp.runtimeName"], // the same; and Delete, where nothing takes its place (one place, counted below)
  "Replaced.js": ["name"],
  "LinuxBox.js": ["current.id"]                                   // Delete of a Box
};
// Podman's own command and requests to an engine: only in the one function that deletes, or for a container that nothing replaces.
const DIRECT = {
  "PodmanProvider.js": ["containers/${encodeURIComponent(nameOrId)}"],
  "LinuxBox.js": ["id", "worker.Id"]                              // deleteInstance itself; the installer's own helper container
};
const direct = (code) => [...code.matchAll(/(?:this|engine|runtime|podman)\.run\(\[\s*(?:"container",\s*)?"rm",\s*(?:"-[^"]*",\s*)*([\w.]+)|"DELETE"[^`"']*[`"'][^`"']*?((?:containers|instances)\/[^?`"']*)/gu)].map((found) => found[1] || found[2]);

test("nothing deletes what was replaced except through deleteReplaced", async () => {
  const seen = [];
  for (const file of (await readdir(SOURCE, { recursive: true })).filter((name) => name.endsWith(".js"))) {
    const code = await readFile(path.join(SOURCE, file), "utf8");
    for (const [, target] of code.matchAll(/\.deleteInstance\(([\w.]+)/gu)) {
      expect([file, target, (ALLOWED[path.basename(file)] || []).includes(target)]).toEqual([file, target, true]);
      seen.push(target);
    }
    for (const target of direct(code)) expect([file, target, (DIRECT[path.basename(file)] || []).includes(target)]).toEqual([file, target, true]);
  }
  expect(seen.filter((target) => target === "comp.runtimeName")).toHaveLength(1);
  expect(direct('await this.run(["rm", current.id]); x.run(["container", "rm", "--force", old]); engine.run(["container", "rm", "--force", old]); this._request("DELETE", `/v4.0.0/libpod/containers/${name}?force=true`)')).toEqual(["current.id", "old", "containers/${name}"]);
});

test("the old one stays when the disk says no", async () => {
  const calls = [];
  const engine = { writeOut: async () => { calls.push("disk"); }, deleteInstance: async (name) => { calls.push(name); } };
  await deleteReplaced(engine, "old");
  expect(calls).toEqual(["disk", "old"]);
  engine.writeOut = async () => { throw new Error("no"); };
  await expect(deleteReplaced(engine, "old")).rejects.toThrow("no");
  expect(calls).toHaveLength(2);
  await expect(writeOut("/nonexistent/folder")).rejects.toThrow();
});

test("a Box is made again only when its new image is on the disk", async () => {
  const calls = [];
  const box = new LinuxBox({ run: async ([first]) => { calls.push(first); return { stdout: first === "info" ? "" : "[]" }; } });
  Object.assign(box, { inspect: async () => ({ id: "old", running: false }), homeVolume: async () => "home" });
  await expect(box.replaceStopped({ id: "x", profile: "ubuntu" }, { create: async () => calls.push("create") })).rejects.toThrow("where it keeps its files");
  expect(calls).toEqual(["info"]);
});

test("Podman's words for a container whose files are gone", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "machines-replaced-")), socketPath = path.join(dir, "podman.sock");
  const gone = `getting graph driver info "${"a".repeat(64)}": faccessat /var/lib/containers/overlay/${"b".repeat(64)}: no such file or directory`;
  const kept = "localhost/appmage-kept/x:kept", deleted = [];
  let used = false;
  const server = http.createServer((request, reply) => {
    if (request.method === "DELETE") { deleted.push(decodeURIComponent(request.url)); return reply.end("{}"); }
    if (request.url.includes("/containers/json")) return reply.end(JSON.stringify([{ Names: ["half"], State: "removing" }, ...(used ? [{ Names: ["web"], Image: kept }] : [])]));
    reply.writeHead(500, { "Content-Type": "application/json" }); reply.end(JSON.stringify({ message: /gone|kept/u.test(request.url) ? gone : "statfs /home/me/photos: no such file or directory" })); });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const podman = new PodmanProvider({ socketPath });
    expect((await podman.getInstance("gone").catch((error) => error)).code).toBe("INSTANCE_DAMAGED");
    await podman.deleteImage(kept);   // its files are gone too
    await podman.deleteOwnImage(kept);
    used = true;
    expect(await podman.deleteOwnImage(kept)).toBe(false);
    expect(deleted).toEqual([`/v4.0.0/libpod/images/${kept}`, `/v4.0.0/libpod/images/${kept}?force=true`]);
    expect((await podman.getInstance("half").catch((error) => error)).code).toBe("INSTANCE_DAMAGED");   // whatever is missing first
    expect((await podman.getInstance("else").catch((error) => error)).code).toBeUndefined();
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
});

test("one half image does not hide the others: it goes, unless a container was made from it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "machines-half-")), socketPath = path.join(dir, "podman.sock");
  const [half, used, odd] = ["1", "2", "3"].map((digit) => digit.repeat(64));
  const gone = `layer x: faccessat /store/overlay/${"b".repeat(64)}: no such file or directory`;
  let checks = 0, late = null, images = [half, "whole"], deleted = [], problems = { [half]: [gone], [odd]: ["layer x: not accounted for"] };
  const server = http.createServer((request, reply) => {
    const say = (code, body) => { reply.writeHead(code, { "Content-Type": "application/json" }); reply.end(JSON.stringify(body)); };
    if (request.method === "DELETE") { const id = request.url.split("/").at(-1).split("?")[0]; deleted.push(id); images = images.filter((item) => item !== id); return say(late === "gone" ? 404 : 200, {}); }
    if (request.url.includes("/system/check")) { checks++; return request.url.includes("repair") ? say(500, {}) : say(200, { Images: problems }); }
    if (request.url.includes("/containers/json")) return say(200, [{ Names: ["web"], ImageID: used }]);
    return images.some((id) => Object.hasOwn(problems, id) && id !== odd) ? say(500, { message: gone }) : say(200, images.map((Id) => ({ Id })));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const podman = new PodmanProvider({ socketPath });
    expect(await Promise.all([podman.listImages(), podman.listImages(), podman.listImages()])).toEqual(Array(3).fill([{ Id: "whole" }]));
    expect([deleted, checks]).toEqual([[half], 1]);
    Object.assign(images, [half]); deleted = []; late = "gone";   // somebody else was faster
    expect(await podman.dropHalfImages()).toBe(1);
    images = [used, "whole"];
    problems = { [used]: [gone] };
    await expect(podman.listImages()).rejects.toMatchObject({ code: "INSTANCE_DAMAGED" });
    expect([deleted, images]).toEqual([[half], [used, "whole"]]);
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
});
