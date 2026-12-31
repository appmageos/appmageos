// The first system offered had no image to download, two "desktops" were servers, three images had left the image server, and an
// app container was never downloaded. docs/usage.md, "Where systems and images come from".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { IncusProvider } from "@appmage/app-sdk/compute";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";
import MachinesService from "../src/server/services/MachinesService.js";
import { ComponentCatalog } from "../src/server/services/machines/managers/ComponentCatalog.js";
import { DEFAULT_VM_CATALOG } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { DEFAULT_CONTAINER_CATALOG } from "../src/client/components/dialogs/MachinesCreateSystemContainerDialog.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

/** A stand-in Podman service: `images` are on the computer, `registry` can be downloaded. As in Podman, a pull answers 200 also when it fails. */
async function fakePodman({ images = [], registry = [] } = {}) {
  const has = new Set(images), requests = [];
  const socketPath = path.join(os.tmpdir(), `podman-${crypto.randomUUID().slice(0, 8)}.sock`);
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://podman"), send = (status, text = "") => { res.writeHead(status); res.end(text); };
      requests.push(`${req.method} ${url.pathname.replace("/v4.0.0/libpod", "")}`);
      const exists = /\/images\/([^/]+)\/exists$/u.exec(url.pathname);
      if (exists) return has.has(decodeURIComponent(exists[1])) ? send(204) : send(404, JSON.stringify({ message: "no such image" }));
      if (url.pathname.endsWith("/images/pull")) {
        const name = url.searchParams.get("reference");
        if (!registry.includes(name)) return send(200, `${JSON.stringify({ stream: `Trying to pull ${name}...\n` })}\n${JSON.stringify({ error: "manifest unknown" })}\n`);
        has.add(name);
        return send(200, `${JSON.stringify({ stream: "Copying blob\n" })}\n${JSON.stringify({ images: ["abc"], id: "abc" })}\n`);
      }
      if (url.pathname.endsWith("/containers/create")) return has.has(JSON.parse(raw).image) ? send(201, JSON.stringify({ Id: "c1" })) : send(404, JSON.stringify({ message: "no such image" }));
      send(404, "{}");
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  return { socketPath, requests, provider: new PodmanProvider({ socketPath }), close: () => new Promise(resolve => server.close(resolve)) };
}

describe("app containers", () => {
  let podman;
  afterEach(async () => { await podman.close(); });
  const make = (reference, options) => podman.provider.createInstance({ name: "web", source: { type: "oci", reference } }, options);

  test("an image that is not here is downloaded first, and that is said", async () => {
    podman = await fakePodman({ registry: ["docker.io/library/nginx:alpine"] });
    let said = 0;
    expect((await make("docker.io/library/nginx:alpine", { onDownload: () => { said += 1; } })).Id).toBe("c1");
    expect(said).toBe(1);
  });

  test("one that is here is used without the network", async () => {
    podman = await fakePodman({ images: ["localhost/mine:1"] });
    await make("localhost/mine:1");
    expect(podman.requests.some(line => line.includes("/images/pull"))).toBe(false);
  });

  test("a failed download is a failure, although the engine answers 200", async () => {
    podman = await fakePodman();
    await expect(podman.provider.pullImage("docker.io/library/nope:1")).rejects.toMatchObject({ code: "IMAGE_PULL_FAILED" });
    await expect(make("docker.io/library/nope:1")).rejects.toThrow("The image could not be downloaded.");
    expect(podman.requests.some(line => line.includes("/containers/create"))).toBe(false);
  });
});

describe("the catalogue", () => {
  const remote = ComponentCatalog.list({}).filter(item => item.source?.type === "incus-remote");

  test("a system offered with a desktop has one", () => {
    for (const item of remote) expect(`${item.id} ${item.profile === "gui"}`).toBe(`${item.id} ${/\/desktop/u.test(item.source.alias)}`);
  });

  test("no image that has left the image server", () => {
    const gone = ["fedora/40", "gentoo", "alpine/3.20"];
    for (const item of remote) expect(gone).not.toContain(item.source.alias.replace(/\/cloud$/u, ""));
    const pull = readFileSync(new URL("../src/client/components/dialogs/MachinesPullImageDialog.js", import.meta.url), "utf8");
    for (const alias of gone) expect(pull).not.toContain(`"images:${alias}"`);
  });

  test("the dialogs show the same systems before the catalogue has loaded", () => {
    const aliases = (type) => ComponentCatalog.list({ runtimeType: type }).filter(item => item.source.type === "incus-remote").map(item => item.source.alias).sort();
    expect(DEFAULT_VM_CATALOG.filter(item => !item.requiresIso).map(item => item.source.alias).sort()).toEqual(aliases("incus-vm"));
    expect(DEFAULT_CONTAINER_CATALOG.map(item => item.alias).sort()).toEqual(aliases("incus-container"));
  });
});

describe("AppMageOS and wrong sources", () => {
  let dir, service;
  beforeEach(() => { dir = path.join(os.tmpdir(), `machines-catalogue-${crypto.randomUUID()}`); service = new MachinesService({ getService: async () => null }, { availability: NO_ENGINE, baseDir: dir }); });
  afterEach(async () => { await service.stop().catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  const offered = async (aliases) => {
    service.incusProvider.hasLocalAlias = async (alias) => { if (!aliases) throw new Error("no Incus"); return aliases.includes(alias); };
    return (await service.listCatalog({ runtimeType: "incus-vm" })).filter(item => item.id === "appmageos").map(item => item.source.alias);
  };

  test("AppMageOS is offered only where its image is, by the name it has there", async () => {
    expect(await offered([])).toEqual([]);
    expect(await offered(null)).toEqual([]);
    expect(await offered(["appmageos-dev"])).toEqual(["appmageos-dev"]);
    expect(await offered(["appmageos"])).toEqual(["appmageos"]);
  });

  test("a machine is never made from another system than the chosen one", async () => {
    const provider = new IncusProvider({ socketPath: "/nonexistent", remoteConfigPaths: [] }), sent = [];
    provider._request = async (method, route) => { sent.push(`${method} ${route}`); if (route.includes("/images/aliases/")) throw Object.assign(new Error("not found"), { statusCode: 404 }); return {}; };
    const make = (source) => provider.createInstance({ name: "m", runtimeType: "incus-vm", hardware: { gpu: { type: "none" } }, source });
    await expect(make({ type: "appmage-artifact", alias: "appmageos" })).rejects.toMatchObject({ code: "IMAGE_NOT_FOUND" });
    await expect(make({ type: "iso", reference: "custom-iso" })).rejects.toMatchObject({ code: "ISO_REQUIRED" });
    await expect(make({ type: "oci", reference: "nginx" })).rejects.toMatchObject({ code: "IMAGE_REQUIRED" });
    expect(sent).not.toContain("POST /1.0/instances");
  });
});
