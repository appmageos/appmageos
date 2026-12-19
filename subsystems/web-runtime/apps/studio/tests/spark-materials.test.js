import { describe, expect, test } from "bun:test";
import { fixSparkMaterial } from "../src/server/library/spark/spark-materials.js";
import { SPARK_FILES, sparkPage } from "../src/server/engine/plugins/spark.js";

// spark test clip 2026-12-11: the offline page fixed up only the body materials; the pattern and trim materials kept
// the model's double-sided, non-depth-writing state and their back faces showed through the shell as violet patches
describe("Spark's materials match the desktop avatar's", () => {
  test("every material: full opacity, depth-writing, front-facing; body parts opaque", () => {
    const pattern = fixSparkMaterial({ name: "Mat_Pattern_All", transparent: true, opacity: 0.8, depthWrite: false, side: 2 });
    expect(pattern).toMatchObject({ transparent: true, opacity: 1, depthWrite: true, side: 0 });
    const chassis = fixSparkMaterial({ name: "Mat_Chassis_Base", transparent: true, opacity: 0.5, depthWrite: false, side: 2 });
    expect(chassis).toMatchObject({ transparent: false, opacity: 1, depthWrite: true, side: 0 });
  });
  test("the page loads the shared fix-up (and the render cache key covers it)", () => {
    expect(SPARK_FILES.materials).toContain("spark-materials.js");
    const html = sparkPage({ params: { model: "spark", theme: "appmage_classic", quality: 1, gestures: [], emotions: [], camera: [] }, width: 320, height: 180, duration: 1 });
    expect(html).toContain('"spark/materials"');
  });
  test("the face screen keeps its own side, so Spark's mouth is not culled", () => {
    const face = fixSparkMaterial({ name: "Mat_Screen_FG", transparent: true, opacity: 1, depthWrite: true, side: 2 });
    expect(face.side).toBe(2);
    expect(fixSparkMaterial({ name: "Mat_Chassis_Base", side: 2 }).side).toBe(0);
  });
});
