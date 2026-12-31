// The images page. "Launch Instance" and "Pull" forgot which image was chosen; deleting an image took the containers made
// from it along; an engine that didn't answer looked like a computer without images; and a downloaded file could be
// "attached" although nothing could take it.
import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { ImageManager } from "../src/server/services/machines/managers/ImageManager.js";
import { PodmanProvider } from "../src/server/services/machines/providers/PodmanProvider.js";
import { MachinesStatusStrip } from "../src/client/components/MachinesStatusStrip.js";
import { MachinesImagesView } from "../src/client/components/views/MachinesImagesView.js";
import { MachinesCreateContainerDialog } from "../src/client/components/dialogs/MachinesCreateContainerDialog.js";
import { MachinesCreateSystemContainerDialog } from "../src/client/components/dialogs/MachinesCreateSystemContainerDialog.js";
import { MachinesCreateVmDialog } from "../src/client/components/dialogs/MachinesCreateVmDialog.js";
import { MachinesPullImageDialog } from "../src/client/components/dialogs/MachinesPullImageDialog.js";
import { formDom } from "./helpers/form-dom.js";
import { machinesWindow } from "./helpers/machines-window.js";

const refused = (code) => async () => { throw Object.assign(new Error("connect"), { code }); };

describe("the service", () => {
  const podman = ({ containers = [], tags = ["docker.io/library/nginx:latest"], conflict = false } = {}) => {
    const provider = new PodmanProvider(), deleted = [];
    provider._request = async (method, path) => {
      if (method === "GET" && path.includes("/images/")) return { Id: "full-id", RepoTags: tags };
      if (method === "GET") return containers;
      deleted.push(decodeURIComponent(path));
      if (conflict) throw Object.assign(new Error("image is in use by a container"), { statusCode: 409 });
      return {};
    };
    return { manager: new ImageManager({ podmanProvider: provider }), deleted };
  };

  test("an image that a container was made from is not deleted, and never by force", async () => {
    const used = podman({ containers: [{ ImageID: "full-id", State: "exited" }] });
    await expect(used.manager.deleteImage("oci", "full")).rejects.toMatchObject({ code: "IMAGE_IN_USE" });
    expect(used.deleted).toEqual([]);
    await expect(podman({ conflict: true }).manager.deleteImage("oci", "full")).rejects.toMatchObject({ code: "IMAGE_IN_USE" });
    const free = podman({ tags: ["a:1", "b:2"] });
    await free.manager.deleteImage("oci", "full");
    expect(free.deleted).toEqual(["/v4.0.0/libpod/images/a:1", "/v4.0.0/libpod/images/b:2"]);
  });

  test("an engine that doesn't answer is a failure; one that isn't here has no images", async () => {
    for (const engines of [{ podmanProvider: { listImages: refused("ECONNREFUSED") }, incusProvider: { _request: refused("EACCES") } }]) {
      await expect(new ImageManager(engines).listImages()).rejects.toMatchObject({ code: "IMAGES_READ_FAILED" });
    }
    const { images: none } = await new ImageManager({ podmanProvider: { listImages: refused("ENOENT") }, incusProvider: { _request: refused("ENOENT") } }).listImages();
    expect(none.length).toBeGreaterThan(0);
    expect(none.some(image => image.isCached)).toBe(false);
  });

  test("the images of one engine stay when the other doesn't answer, and what is missing is named", async () => {
    const podmanProvider = { listImages: async () => [{ Id: "full-id-0123456789", Names: ["docker.io/library/nginx:latest"] }] };
    const incusProvider = { _request: async () => [{ fingerprint: "f1", type: "virtual-machine", aliases: [{ name: "debian/12/cloud" }] }] };
    const noPodman = await new ImageManager({ podmanProvider: { listImages: refused("ECONNREFUSED") }, incusProvider }).listImages();
    expect(noPodman.unread).toEqual(["container"]);
    expect(noPodman.images.some(image => image.id === "f1")).toBe(true);
    expect(noPodman.images.some(image => image.type === "container")).toBe(false);   // whether one is here isn't known
    const noIncus = new ImageManager({ podmanProvider, incusProvider: { _request: refused("EACCES") } });
    const all = await noIncus.listImages();
    expect(all.unread).toEqual(["vm", "system-container"]);
    expect(all.images.some(image => image.id === "full-id-0123456789")).toBe(true);
    expect((await noIncus.listImages("oci")).unread).toEqual([]);
    await expect(noIncus.listImages("vm")).rejects.toMatchObject({ code: "IMAGES_READ_FAILED" });
  });

  test("a downloaded VM image has the name it was downloaded as, and isn't offered for download again", async () => {
    const incusProvider = { _request: async () => [{ fingerprint: "f1", type: "virtual-machine", aliases: [], update_source: { alias: "debian/12/cloud" }, size: 1 }] };
    const { images } = await new ImageManager({ incusProvider }).listImages("vm");
    expect(images.filter(image => image.names.includes("debian/12/cloud")).map(image => [image.id, image.name, image.isCached])).toEqual([["f1", "debian/12/cloud", true]]);
  });
});

describe("the window", () => {
  const before = { document: globalThis.document, window: globalThis.window };
  let dom;
  beforeEach(() => { dom = formDom(); globalThis.document = dom.document; globalThis.window = { addEventListener() {}, removeEventListener() {} }; });
  afterEach(() => { Object.assign(globalThis, before); });
  const say = (text, values = {}) => Object.entries(values || {}).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);
  const one = selector => dom.container.querySelector(selector), all = selector => dom.container.querySelectorAll(selector);
  const cached = (type, name) => ({ id: name, type, name, names: [name], isCached: true });

  test("Launch opens the dialog of that image, Pull downloads that image", async () => {
    const opened = [], pulled = [], host = { t: say, rpc: async () => null, runCommand: async (id, input) => { pulled.push([id, input]); return {}; } };
    for (const kind of ["Vm", "SystemContainer", "Container"]) host[`showCreate${kind}Dialog`] = (_env, _workload, image) => opened.push([kind, image?.name]);
    const view = new MachinesImagesView(host);
    view.container = dom.container;
    view.images = [cached("vm", "debian/12/cloud"), cached("system-container", "alpine/3.24"), cached("container", "quay.io/a/b:1"),
      { id: "catalog-redis", type: "container", name: "Redis", names: ["redis:7-alpine"], isCached: false, source: { type: "oci", reference: "docker.io/library/redis:7-alpine", alias: "redis:7-alpine" } },
      { id: "catalog-fedora", type: "vm", name: "Fedora", names: ["fedora/44/cloud"], isCached: false, source: { type: "incus-remote", alias: "fedora/44/cloud" } },
      { id: "catalog-windows", type: "vm", name: "Windows", names: ["windows-11"], isCached: false, source: { type: "iso", alias: "windows-11" } }];
    view.render();
    for (const button of all(".action-launch").slice(0, 3)) await button.fire("click");
    expect(opened).toEqual([["Vm", "debian/12/cloud"], ["SystemContainer", "alpine/3.24"], ["Container", "quay.io/a/b:1"]]);
    for (const button of all(".action-pull")) await button.fire("click");
    expect(pulled).toEqual([["machines.image.pull", { type: "container", reference: "docker.io/library/redis:7-alpine" }], ["machines.image.pull", { type: "vm", reference: "images:fedora/44/cloud" }]]);
  });

  test("each dialog makes the machine from the image it was opened for, also one the catalog doesn't have", async () => {
    const made = [];
    const app = { refusal: error => error.message, createComponent: async spec => { made.push(spec.source); } };
    const catalog = async (method) => method === "MachinesComponentRpc.getCatalog" ? [{ id: "ubuntu", variantKey: "virtual-machine", name: "Ubuntu", source: { type: "incus-remote", alias: "ubuntu/24.04" }, hardware: {} }] : {};
    for (const [Dialog, submit, name, image] of [[MachinesCreateContainerDialog, ".action-submit", "#cnt-name", cached("container", "quay.io/a/b:1")], [MachinesCreateSystemContainerDialog, ".action-submit-sys", "#sys-container-name", cached("system-container", "voidlinux")],
      [MachinesCreateVmDialog, ".action-submit", "#vm-name", cached("vm", "voidlinux/cloud")]]) {
      dom = formDom(); globalThis.document = dom.document;
      const dialog = new Dialog({ app, appClient: { callRpc: catalog }, container: dom.container, environments: [{ id: "env", name: "Default" }], workloads: [], image });
      Object.defineProperty(dialog, "t", { configurable: true, value: say });
      dialog.render();
      await new Promise(resolve => setTimeout(resolve, 0));   // the catalog from the service replaces the built-in one
      one(name).value = "mine";
      await one(submit).fire("click");
    }
    expect(made).toEqual([{ type: "oci", reference: "quay.io/a/b:1" }, { type: "incus-remote", reference: "images:voidlinux", alias: "voidlinux" }, expect.objectContaining({ type: "incus-remote", alias: "voidlinux/cloud" })]);
  });

  test("a container gets no port that nobody asked for, and no file is offered that can't be used as an image", () => {
    const dialog = new MachinesCreateContainerDialog({ app: {}, appClient: {}, container: dom.container, environments: [], workloads: [] });
    Object.defineProperty(dialog, "t", { configurable: true, value: say });
    dialog.render();
    expect([one(".port-host").value || "", one(".port-container").value || ""]).toEqual(["", ""]);
    const pull = new MachinesPullImageDialog({ app: {}, appClient: {}, container: dom.container });
    Object.defineProperty(pull, "t", { configurable: true, value: say });
    pull.render();
    expect(all(".source-tab-btn").map(tab => tab.dataset.mode)).toEqual(["registry", "custom"]);
  });

  test("the page keeps the images it has and says which are missing; the Assistant reads the same", async () => {
    const w = await machinesWindow({ handlers: { "MachinesImageRpc.list": async () => ({ images: [cached("vm", "debian/12/cloud")], unread: ["container"] }) } });
    expect(w.read("machines.inventory", { kind: "images" })).toMatchObject({ total: 1, unread: ["container"] });
    expect(w.read("machines.state").load.failed).toEqual(["images"]);
    const view = new MachinesImagesView({ t: say, rpc: async () => null });
    view.container = dom.container;
    view.setImages(w.app.images, w.app.imagesUnread);
    expect(one(".machines-images-unread").textContent).toBe("The images of app containers could not be read, so they are missing here.");
    expect(dom.container.textContent).toContain("debian/12/cloud");
    view.filterCategory = "vm"; view.render();
    expect(one(".machines-images-unread")).toBeNull();
    view.filterCategory = "container"; view.render();
    expect(dom.container.textContent).not.toContain("No images found");
  });

  test("an image isn't taken for deleted while its engine doesn't answer", async () => {
    let gone = false;
    const w = await machinesWindow({ db: { images: [cached("container", "a:1")] }, handlers: { "MachinesImageRpc.delete": async () => { gone = true; return true; },
      "MachinesImageRpc.list": async (_params, store) => { if (gone) throw Object.assign(new Error("socket"), { code: "IMAGES_READ_FAILED" }); return { images: store.images, unread: [] }; } } });
    await expect(w.run("machines.image.delete", { id: "a:1", type: "container", confirm: true })).rejects.toThrow();
  });

  test("what could not be read is said in the window, and read again from there", async () => {
    let broken = true;
    const w = await machinesWindow({ handlers: { "MachinesImageRpc.list": async () => { if (broken) throw new Error("socket"); return { images: [], unread: [] }; } } });
    const strip = new MachinesStatusStrip(w.app);
    strip.container = dom.container;
    w.app.statusStrip = strip;
    await w.app.machineReload(["images"]);
    expect(dom.container.textContent).toContain("Not everything could be read");
    broken = false;
    await one(".action-read-again").fire("click");
    expect(dom.container.textContent.trim()).toBe("");
  });
});
