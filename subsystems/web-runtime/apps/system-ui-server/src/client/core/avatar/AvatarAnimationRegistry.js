// Shared animation catalog: consumed by Settings and the shell renderer.
//
// Dynamic registry for all available avatar animations (procedural motions
// and .vrma keyframe clips). Exposes dynamic query methods so the panel
// applet, Settings, and AI agent runtime never hardcode animation names.

export const ANIMATION_CATEGORIES = {
  emotes: {
    name: "Emotes & Gestures",
    icon: "bi-emoji-smile",
    items: [
      { id: "wave", name: "Wave Hello", duration: 2.0 },
      { id: "nod", name: "Nod (Yes)", duration: 1.2 },
      { id: "shake_head", name: "Shake Head (No)", duration: 1.4 },
      { id: "cheer", name: "Cheer & Victory Jump", duration: 2.2 },
      { id: "clap", name: "Applause / Clapping", duration: 2.4 },
      { id: "think", name: "Pondering / Thinking", duration: 3.0 },
      { id: "shrug", name: "Shrug (Confusion)", duration: 2.0 },
      { id: "salute", name: "Military Salute", duration: 2.2 },
      { id: "bow", name: "Polite Bow", duration: 2.5 },
      { id: "pout", name: "Angry Pout / Stomp", duration: 2.6 },
      { id: "heart_hands", name: "Heart Hands", duration: 2.5 },
      { id: "point_left", name: "Point (screen left)", duration: 2.6 },
      { id: "point_right", name: "Point (screen right)", duration: 2.6 },
    ],
  },
  idles: {
    name: "Idles & Resting Poses",
    icon: "bi-person-standing",
    items: [
      { id: "idle_natural", name: "Natural Idle (Breathing/Sway)", duration: 4.2 },
      { id: "idle_confident", name: "Confident (Hands on Hips)", duration: 4.0 },
      { id: "idle_cute", name: "Cute / Shy (Hands in Front)", duration: 3.8 },
      { id: "idle_sitting", name: "Sitting / Perching", duration: 4.0 },
      { id: "idle_sleepy", name: "Sleepy / Dozing", duration: 5.0 },
    ],
  },
  locomotion: {
    name: "Locomotion",
    icon: "bi-activity",
    items: [
      { id: "walk", name: "Walk Cycle", duration: 1.2 },
      { id: "run", name: "Run / Dash", duration: 0.75 },
      { id: "sneak", name: "Sneak / Tip-Toe", duration: 1.6 },
      { id: "jump", name: "Jump & Land", duration: 1.4 },
    ],
  },
  dances: {
    name: "Dances & Flairs",
    icon: "bi-stars",
    items: [
      { id: "appear", name: "Portal Spawn & Appear", duration: 2.2 },
      { id: "disappear", name: "Teleport Spin & Disappear", duration: 1.8 },
      { id: "dance", name: "Pirouette Spin & Dance", duration: 3.0 },
      { id: "idol_dance", name: "Idol Sway Dance", duration: 2.4 },
      { id: "victory_pose", name: "Dramatic Victory Pose", duration: 2.8 },
    ],
  },
};

export class AvatarAnimationRegistry {
  constructor() {
    this._animations = new Map();
    this._categories = new Map();
    this._initDefaults();
  }

  _initDefaults() {
    for (const [catKey, cat] of Object.entries(ANIMATION_CATEGORIES)) {
      this._categories.set(catKey, { key: catKey, name: cat.name, icon: cat.icon });
      for (const item of cat.items) {
        this.register({
          ...item,
          category: catKey,
          type: "procedural",
        });
      }
    }
  }

  /**
   * Register a procedural motion or .vrma animation clip descriptor
   * @param {{ id: string, name: string, duration?: number, category?: string, type?: "procedural"|"vrma", url?: string }} descriptor
   */
  register(descriptor) {
    if (!descriptor || !descriptor.id) return;
    this._animations.set(descriptor.id, {
      duration: 2.0,
      category: "emotes",
      type: "procedural",
      ...descriptor,
    });
  }

  get(id) {
    return this._animations.get(id) || null;
  }

  list() {
    return [...this._animations.values()];
  }

  listKeys() {
    return [...this._animations.keys()];
  }

  listCategories() {
    return [...this._categories.values()];
  }

  listByCategory(catKey) {
    return [...this._animations.values()].filter((a) => a.category === catKey);
  }
}
