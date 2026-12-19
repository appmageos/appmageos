// Reusable library Controller: "library/controllers/PresentationController"
// (Phase 4).
//
// PURPOSE: advances through an ordered sequence of "slides" -- each slide a
// plain data record the project defines the meaning of (a camera focus
// target, a label to show, an entity-visibility set, anything JSON-safe).
// This controller owns ONLY sequencing (current index, next/prev/goto) and
// firing a callback when the slide changes -- it deliberately does not
// know what a "slide" renders as, so it composes with ANY prefab/system
// (label prefabs, camera controllers, entity show/hide) without coupling
// to any of them.
//
// OPTIONS (at construction, via create(ctx, slides)): slides: any[] --
// opaque to this controller.
//
// USAGE:
//   const { definition } = await ctx.loadModule("library/controllers/presentation");
//   const presentation = definition.create(ctx, [{ title: "Intro" }, { title: "Details" }]);
//   presentation.onSlideChange = (slide, index) => { ...update the scene... };
//   ctx.registerCapability("presentationNext", () => presentation.next());
//   ctx.registerCapability("presentationPrev", () => presentation.prev());
//   ctx.registerCapability("presentationGoto", (i) => presentation.goto(i));
//
// STATE: serializeState()/restoreState() round-trip only the current index
// -- the slide data itself is caller-owned (passed back in at create()
// time again after a reload), matching the module ABI's "explicit,
// serializable state" contract.
AppMageExperience.defineModule({
  id: "library/controllers/presentation",

  create(ctx, slides = []) {
    class PresentationController extends AppMageExperienceSDK.Controller {
      constructor() {
        super();
        this.slides = slides;
        this.index = 0;
        this.onSlideChange = null;
      }

      get current() {
        return this.slides[this.index] ?? null;
      }

      goto(index) {
        if (index < 0 || index >= this.slides.length) return { ok: false, reason: "out_of_range" };
        this.index = index;
        this.onSlideChange?.(this.current, this.index);
        this.ctx?.scheduler?.invalidate();
        return { ok: true, index, slide: this.current };
      }

      next() { return this.goto(Math.min(this.index + 1, this.slides.length - 1)); }
      prev() { return this.goto(Math.max(this.index - 1, 0)); }

      serializeState() {
        return { index: this.index };
      }

      restoreState(state) {
        if (!state || typeof state.index !== "number") {
          throw new Error("PresentationController.restoreState: incompatible state shape");
        }
        this.index = Math.min(Math.max(state.index, 0), Math.max(this.slides.length - 1, 0));
      }
    }
    return new PresentationController();
  },

  dispose(instance) { instance.detach(); },
  serializeState(instance) { return instance.serializeState(); },
  restoreState(instance, state) { instance.restoreState(state); },
});
