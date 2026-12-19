// shell/avatar/core/AgentAvatarState.js
//
// Canonical, serializable avatar runtime state (spec §9). Deliberately holds
// only plain data — no Three.js objects, no DOM nodes. Renderer/lifecycle
// classes keep their own live object graphs and only mirror observable facts
// here for other components (Settings, future Agent runtime) to read.

const DEFAULT_STATE = Object.freeze({
  enabled: false,
  visible: false,
  modelId: null,
  position: { x: 0, y: 0, anchor: "bottom-center" },
  scale: "medium",
  facing: 0,
  semanticState: "idle",
  currentAnimation: null,
  currentExpression: null,
  isMoving: false,
  isSpeaking: false,
  isDragging: false,
  bubbleVisible: false,
  soundEnabled: true,
  lipSyncEnabled: true,
});

export class AgentAvatarState {
  constructor(initial = {}) {
    this._state = { ...DEFAULT_STATE, ...initial };
  }

  get() {
    // Shallow-cloned so callers can't mutate internal state by reference.
    return { ...this._state, position: { ...this._state.position } };
  }

  patch(partial = {}) {
    if (!partial || typeof partial !== "object") return this.get();
    this._state = { ...this._state, ...partial };
    return this.get();
  }

  reset() {
    this._state = { ...DEFAULT_STATE };
    return this.get();
  }
}
