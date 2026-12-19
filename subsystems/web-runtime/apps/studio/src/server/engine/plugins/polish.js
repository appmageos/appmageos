// Screen-recording polish plugins (cursor, auto-zoom and motion blur; see render/CursorTrack.js, AutoZoom.js and
// MotionBlur.js). The cursor itself is a composition clip made by `StudioRpc.cursorTrack`; auto-zoom writes plain
// camera keys; motion blur is the one effect, because it changes how the renderer draws the camera.
import { z } from "@appmage/app-sdk/server";
import { MOTION_BLUR_DEFAULTS } from "../../render/MotionBlur.js";

export function registerPolish(registry) {
  registry.register({
    id: "motion-blur", kind: "effect", title: "Motion blur",
    description: "Blur the clip's camera moves (pans and zooms) the way a film camera does: each frame averages `samples` camera positions over the open shutter (0.5 = 180°). Still shots stay sharp. Costs about `samples` times the camera work of the clip; use 4 for drafts, 8 normally, 16 for very fast moves.",
  }, z.object({
    samples: z.number().int().min(2).max(16).default(MOTION_BLUR_DEFAULTS.samples).describe("Camera positions averaged per frame"),
    shutter: z.number().min(0.1).max(1).default(MOTION_BLUR_DEFAULTS.shutter).describe("Fraction of the frame the shutter is open (0.5 = 180°)"),
  }), { layerOption: "motionBlur" });
}
