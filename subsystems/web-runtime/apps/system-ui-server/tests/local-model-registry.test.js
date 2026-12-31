import { test, expect, describe } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SharedStores } from "../../user-session-server/src/runtime-kit/index.js";

import { LocalModelRegistry, ModelState } from "../src/server/ai/LocalModelRegistry.js";

const TINY_CATALOG = [
  { id: "solo-model", kind: "llm", variants: [{ hfFile: "solo.gguf", ramRequiredMB: 500 }] },
  { id: "set-model", kind: "stt", variants: [{ hfFiles: ["a.onnx", "b.onnx"], ramRequiredMB: 100 }] },
  { id: "two-variant-model", kind: "llm", variants: [
    { hfFile: "small.gguf", ramRequiredMB: 500 },
    { hfFile: "big.gguf", ramRequiredMB: 5000 },
  ] },
];

/** The shared store, with the files of `present` ("<model>/<file>") in it. */
function stores(present) {
  return { hasModel: async (_kind, id, files) => files.every((file) => [...present].includes(`${id}/${file}`)) };
}

describe("LocalModelRegistry.reconcile", () => {
  test("nothing on disk -> everything NOT_DOWNLOADED", async () => {
    const registry = new LocalModelRegistry(null, { stores: stores([]), catalog: TINY_CATALOG });
    const states = await registry.reconcile();
    expect(states["solo-model"].state).toBe(ModelState.NOT_DOWNLOADED);
    expect(states["set-model"].state).toBe(ModelState.NOT_DOWNLOADED);
  });

  test("a fully-present single-file model is DOWNLOADED", async () => {
    const registry = new LocalModelRegistry(null, { stores: stores(["solo-model/solo.gguf"]), catalog: TINY_CATALOG });
    const states = await registry.reconcile();
    expect(states["solo-model"].state).toBe(ModelState.DOWNLOADED);
    expect(states["solo-model"].variant.hfFile).toBe("solo.gguf");
  });

  test("a multi-file model needs EVERY file present, not just some (crashed-download detection)", async () => {
    const registry = new LocalModelRegistry(null, { stores: stores(["set-model/a.onnx"]), catalog: TINY_CATALOG });
    const states = await registry.reconcile();
    expect(states["set-model"].state).toBe(ModelState.NOT_DOWNLOADED);
  });

  test("a multi-file model with all files present is DOWNLOADED", async () => {
    const registry = new LocalModelRegistry(null, { stores: stores(["set-model/a.onnx", "set-model/b.onnx"]), catalog: TINY_CATALOG });
    const states = await registry.reconcile();
    expect(states["set-model"].state).toBe(ModelState.DOWNLOADED);
  });

  test("when multiple variants are present, the best-fitting (largest ramRequiredMB) one is reported", async () => {
    const registry = new LocalModelRegistry(null, {
      stores: stores(["two-variant-model/small.gguf", "two-variant-model/big.gguf"]),
      catalog: TINY_CATALOG,
    });
    const states = await registry.reconcile();
    expect(states["two-variant-model"].variant.hfFile).toBe("big.gguf");
  });

  test("manually-deleted file: a previously-DOWNLOADED model whose file vanished reverts to NOT_DOWNLOADED", async () => {
    let files = new Set(["solo-model/solo.gguf"]);
    const registry = new LocalModelRegistry(null, { stores: stores(files), catalog: TINY_CATALOG });
    expect((await registry.reconcile())["solo-model"].state).toBe(ModelState.DOWNLOADED);

    files = new Set(); // simulate the file being deleted out from under the registry
    registry.stores = stores(files);
    expect((await registry.reconcile())["solo-model"].state).toBe(ModelState.NOT_DOWNLOADED);
  });

  test("an in-flight DOWNLOADING overlay survives a reconcile that still finds no files on disk " +
    "(reconcile only demotes stale DOWNLOADED claims, it doesn't fight an active download)", async () => {
    const registry = new LocalModelRegistry(null, { stores: stores([]), catalog: TINY_CATALOG });
    registry.markDownloading("solo-model");
    const states = await registry.reconcile();
    expect(states["solo-model"].state).toBe(ModelState.DOWNLOADING);
  });

  test("an ERROR overlay similarly survives reconciliation while still not-present on disk", async () => {
    const registry = new LocalModelRegistry(null, { stores: stores([]), catalog: TINY_CATALOG });
    registry.markError("solo-model", "network unreachable");
    const states = await registry.reconcile();
    expect(states["solo-model"]).toMatchObject({ state: ModelState.ERROR, reason: "network unreachable" });
  });

  test("disk truth wins: a DOWNLOADING overlay is cleared once the file actually shows up on disk", async () => {
    const registry = new LocalModelRegistry(null, { stores: stores([]), catalog: TINY_CATALOG });
    registry.markDownloading("solo-model");
    registry.stores = stores(["solo-model/solo.gguf"]); // download "completed" externally
    const states = await registry.reconcile();
    expect(states["solo-model"].state).toBe(ModelState.DOWNLOADED);
  });
});

describe("LocalModelRegistry state helpers", () => {
  test("getState defaults to NOT_DOWNLOADED for an id with no overlay entry yet", () => {
    const registry = new LocalModelRegistry(null, { catalog: TINY_CATALOG });
    expect(registry.getState("solo-model").state).toBe(ModelState.NOT_DOWNLOADED);
  });

  test("getAllStates covers every catalog entry, even ones never touched", () => {
    const registry = new LocalModelRegistry(null, { catalog: TINY_CATALOG });
    const states = registry.getAllStates();
    expect(Object.keys(states).sort()).toEqual(["set-model", "solo-model", "two-variant-model"]);
  });

  test("markDownloaded sets state directly without needing a reconcile pass", () => {
    const registry = new LocalModelRegistry(null, { catalog: TINY_CATALOG });
    registry.markDownloaded("solo-model", { hfFile: "solo.gguf" });
    expect(registry.getState("solo-model")).toMatchObject({ state: ModelState.DOWNLOADED });
  });
});

test("a file with the right name that root hasn't proven is not a downloaded model", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "appmage-models-"));
  try {
    const folder = path.join(root, "ai-models/llm/solo-model");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "solo.gguf"), "model");
    await chmod(path.join(folder, "solo.gguf"), 0o644);
    for (const each of [folder, path.dirname(folder), path.join(root, "ai-models"), root]) await chmod(each, 0o755); // whatever the umask
    const state = async (owner) => (await new LocalModelRegistry(null, { stores: new SharedStores({ root, owner }), catalog: TINY_CATALOG }).reconcile())["solo-model"].state;
    expect(await state(process.getuid())).toBe(ModelState.DOWNLOADED);
    expect(await state(process.getuid() + 1)).toBe(ModelState.NOT_DOWNLOADED);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
