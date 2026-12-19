// AppMage Experience SDK -- ModuleRegistry + the reloadable-module ABI
//
// FROZEN CONTRACT (do not relax without updating this file, AGENT.md, and
// every existing reloadable module): a reloadable project module is a
// classic <script> that calls `AppMageExperience.defineModule({...})`
// exactly once at top level. It must NEVER declare a bare top-level
// `class`/`const`/`let` binding for its own logic -- classic <script> tags
// share ONE global scope, and re-loading the SAME script (which reload
// always does) re-runs that top-level declaration, throwing "Can't create
// duplicate variable" and silently failing the reload (confirmed live on
// a test laptop -- this is exactly what happened before this contract existed, see
// project/docs/architecture/research/experience-runtime-bridge-codex-interface.md).
// defineModule() sidesteps this by construction: everything module-specific
// (including any `class`) lives inside the `create`/`dispose`/state-hook
// function bodies passed to it, which are naturally function-scoped, so
// re-executing the same file top-to-bottom is always safe no matter how
// many times it's loaded.
//
//   AppMageExperience.defineModule({
//     id: "systems/orbital",              // must match the requested moduleId
//     create(ctx) {                       // required -- build ONE instance
//       class OrbitSystem extends AppMageExperienceSDK.System { ... }
//       return new OrbitSystem(ctx);
//     },
//     dispose(instance) {},               // optional -- release resources
//     serializeState(instance) {},        // optional -- return plain data
//     restoreState(instance, state) {},   // optional -- throw if incompatible
//   });
//
// Native ES modules with dynamic `import(url + '?generation=N')` were
// evaluated as an alternative (they'd sidestep global-scope collision too,
// via real module scoping) and rejected for this pass: this codebase
// deliberately avoided ES modules everywhere else in the Experience host
// specifically because of proven `file://` loading reliability problems in
// this WebKitGTK setup (see bootstrap/entrypoint history). Reusing the
// already-proven classic-script loader and closing the collision hole with
// an explicit factory contract is the smaller, safer change; revisit only
// if a real `file://` + dynamic-import reliability test contradicts the
// earlier finding.
//
// Loads a project module by a stable, project-relative id (e.g.
// "systems/orbital" -> "{project}/src/systems/orbital.js"), NOT an absolute
// or temporary filesystem path -- matches the project layout's `src/`
// convention (see the default-project template and AGENT.md). Cache-busting
// is a plain `?generation=N` query param,
// incremented every load (including the first), so `generation` is always
// >= 1 for anything tracked here and every reload is guaranteed to bypass
// any cache. The previous `<script>` element is removed after each load so
// failed/superseded generations don't accumulate in the DOM.
class ModuleRegistry {
  constructor(projectPath) {
    this.projectPath = projectPath;
    this.modules = new Map(); // moduleId -> { generation, definition, url }
  }

  /**
   * Loads (or reloads) `moduleId`. Throws a structured error (see below) on
   * network failure, a definition that fails validation, or an id mismatch
   * between the requested moduleId and what the module actually declared.
   */
  async load(moduleId) {
    const previous = this.modules.get(moduleId);
    const generation = (previous?.generation || 0) + 1;
    // A moduleId starting with "library/" resolves against the shared,
    // project-independent reusable library (Phase 4) -- relative to this
    // PAGE's own location (experience-runtime.html), not the active
    // project's directory, so it works identically regardless of which
    // project/path is currently loaded. Everything else stays
    // project-scoped, resolved under {project}/src/ as before.
    const url = moduleId.startsWith("library/")
      ? `${moduleId}.js?generation=${generation}`
      : `${this.projectPath}/src/${moduleId}.js?generation=${generation}`;
    const definition = await this.#loadScript(url, moduleId);
    this.modules.set(moduleId, { generation, definition, url });
    return { definition, generation, previousGeneration: previous?.generation ?? null };
  }

  get(moduleId) {
    return this.modules.get(moduleId) || null;
  }

  list() {
    return [...this.modules.entries()].map(([moduleId, entry]) => ({ moduleId, generation: entry.generation }));
  }

  #loadScript(url, expectedModuleId) {
    return new Promise((resolve, reject) => {
      window.__appmageModuleDefinition = undefined;
      const script = document.createElement("script");
      script.src = url;
      const cleanup = () => script.remove();
      const fail = (code, message) => {
        cleanup();
        const err = new Error(message);
        err.code = code;
        reject(err);
      };
      script.onerror = () => fail("MODULE_FETCH_FAILED", `Failed to fetch module script: ${url}`);
      script.onload = () => {
        const definition = window.__appmageModuleDefinition;
        window.__appmageModuleDefinition = undefined;
        cleanup();
        if (!definition) {
          fail(
            "MODULE_NOT_DEFINED",
            `Module did not call AppMageExperience.defineModule (syntax error, missing call, or thrown exception before it): ${url}`
          );
          return;
        }
        if (typeof definition.create !== "function") {
          fail("MODULE_INVALID_DEFINITION", `Module ${expectedModuleId} defineModule() is missing a required create(ctx) function`);
          return;
        }
        if (definition.id !== expectedModuleId) {
          fail(
            "MODULE_ID_MISMATCH",
            `Module at ${url} declared id "${definition.id}" but was loaded as "${expectedModuleId}"`
          );
          return;
        }
        resolve(definition);
      };
      document.head.appendChild(script);
    });
  }
}

// The module-authoring entry point -- deliberately separate from
// AppMageExperienceSDK (which is the runtime's own class library) since
// this is the one thing a module FILE calls into itself, once, at load
// time. Kept generic/Babylon-agnostic on purpose: this loader has no idea
// what `create(ctx)` builds, only that it's a function.
window.AppMageExperience = window.AppMageExperience || {};
window.AppMageExperience.defineModule = function defineModule(definition) {
  if (!definition || typeof definition !== "object") {
    throw new Error("defineModule() requires a definition object");
  }
  if (typeof definition.id !== "string" || !definition.id) {
    throw new Error("defineModule() requires a stable string `id`");
  }
  if (typeof definition.create !== "function") {
    throw new Error(`defineModule("${definition.id}") requires a create(ctx) function`);
  }
  window.__appmageModuleDefinition = definition;
};

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.ModuleRegistry = ModuleRegistry;
