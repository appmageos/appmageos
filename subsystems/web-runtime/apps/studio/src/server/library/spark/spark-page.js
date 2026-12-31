// Offline Spark renderer page. Loaded as a module by the `spark` template inside the seekable
// composition runtime: every frame is drawn for exactly the time Studio seeks to, so a 3D shot renders at full
// quality with no dropped frames and the same pixels every render.
//
// The character is the desktop's own: the same VRM, the same procedural gestures (AvatarProceduralAnimator), the
// same viseme analysis of the voice line (AvatarVisemeTrack) and the same theme colours. What the desktop drives with
// a clock, this page drives with the seek time:
//   - pose: idle float, blended into each scripted gesture (eased in and out) and into conversational arm
//     movement while the voice is speaking;
//   - face: scripted emotions cross-faded, blinks on a seeded schedule, visemes from the voice line;
//   - camera: framing presets (close-up, medium, full, wide) keyed over time, with orbit and dolly;
//   - light: key, cool rim and soft fill; a contact shadow under the character; alpha everywhere else.
// page-names: window document XMLHttpRequest OfflineAudioContext
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { VRMLoaderPlugin, VRMHumanBoneName } from "@pixiv/three-vrm";
import { AvatarProceduralAnimator, ANIMATION_CATEGORIES as ANIMATOR_ANIMS } from "spark/animator";
import { analyzeVisemes, VISEME_FPS } from "spark/visemes";
import { applyThemeToVrm, applyPatternToVrm } from "spark/themes";
import { sparkTimeline } from "spark/timeline";
import { fixSparkMaterial } from "spark/materials";

const studio = window.__studio;
const P = studio.params;
const cfg = window.__SPARK__;
const { width: W, height: H } = studio.frame;
const log = msg => { window.__sparkLog = (window.__sparkLog || []).concat(String(msg)); };

const canvas = document.getElementById("spark");
const ratio = Math.max(1, Math.min(cfg.supersample, 4096 / Math.max(W, H)));
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, preserveDrawingBuffer: true, premultipliedAlpha: true });
renderer.setPixelRatio(ratio);
renderer.setSize(W, H, false);
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(cfg.fov, W / H, 0.05, 50);
// light rig: warm key from the front-left, cool rim from behind-right, soft sky/ground fill
scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x2a2438, 0.9));
const key = new THREE.DirectionalLight(0xfff1e0, 1.35); key.position.set(-1.2, 2.0, 2.2); scene.add(key);
const rim = new THREE.DirectionalLight(0x7fd8ff, 1.1); rim.position.set(1.6, 1.4, -2.0); scene.add(rim);
const fill = new THREE.DirectionalLight(0xc9b8ff, 0.35); fill.position.set(1.8, 0.4, 1.5); scene.add(fill);

// contact shadow: a radial gradient on a ground plane, fading as the character rises
const shadowTex = (() => {
  const c = document.createElement("canvas"); c.width = c.height = 128;
  const g = c.getContext("2d"), grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, "rgba(0,0,0,0.55)"); grad.addColorStop(0.55, "rgba(0,0,0,0.22)"); grad.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
})();
const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }));
shadow.rotation.x = -Math.PI / 2;
shadow.visible = P.shadow !== false;
scene.add(shadow);

let vrm = null, animator = null, rest = null, bones = [], expressionNames = [];
let visemes = null, timeline = null, lastT = null;

async function loadVoice() {
  if (!P.voice) return null;
  const url = studio.asset(P.voice);
  // XMLHttpRequest, not fetch: WebKit reads file:// URLs with it when the page is a local file
  const bytes = await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url); xhr.responseType = "arraybuffer";
    xhr.onload = () => (xhr.response ? resolve(xhr.response) : reject(new Error(`cannot read ${url}`)));
    xhr.onerror = () => reject(new Error(`cannot read ${url}`));
    xhr.send();
  });
  const ctx = new OfflineAudioContext(1, 1, 24000);
  const buffer = await ctx.decodeAudioData(bytes);
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) mono[i] += d[i] / buffer.numberOfChannels;
  }
  return analyzeVisemes(mono, buffer.sampleRate);
}

async function load() {
  const loader = new GLTFLoader();
  loader.register(parser => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync(cfg.model);
  vrm = gltf.userData.vrm;
  // the same material fix-ups as the desktop loader (spark-materials.js)
  vrm.scene.traverse(obj => {
    if (!obj.isMesh || !obj.material) return;
    for (const mat of [obj.material].flat()) fixSparkMaterial(mat, THREE.FrontSide);
    obj.frustumCulled = false;
  });
  if (cfg.theme) applyThemeToVrm(vrm, cfg.theme, THREE);
  // after the fix-up (which makes every material opaque): hide the decals the pattern does not use, as the desktop does
  applyPatternToVrm(vrm, cfg.pattern || "clean");
  scene.add(vrm.scene);
  animator = new AvatarProceduralAnimator({});
  animator.setVrm(vrm);
  bones = Object.values(VRMHumanBoneName).map(name => vrm.humanoid.getNormalizedBoneNode(name)).filter(Boolean);
  expressionNames = (vrm.expressionManager?.expressions ?? []).map(e => e.expressionName);
  // framing reference: the resting body
  vrm.update(0);
  const box = new THREE.Box3().setFromObject(vrm.scene);
  // framed from the resting bounding box (the normalized bone rig is not where the mesh is)
  rest = { min: box.min.y, max: box.max.y, height: box.max.y - box.min.y, cx: (box.min.x + box.max.x) / 2, cz: (box.min.z + box.max.z) / 2 };
  visemes = await loadVoice().catch(err => { log(`voice: ${err.message}`); return null; });
  timeline = sparkTimeline(P, { duration: studio.frame.duration, durations: cfg.durations, visemes, visemeFps: VISEME_FPS });
}
studio.waitFor(load().catch(err => { log(`load failed: ${err.message}`); window.__sparkError = err.message; }));

// The root scale is part of a pose: the portal gestures grow and shrink the whole character.
const ROOT = bones => bones.length;
const snapshot = () => [...bones.map(b => [b.position.clone(), b.quaternion.clone(), b.scale.clone()]),
  [vrm.scene.position.clone(), vrm.scene.quaternion.clone(), vrm.scene.scale.clone()]];
const animatorLength = id => Object.values(ANIMATOR_ANIMS).flat().find(a => a.id === id)?.duration ?? 3.6;
// t: seconds into a looping animation, or progress (0..1) through a gesture timed by the document
function poseOf(anim, t, progress = null) {
  animator.resetBones();
  vrm.scene.position.set(0, 0, 0); vrm.scene.quaternion.identity(); vrm.scene.scale.setScalar(1);
  // the catalogue names (appear, wave, ...) are aliases of the animator's own ids
  const id = animator._resolveAlias(anim);
  animator.currentAnim = id; animator.elapsed = progress === null ? t : Math.min(progress, 0.9999) * animatorLength(id); animator.isOneShot = false; animator.speed = 1;
  animator.update(0);
  return snapshot();
}
function applyBlend(layers) {
  // layers: [{pose, w}] -> weighted blend in order (each lerps from the result so far)
  let acc = layers[0].pose.map(([p, q, s]) => [p.clone(), q.clone(), s.clone()]);
  for (const { pose, w } of layers.slice(1)) {
    if (w <= 0) continue;
    acc = acc.map(([p, q, s], k) => [p.lerp(pose[k][0], w), q.slerp(pose[k][1], w), s.lerp(pose[k][2], w)]);
  }
  bones.forEach((b, k) => { b.position.copy(acc[k][0]); b.quaternion.copy(acc[k][1]); b.scale.copy(acc[k][2]); });
  const root = acc[ROOT(bones)];
  vrm.scene.position.copy(root[0]); vrm.scene.quaternion.copy(root[1]); vrm.scene.scale.copy(root[2]);
}

function setExpressions(weights) {
  const em = vrm.expressionManager;
  if (!em) return;
  for (const name of expressionNames) em.setValue(name, 0);
  for (const [name, w] of Object.entries(weights)) {
    const match = expressionNames.find(n => n.toLowerCase() === name.toLowerCase());
    if (match) em.setValue(match, Math.max(0, Math.min(1, (em.getValue(match) ?? 0) + w)));
  }
}

function frameCamera(c) {
  // c: {span (fraction of the body height filling the frame), focus (0 feet .. 1 head), orbit deg, height deg, x (screen fraction)}
  const span = Math.max(0.15, c.span) * rest.height;
  const fovV = THREE.MathUtils.degToRad(cfg.fov);
  const dist = span / 2 / Math.tan(fovV / 2);
  const target = new THREE.Vector3(rest.cx, rest.min + rest.height * c.focus, rest.cz);
  const orbit = THREE.MathUtils.degToRad(c.orbit), lift = THREE.MathUtils.degToRad(c.height);
  camera.position.set(target.x + dist * Math.sin(orbit) * Math.cos(lift), target.y + dist * Math.sin(lift), target.z + dist * Math.cos(orbit) * Math.cos(lift));
  camera.lookAt(target);
  // place the character at screen fraction x: shift the view, not the model (perspective stays natural)
  camera.setViewOffset(W, H, (0.5 - c.x) * W, 0, W, H);
  camera.updateProjectionMatrix();
}

studio.onSeek(t => {
  if (!vrm || !timeline) return;
  const s = timeline.at(t);
  vrm.scene.visible = s.visible;
  // pose: idle, gesture over it, talking arms over that
  const layers = [{ pose: poseOf(s.idle.anim, s.idle.t), w: 1 }];
  if (s.talk > 0) layers.push({ pose: poseOf("speaking", t), w: s.talk * 0.55 });
  for (const g of s.gestures) layers.push({ pose: poseOf(g.anim, g.t, g.progress), w: g.w });
  applyBlend(layers);
  vrm.scene.scale.multiplyScalar(s.scale);
  setExpressions({ ...s.expressions, blink: s.blink, ...s.mouth });
  // springs and expressions advance by the frame step; a backwards seek restarts the springs
  const dt = lastT === null || t < lastT ? 0 : Math.min(t - lastT, 0.1);
  if (lastT === null || t < lastT) vrm.springBoneManager?.reset?.();
  lastT = t;
  vrm.update(dt);
  const hips = vrm.humanoid.getNormalizedBoneNode("hips");
  const hp = new THREE.Vector3(); hips?.getWorldPosition(hp);
  const lift = Math.max(0, hp.y - rest.min - rest.height * 0.3);
  shadow.position.set(hp.x, rest.min - 0.02, hp.z);
  const size = rest.height * 0.55 * s.scale * (1 + lift * 0.6);
  shadow.scale.set(size, size * 0.55, 1);
  shadow.material.opacity = s.visible ? Math.max(0.25, 1 - lift * 1.5) : 0;
  frameCamera(s.camera);
  renderer.render(scene, camera);
});
