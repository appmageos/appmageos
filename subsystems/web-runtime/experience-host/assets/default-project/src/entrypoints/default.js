// Blank default entrypoint. Camera and light are already provided
// generically by the Runtime (experience-runtime.html) before any
// entrypoint mounts -- an entrypoint only needs to build its own World.
// This one deliberately builds nothing: it exists so a freshly-cloned
// project has a working `default` entrypoint that isn't tied to any
// example content. See src/entrypoints/solar-system.js and
// src/entrypoints/atom.js for real examples using the same SDK.
const ExperienceSDK = window.AppMageExperienceSDK;

class DefaultEntryPoint extends ExperienceSDK.EntryPoint {
  async mount(ctx) {
    return new ExperienceSDK.World(ctx);
  }
}

window.__appmageEntryPointClass = DefaultEntryPoint;
