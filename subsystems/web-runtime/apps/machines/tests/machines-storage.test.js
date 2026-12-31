// The storage of virtual machines had a fixed size nobody could see or change, and a download that could not fit failed after
// all of it had been fetched, with the engine's words. docs/usage.md, "Storage for virtual machines and system containers".
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { realpath, rm } from "node:fs/promises";
import MachinesService from "../src/server/services/MachinesService.js";
import { MachinesImagesView } from "../src/client/components/views/MachinesImagesView.js";
import { MachinesGrowStorageDialog } from "../src/client/components/dialogs/MachinesGrowStorageDialog.js";
import { MachinesStatusStrip } from "../src/client/components/MachinesStatusStrip.js";
import { fakeIncus } from "./helpers/fake-incus.js";
import { formDom } from "./helpers/form-dom.js";
import { NO_ENGINE } from "./helpers/no-engine.js";

const GIB = 1024 ** 3;
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
const SERVER = "https://images.example";
const arch = { x64: "x86_64", arm64: "aarch64" }[os.arch()] || os.arch();

describe("the storage machines share", () => {
  let dir, incus, service, disk, images, env, wl;
  const code = promise => promise.then(() => null, error => error.code);
  const make = (spec = {}) => service.componentManager.createComponent({ environmentId: env.id, workloadId: wl.id, name: "vm", runtimeType: "incus-vm", hardware: { gpu: { type: "none" } }, source: { type: "incus-remote", remote: "images", alias: "ubuntu/24.04/desktop" }, ...spec });

  beforeEach(async () => {
    dir = path.join(await realpath(os.tmpdir()), `machines-storage-${crypto.randomUUID()}`);
    incus = await fakeIncus();
    disk = { totalBytes: 200 * GIB, availableBytes: 32 * GIB, thresholdBytes: 2 * GIB };
    images = [
      { type: "container", architecture: arch, size: 1, aliases: [{ name: "ubuntu/24.04/desktop" }] },
      { type: "virtual-machine", architecture: "other", size: 1, aliases: [{ name: "ubuntu/24.04/desktop" }] },
      { type: "virtual-machine", architecture: arch, size: 1.2 * GIB, aliases: [{ name: "ubuntu/24.04/desktop" }] }
    ];
    service = new MachinesService({ getService: async () => null }, { availability: NO_ENGINE,
      baseDir: path.join(dir, "data"), loginMarker: path.join(dir, "login"), storage: { space: async () => disk },
      incus: { socketPath: incus.socketPath, remoteConfigPaths: [], discoverDefaultRemotes: async () => ({ images: { addr: SERVER, protocol: "simplestreams" } }),
        runClient: async () => ({ stdout: JSON.stringify(images) }) }
    });
    service.podmanProvider.listInstances = async () => [];
    env = await service.environmentManager.createEnvironment({ name: "Lab" });
    wl = await service.workloadManager.createWorkload({ environmentId: env.id, name: "stack" });
  });
  afterEach(async () => { await service.stop().catch(() => {}); await incus.close(); await rm(dir, { recursive: true, force: true }); });

  test("size, use and the most it can be made, which leaves this computer its own free space", async () => {
    // It holds 5 GiB and the disk has 32 free, 2 of them reserved: full, it could be 35 at most.
    expect(await service.storage.read()).toMatchObject({ sizeBytes: 20 * GIB, usedBytes: 5 * GIB, freeBytes: 15 * GIB, maxSizeBytes: 35 * GIB, canGrow: true });
    disk.availableBytes = 3 * GIB;
    expect(await service.storage.read()).toMatchObject({ maxSizeBytes: 20 * GIB, canGrow: false, reason: "disk-full" });
    incus.pool.config.source = "/dev/sdb1";
    expect(await service.storage.read()).toMatchObject({ canGrow: false, reason: "not-growable" });
    incus.refuse.pool = 403;
    expect(await code(service.storage.read())).toBe("STORAGE_UNREADABLE");
  });

  test("it grows, never shrinks, and never past what the disk can spare", async () => {
    expect((await service.storage.grow("35GiB")).sizeBytes).toBe(35 * GIB);
    expect(incus.pool.config.size).toBe("35GiB");
    incus.requests.length = 0;
    expect(await code(service.storage.grow("36GiB"))).toBe("STORAGE_TOO_LARGE");
    expect(await code(service.storage.grow("35GiB"))).toBe("STORAGE_ONLY_GROWS");
    expect(await code(service.storage.grow("10GiB"))).toBe("STORAGE_ONLY_GROWS");
    expect(await code(service.storage.grow("much"))).toBe("INVALID_SIZE");
    incus.pool.config.source = "/dev/sdb1";
    expect(await code(service.storage.grow("36GiB"))).toBe("STORAGE_NOT_GROWABLE");
    expect(incus.requests.some(line => line.startsWith("PATCH"))).toBe(false);
  });

  test("a growth the engine only claims is no success, and two at once are not started", async () => {
    incus.pool.grown = false;
    expect((await Promise.all([code(service.storage.grow("30GiB")), code(service.storage.grow("31GiB"))])).sort()).toEqual(["STORAGE_BUSY", "STORAGE_GROW_FAILED"]);
    Object.assign(incus.pool, { grown: true, space: false });
    expect(await code(service.storage.grow("30GiB"))).toBe("STORAGE_GROW_FAILED");   // the setting changed, the space did not
  });

  test("a machine whose image can't fit is refused before the download, and nothing is made", async () => {
    incus.pool.used = 18.5 * GIB;   // 1.5 free, and the image unpacks to more than 2
    expect(await code(make())).toBe("POOL_FULL");
    incus.pool.used = 5 * GIB;
    disk.availableBytes = 3 * GIB;
    expect(await code(make())).toBe("DISK_FULL");
    expect(incus.instances.size).toBe(0);
    expect(await service.metadataStore.listComponents("user")).toEqual([]);
    expect(await code(service.imageManager.pullImage("incus-vm", "images:ubuntu/24.04/desktop"))).toBe(null);
    disk.availableBytes = 1 * GIB;
    expect(await code(service.imageManager.pullImage("incus-vm", "images:ubuntu/24.04/desktop"))).toBe("DISK_FULL");
    expect(service.operationManager.listOperations()).toHaveLength(1);
    await service.imageManager.whenIdle();
  });

  test("what isn't known is never a refusal", async () => {
    incus.pool.used = 19.9 * GIB;
    images = [];
    await make({ name: "unknown-size" });
    images = [{ type: "virtual-machine", architecture: arch, size: 9 * GIB, aliases: [{ name: "ubuntu/24.04/desktop" }] }];
    await make({ name: "empty", source: { type: "none" } });
    incus.refuse.pool = 403;
    await make({ name: "unreadable" });
    expect(incus.instances.size).toBe(3);
  });

  test("a disk that fills up while the machine is made is said in words a person can act on", async () => {
    incus.refuse.create = 500;
    const error = await make().catch(reason => reason);
    expect(error.code).toBe("NO_SPACE");
    expect(error.message).toContain("Make the storage for virtual machines larger");
    expect(error.message).not.toContain("Incus");
  });
});

describe("in the window", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom, opened;
  beforeEach(() => { dom = formDom(); opened = []; globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });
  const say = (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_all, key) => values[key]);
  const storage = { sizeBytes: 20 * GIB, usedBytes: 5 * GIB, freeBytes: 15 * GIB, maxSizeBytes: 35 * GIB, canGrow: true };
  const words = () => dom.container.all().map(el => el.text).join(" ");
  const view = async answer => {
    const images = new MachinesImagesView({ t: say, rpc: async () => { if (answer instanceof Error) throw answer; return answer; }, refusal: error => error.message, showGrowStorageDialog: value => opened.push(value) });
    images.container = dom.container;
    images.setImages([]);
    await settle();
  };

  test("Images shows used, size and free, and offers to make it larger only when that can work", async () => {
    await view(storage);
    expect(words()).toContain("5 GB of 20 GB used, 15 GB free");
    await dom.container.querySelector(".action-grow-storage").fire("click");
    expect(opened).toEqual([storage]);
    await view({ ...storage, canGrow: false, reason: "disk-full" });
    expect(dom.container.querySelector(".action-grow-storage")).toBeFalsy();
    expect(words()).toContain("no space left to make it larger");
    await view(new Error("The storage can't be read."));
    expect(words()).toContain("The storage can't be read.");
  });

  test("the dialog takes only a size that can work, and stays open with the reason when it is refused", async () => {
    const asked = []; let refuse = true;
    const dialog = new MachinesGrowStorageDialog({ storage, container: dom.container, app: { loadImages() {}, refusal: error => error.message, executeCommand: async (id, input) => { asked.push([id, input]); if (refuse) throw new Error("no room"); } } });
    Object.defineProperty(dialog, "t", { configurable: true, value: say });
    let closed = false; dialog.close = () => { closed = true; };
    dialog.render();
    const field = dom.container.querySelector("#storage-size"), said = dom.container.querySelector(".storage-said");
    for (const wrong of ["20", "36", "", "30.5"]) { field.value = wrong; await dialog.submit(); expect(said.textContent).toContain("21"); }
    expect(asked).toEqual([]);
    field.value = "30";
    await dialog.submit();
    expect([closed, said.textContent]).toEqual([false, "no room"]);
    refuse = false;
    await dialog.submit();
    expect(closed).toBe(true);
    expect(asked[1]).toEqual(["machines.storage.grow", { sizeGb: 30 }]);
  });

  test("a download that failed for lack of space says that, not to check the connection", () => {
    const strip = new MachinesStatusStrip({ t: say });
    expect(strip.failedHtml({ metadata: { reference: "x" }, errorCode: "NO_SPACE", error: "There is no space left for this." })).toContain("There is no space left");
  });
});
