// Reusable library Controller: "library/controllers/chase-camera" (Phase 4
// -- Racing, but generic for anything that wants a camera trailing behind
// a moving entity by a fixed offset -- not vehicle-specific).
//
// PURPOSE: keeps the scene's ArcRotateCamera pointed at a tracked entity
// as it moves, at a fixed distance/elevation set once at track() time.
//
// OPTIONS: track(entity, { distance?: number (default 6), height?: number
// (default 2.5), smoothing?: number (0..1, default 0.15 -- higher = snappier) }).
//
// LIFECYCLE: attach(ctx, camera); track(entity, opts); update(dtSeconds)
// (automatic once installed into world.systems) re-targets the camera every
// frame. untrack() stops following without detaching.
//
// IMPLEMENTATION NOTE (bug found live, 2026-09-15): an earlier version
// called camera.setPosition(...) every frame alongside a direct
// camera.target assignment -- confirmed live on a test laptop that this produces a
// degenerate view/projection matrix after a few frames (WebGL2 context
// healthy, continuous 60fps rendering confirmed via frameCount, the scene's
// own clear color renders correctly, but NO geometry is ever visible --
// pixel readback showed pure background everywhere). ArcRotateCamera
// recomputes its own .position every frame from alpha/beta/radius/target
// internally; fighting that with an explicit setPosition() call on top of a
// separately-lerped .target each frame is what broke it.
// library/controllers/orbit-camera's own camera.target/camera.radius-only
// approach never had this problem, which is why this rewrite only ever
// touches .target -- distance/height are applied ONCE at track() time via
// .radius (not re-derived from the tracked entity's facing direction every
// frame, a deliberate simplification: this proves the "camera follows a
// moving entity" architecture, not a full third-person behind-the-car
// camera -- acceptable per this pass's "architecture, not art" scope).
AppMageExperience.defineModule({
  id: "library/controllers/chase-camera",

  create(ctx) {
    class ChaseCameraController extends AppMageExperienceSDK.Controller {
      attach(context, camera) {
        super.attach(context, camera);
        this._tracked = null;
        this._opts = null;
      }

      track(entity, { distance = 6, height = 2.5, smoothing = 0.15 } = {}) {
        this._tracked = entity;
        this._opts = { distance, height, smoothing };
        if (this.target) {
          this.target.radius = Math.sqrt(distance * distance + height * height);
        }
      }

      untrack() {
        this._tracked = null;
      }

      update(_dtSeconds) {
        if (!this._tracked?.mesh || !this.target) return;
        const mesh = this._tracked.mesh;
        const { smoothing } = this._opts;
        const camera = this.target;
        camera.target = this._lerp(camera.target, mesh.position, smoothing);
        this.ctx?.scheduler?.invalidate();
      }

      _lerp(a, b, k) {
        const Vector3 = this.ctx.babylon.Vector3;
        return Vector3.Lerp ? Vector3.Lerp(a, b, k) : { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k };
      }
    }
    return new ChaseCameraController();
  },

  dispose(instance) { instance.detach(); },
});
