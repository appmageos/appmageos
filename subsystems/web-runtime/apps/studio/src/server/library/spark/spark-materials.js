// Spark's materials as the desktop avatar draws them (desktop-shell VrmModelLoader.js). The desktop's fix-up sets every
// material opaque-blended at full opacity, depth-writing and front-facing, and makes the body parts fully opaque.
// The offline page once applied all of it to the body parts only: the pattern/trim materials kept their double-sided,
// non-depth-writing state from the model, so their back faces showed through the shell as blocky violet patches in
// renders (spark test clip, 2026-12-11; pixel comparison against the desktop's set-up in tests/spark-materials.test.js).
const BODY = /Chassis|Body|Trim|Visor_BG|Hands|Arms|Thruster/;

/** Apply the desktop's material fix-up to one material (FrontSide is THREE.FrontSide, 0). */
export function fixSparkMaterial(mat, FrontSide = 0) {
  if (!mat) return mat;
  if (BODY.test(mat.name || "")) mat.transparent = false;
  mat.opacity = 1;
  mat.depthWrite = true;
  // the face screen keeps the model's own side: its mouth and lower-face shapes face backwards and were culled
  // (end card without a mouth); the desktop loader never changes it either
  if (!/Screen_FG/.test(mat.name || "")) mat.side = FrontSide;
  return mat;
}
