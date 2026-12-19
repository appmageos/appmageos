// Shared test harness: boots the REAL experience-runtime.html inline
// dispatcher script + the REAL sdk/*.js files inside a Node vm context
// against a minimal Babylon/DOM-free stand-in. Extracted from
// experience-runtime-dispatch.test.js (2026-09-15) so other Experience
// regression suites (surface/input mode, scheduler settle-window, etc.)
// don't reimplement it -- nothing here is a reimplementation of runtime
// behavior, only of Babylon/DOM primitives the real source touches.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const experienceHostRoot = path.resolve(__dirname, "../../../../experience-host/assets");
export const readAsset = (rel) => fs.readFileSync(path.join(experienceHostRoot, rel), "utf8");

/**
 * @param {object} opts
 * @param {string} opts.entrypointSource - the entrypoint module source (window.__appmageEntryPointClass = ...)
 * @param {object} [opts.extraFiles] - path -> source, for ctx.loadModule() targets the entrypoint fetches
 * @param {string} [opts.locationSearch] - overrides the default "?project=test-project&entrypoint=main&mode=bounded&session=session-1"
 */
export async function bootHarness({ entrypointSource, extraFiles = {}, locationSearch } = {}) {
  const sent = []; // every notifyNative(...) call, in order
  const fakeCanvas = { remove() {}, getContext: () => ({}), addEventListener() {}, width: 0, height: 0, style: {} };

  class FakeEngine {
    constructor() { this._fps = 60; this._hwScaling = 1; }
    getDeltaTime() { return 16.6; }
    getFps() { return this._fps; }
    resize() {}
    runRenderLoop() {}
    stopRenderLoop() {}
    setHardwareScalingLevel(v) { this._hwScaling = v; }
    getHardwareScalingLevel() { return this._hwScaling; }
    getRenderWidth() { return 800; }
    getRenderHeight() { return 600; }
  }
  class FakeScene {
    // the runtime subscribes to these at boot (project-owned material/texture tracking); the fake had drifted without them
    constructor() { this.onNewMaterialAddedObservable = { add() {} }; this.onNewTextureAddedObservable = { add() {} }; this.materials = []; this.textures = []; }
    render() {}
  }
  class FakeVector3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    static Zero() { return new FakeVector3(0, 0, 0); }
    static Lerp(a, b, k) { return new FakeVector3(a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k, a.z + (b.z - a.z) * k); }
    static Project(vector) { return new FakeVector3(vector.x * 10 + 400, vector.y * 10 + 300, 0.5); } // deterministic fake projection, offscreen guard z stays in [0,1]
    clone() { return new FakeVector3(this.x, this.y, this.z); }
  }
  class FakeMatrix {
    static Identity() { return {}; }
  }
  class FakeCamera {
    constructor() { this.target = FakeVector3.Zero(); this.radius = 1; this.viewport = { toGlobal: () => ({ x: 0, y: 0, width: 800, height: 600 }) }; }
    attachControl() {}
  }
  class FakeMesh {
    constructor(id) { this.id = id; this.position = FakeVector3.Zero(); this.rotation = FakeVector3.Zero(); this.material = null; this.scaling = { setAll() {} }; }
    dispose() {}
    isDisposed() { return false; }
  }

  const AppMageBabylon = {
    Engine: FakeEngine,
    Scene: FakeScene,
    ArcRotateCamera: FakeCamera,
    HemisphericLight: class { constructor() { this.intensity = 1; } },
    PointLight: class { constructor() { this.intensity = 1; } },
    Vector3: FakeVector3,
    Matrix: FakeMatrix,
    // the runtime clones the scene clear colour when it snapshots the scene (and the overlay boot assigns a Color4), so the fakes clone
    Color3: class FakeColor3 { constructor(r = 0, g = 0, b = 0) { this.r = r; this.g = g; this.b = b; } clone() { return new FakeColor3(this.r, this.g, this.b); } },
    Color4: class FakeColor4 { constructor(r = 0, g = 0, b = 0, a = 1) { this.r = r; this.g = g; this.b = b; this.a = a; } clone() { return new FakeColor4(this.r, this.g, this.b, this.a); } },
    StandardMaterial: class { constructor() {} },
    MeshBuilder: { CreateSphere: (id) => new FakeMesh(id), CreateBox: (id) => new FakeMesh(id) },
  };

  const nativeMessages = [];
  const context = {
    console,
    Map, Set, Promise, JSON, Math, Date, Array, Object, Error, Symbol,
    EventTarget, CustomEvent,
    URLSearchParams,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
  };
  context.window = context;
  context.window.location = { search: locationSearch || "?project=test-project&entrypoint=main&mode=bounded&session=session-1" };
  context.window.AppMageBabylon = AppMageBabylon;
  context.window.webkit = {
    messageHandlers: {
      experienceBridge: { postMessage: (json) => { const parsed = JSON.parse(json); sent.push(parsed); nativeMessages.push(parsed); } },
    },
  };

  const virtualFiles = {
    "test-project/src/entrypoints/main.js": entrypointSource,
    ...extraFiles,
  };
  // The runtime fetches an entrypoint's source and loads it through a blob URL (so a hot reload can re-execute it in its own function
  // scope). The harness serves the same virtual files and runs the blob's source when the loader appends its script element.
  const blobSources = new Map();
  let blobCounter = 0;
  context.Blob = class { constructor(parts) { this.source = parts.map(String).join(""); } };
  context.URL = {
    createObjectURL: (blob) => { const url = `blob:harness/${++blobCounter}`; blobSources.set(url, blob.source); return url; },
    revokeObjectURL: (url) => { blobSources.delete(url); },
  };
  context.fetch = async (url) => {
    const source = virtualFiles[String(url).split("?")[0]];
    return { ok: source !== undefined, status: source === undefined ? 404 : 200, text: async () => source ?? "" };
  };
  context.document = {
    getElementById: () => fakeCanvas,
    documentElement: { style: {} },
    body: { style: {} },
    head: {
      appendChild: (el) => {
        const url = String(el.src);
        const filePath = url.split("?")[0];
        const source = virtualFiles[filePath] ?? blobSources.get(url);
        if (source === undefined) { el.onerror?.(); return; }
        try {
          vm.runInContext(source, vmContext, { filename: filePath });
          el.onload?.();
        } catch (err) {
          el.onerror?.(err);
        }
      },
    },
    createElement: () => ({ remove() {} }),
  };
  context.addEventListener = () => {};

  const vmContext = vm.createContext(context);

  for (const rel of [
    "../frame-scheduler.js",
    "entity.js",
    "world.js",
    "entry-point.js",
    "prefab.js",
    "controller.js",
    "asset-set.js",
    "state.js",
    "module-loader.js",
    "experience-context.js",
    "surface.js",
    // loaded by experience-runtime.html (it constructs ctx.audio at boot); the harness list had drifted without it, so every boot failed
    "audio.js",
  ]) {
    vm.runInContext(readAsset(path.join("sdk", rel)), vmContext, { filename: rel });
  }
  vm.runInContext(readAsset(path.join("library", "manifest.js")), vmContext, { filename: "manifest.js" });

  const html = readAsset("experience-runtime.html");
  const scriptMatch = html.match(/<script>\n(.*)<\/script>\n<\/body>/s);
  if (!scriptMatch) throw new Error("could not locate the inline runtime dispatcher script in experience-runtime.html");
  vm.runInContext(scriptMatch[1], vmContext, { filename: "experience-runtime.html" });

  // boot() is fire-and-forget in the real file -- wait for the ready/error
  // signal the same way native code would (via the notifyNative relay).
  await new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (nativeMessages.some((m) => m.op === "runtime.ready" || m.op === "runtime.error")) return resolve();
      if (Date.now() - started > 2000) return reject(new Error("boot() did not signal ready/error"));
      setTimeout(poll, 5);
    };
    poll();
  });

  return { context, nativeMessages, dispatch: (req) => context.window.__appmageRuntimeDispatch(JSON.stringify(req)) };
}
