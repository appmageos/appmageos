// Deliberate deep-import tree-shaking entry point (Babylon's own documented
// tree-shaking pattern: import from specific submodule paths, not the
// `@babylonjs/core` barrel, so esbuild only bundles what's actually
// reachable from these imports -- Phase 0's earlier `babylon.js` UMD
// monolith (8.3MB) pulled in every Babylon subsystem regardless of use.
// This entry covers exactly what bootstrap.html needs today: Engine, Scene,
// an orbit camera, a light, box/sphere/torus/cylinder mesh builders, a basic
// material, click-action support, and (2026-09-16 UX pass, item 4) minimal
// Sound playback. Nothing else (no physics, no particles, no
// post-processing, no GUI, no loaders/glTF) is reachable from this graph,
// so esbuild's tree-shaking drops it entirely.
import { Engine } from "@babylonjs/core/Engines/engine.js";
import { Scene } from "@babylonjs/core/scene.js";
import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera.js";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight.js";
import { PointLight } from "@babylonjs/core/Lights/pointLight.js";
// TransformNode (2026-09-16, aquarium rewrite): any composed multi-mesh
// entity (a fish body+tail+fins, a seaweed blade with a base pivot to
// sway around, a tank's own root) needs a plain, geometry-less parent
// node to group/position children under one transform -- Entity.mesh
// already accepts any TransformNode (see sdk/entity.js), but this bundle
// never exported the class itself, so `new TransformNode(...)` silently
// resolved to `new undefined(...)` and threw, killing mount() with no
// clear signal beyond the session flipping to ERROR (found live by
// checking this file's own curated export list against @babylonjs/core's
// real module tree, not by guessing).
import { TransformNode } from "@babylonjs/core/Meshes/transformNode.js";
// Matrix (Phase 4 "regions" input mode): needed for Vector3.Project's
// world/transform matrix args when projecting an interactive entity's 3D
// position to a 2D screen-space input region. Same module file as Vector3,
// no new import path.
import { Vector3, Matrix } from "@babylonjs/core/Maths/math.vector.js";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color.js";
import { MeshBuilder } from "@babylonjs/core/Meshes/meshBuilder.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import { ActionManager } from "@babylonjs/core/Actions/actionManager.js";
import { ExecuteCodeAction } from "@babylonjs/core/Actions/directActions.js";
// Asset Engine v1's "hot-swap a downloaded texture onto a placeholder
// primitive" acceptance test (see AssetSet/AssetEngineService) -- the only
// Babylon addition this pass needed. Not pulling in the glTF/model loaders
// yet (real model import is future work, out of scope for proving the
// hot-swap mechanism itself).
import { Texture } from "@babylonjs/core/Materials/Textures/texture.js";
// library/prefabs#Label (Phase 4 arbitrary-composition test): real text
// rendered onto a plane via a 2D canvas texture -- the smallest Babylon
// primitive that draws actual text, well short of pulling in the whole GUI
// module (AdvancedDynamicTexture/controls), which this pass doesn't need.
import { DynamicTexture } from "@babylonjs/core/Materials/Textures/dynamicTexture.js";
// Audio etiquette (item 4): Sound never autoplays on its own -- every
// browser/WebKit engine already requires a user gesture (or an explicit
// unlock call) before AudioContext will produce sound at all, which is
// itself the platform-level guard against "unexpected loud autoplay."
// sdk/audio.js (ExperienceAudio) wraps these two classes with this
// project's own volume/never-autoplay-at-mount policy on top.
// The Audio ENGINE and its scene component must be imported too: without audioEngine.js nothing registers the engine
// factory, so `engine.audioEngine` is undefined and every Sound stays `ready:false` forever (found 2026-10-04: no
// Experience sound -- including racing's chime -- had ever actually played).
import "@babylonjs/core/Audio/audioEngine.js";
import "@babylonjs/core/Audio/audioSceneComponent.js";
import { Sound } from "@babylonjs/core/Audio/sound.js";
// Real GLB/glTF model loading (2026-09-16, "make the Experience system
// practical" pass, item 1). SceneLoader is the normal Babylon
// asset-container entry point (LoadAssetContainerAsync) -- no custom glTF
// parsing here. The two imports below register ONLY the glTF 2.0 loader
// plugin: glTFFileLoader.js is the generic file-loader/version-dispatcher
// (small, no format-specific parsing of its own), and glTF/2.0/index.js is
// what actually registers a GLTF2 parser via GLTFFileLoader.
// _CreateGLTF2Loader (a side-effecting assignment at that module's own
// bottom -- confirmed by reading @babylonjs/loaders' source directly, not
// guessed). Deliberately NOT importing the top-level "@babylonjs/loaders"
// barrel or "glTF/index.js" (which both also pull in the legacy,
// deprecated glTF 1.0 loader) or the OBJ/STL/SPLAT loaders -- glTF 2.0/GLB
// is the only format this pass needs.
import { SceneLoader } from "@babylonjs/core/Loading/sceneLoader.js";
import { AssetContainer } from "@babylonjs/core/assetContainer.js";
import "@babylonjs/loaders/glTF/glTFFileLoader.js";
import "@babylonjs/loaders/glTF/2.0/index.js";

// GlowLayer (2026-10-04, realism/eye-candy pass): bloom-style glow on emissive meshes (the sun, lamps,
// neon). The only post-effect added; no particle or GUI modules.
import { GlowLayer } from "@babylonjs/core/Layers/glowLayer.js";

// Ink outlines (2026-10-04, 3D comic): EdgesRenderer draws crisp black edges on boxy shapes and OutlineRenderer a
// silhouette outline on round ones -- the two together give a "clear line" comic look. Side-effect imports that
// add enableEdgesRendering()/renderOutline to meshes; nothing else is exported.
import "@babylonjs/core/Rendering/edgesRenderer.js";
import "@babylonjs/core/Rendering/outlineRenderer.js";

// Compressed models and textures need decoders that Babylon by default loads from public servers. They are in
// ../assets/vendor (Babylon 7.54.3's own files), so an Experience works offline and nobody learns that it was opened.
// tests/no-public-servers.test.js (system-ui-server) holds every address against the files.
import { Tools } from "@babylonjs/core/Misc/tools.js";
import { KhronosTextureContainer2 } from "@babylonjs/core/Misc/khronosTextureContainer2.js";
import { ExrLoaderGlobalConfiguration } from "@babylonjs/core/Materials/Textures/Loaders/EXR/exrLoader.configuration.js";
import { DracoDecoder } from "@babylonjs/core/Meshes/Compression/dracoDecoder.js";
import { MeshoptCompression } from "@babylonjs/core/Meshes/Compression/meshoptCompression.js";

const DECODERS = new URL("vendor", document.currentScript.src).href, decoder = name => `${DECODERS}/${name}`;
Tools.ScriptBaseUrl = Tools.AssetBaseUrl = DECODERS;   // whatever else Babylon would fetch: not there, and never from a public server
ExrLoaderGlobalConfiguration.FFLATEUrl = decoder("fflate.js");
MeshoptCompression.Configuration.decoder.url = decoder("meshopt_decoder.js");
Object.assign(DracoDecoder.DefaultConfiguration, { wasmUrl: decoder("draco_wasm_wrapper_gltf.js"), wasmBinaryUrl: decoder("draco_decoder_gltf.wasm"), fallbackUrl: undefined });
Object.assign(KhronosTextureContainer2.URLConfig, {
  jsDecoderModule: decoder("babylon.ktx2Decoder.js"), jsMSCTranscoder: decoder("msc_basis_transcoder.js"), wasmMSCTranscoder: decoder("msc_basis_transcoder.wasm"),
  wasmUASTCToASTC: decoder("uastc_astc.wasm"), wasmUASTCToBC7: decoder("uastc_bc7.wasm"), wasmUASTCToR8_UNORM: decoder("uastc_r8_unorm.wasm"), wasmUASTCToRG8_UNORM: decoder("uastc_rg8_unorm.wasm"),
  wasmUASTCToRGBA_UNORM: decoder("uastc_rgba8_unorm_v2.wasm"), wasmUASTCToRGBA_SRGB: decoder("uastc_rgba8_srgb_v2.wasm"), wasmZSTDDecoder: decoder("zstddec.wasm"),
});

// Exposed as a small global namespace, not the full `BABYLON.*` surface --
// project code only ever touches these names, so that's all this bundle
// needs to export.
window.AppMageBabylon = {
  Engine, Scene, ArcRotateCamera, HemisphericLight, PointLight,
  Vector3, Matrix, Color3, Color4, MeshBuilder, StandardMaterial,
  ActionManager, ExecuteCodeAction, Texture, DynamicTexture,
  Sound, SceneLoader, AssetContainer, TransformNode, GlowLayer,
  decoderFiles: () => [ExrLoaderGlobalConfiguration.FFLATEUrl, MeshoptCompression.Configuration.decoder.url, ...Object.values(DracoDecoder.DefaultConfiguration), ...Object.values(KhronosTextureContainer2.URLConfig)].filter(Boolean),
};
