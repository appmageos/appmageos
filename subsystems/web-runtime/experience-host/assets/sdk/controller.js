// AppMage Experience SDK -- ExperienceController (spec §7.10)
// Converts intent/input into environment behavior, kept separate from
// model/entity state (a controller doesn't own the data it manipulates).
// Named ExperienceController, not Controller, to avoid any risk of
// colliding with an unrelated global in project/entrypoint code sharing
// this page's scope (the exact class of bug hit twice already this
// session with SDK/FrameSchedulerMode/SDK naming).
class ExperienceController {
  attach(ctx, target) {
    this.ctx = ctx;
    this.target = target;
  }
  handleInput(_input) {}
  update(_dtSeconds) {}
  detach() {
    this.ctx = null;
    this.target = null;
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.Controller = ExperienceController;
