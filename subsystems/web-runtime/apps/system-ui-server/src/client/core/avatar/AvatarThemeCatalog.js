// Shared avatar appearance data/helpers: consumed by Settings and the shell.
//
// Catalog of all 12 Curated Color Themes, 10 Geometric Patterns, Mascot Models,
// and Desktop Size Presets for AppMageOS 3D Mascot Avatar.

export const AVATAR_MODELS = [
  { id: "appmage-spark-v2", displayName: "✨ AppMage Spark V2 (Enhanced & Articulated)" },
  { id: "appmage-halo", displayName: "💫 AppMage Halo (Glowing Energy Ring)" }
];

/** The voices Settings offers for what the avatar says. */
export const AVATAR_VOICES = ["alloy", "echo", "fable", "onyx", "nova", "shimmer", "ash", "ballad", "coral", "sage", "verse"];

export const AVATAR_SIZES = [
  { id: "compact", name: "Compact (50% - Recommended)", scale: 0.5, width: 210, height: 260, isDefault: true },
  { id: "mini", name: "Mini (70%)", scale: 0.7, width: 270, height: 350 },
  { id: "standard", name: "Standard Desktop (100%)", scale: 1.0, width: 380, height: 500 },
  { id: "large", name: "Grand / PiP (130%)", scale: 1.3, width: 490, height: 650 }
];

export const AVATAR_THEMES = [
  {
    id: "royal_purple_shell",
    name: "💜 AppMage Orion & Electric Violet (Purple Shell)",
    dot: "#8b5cf6",
    isDefault: true,
    values: {
      Mat_Chassis_Base: "#8b5cf6",
      Mat_Pattern_All: "#faf5ff",
      Mat_Stripes_Trim: "#7c3aed",
      Mat_Visor_BG: "#090414",
      Mat_Bezel_Trim: "#a78bfa",
      Mat_Screen_FG: "#69e5ff",
      Mat_Ear_Disks: "#7c3aed",
      Mat_Ear_Emblem: "#69e5ff",
      Mat_Arms_Upper: "#6d28d9",
      Mat_Arms_Forearms: "#8b5cf6",
      Mat_Hands_Accent: "#a78bfa",
      Mat_Halo_Ring: "#c084fc",
      Mat_Diamond_Crown: "#69e5ff",
      Mat_Thruster_Base: "#6d28d9",
      Mat_Thruster_Middle: "#69e5ff",
      Mat_Thruster_Bottom: "#8b5cf6"
    }
  },
  {
    id: "appmage_classic",
    name: "🤍 Cosmic Pearl & Royal Amethyst (Signature)",
    dot: "#8b5cf6",
    values: {
      Mat_Chassis_Base: "#faf5ff",
      Mat_Pattern_All: "#8b5cf6",
      Mat_Stripes_Trim: "#8b5cf6",
      Mat_Visor_BG: "#0f2142",
      Mat_Bezel_Trim: "#8b5cf6",
      Mat_Screen_FG: "#69e5ff",
      Mat_Ear_Disks: "#8b5cf6",
      Mat_Ear_Emblem: "#69e5ff",
      Mat_Arms_Upper: "#7c3aed",
      Mat_Arms_Forearms: "#8b5cf6",
      Mat_Hands_Accent: "#8b5cf6",
      Mat_Halo_Ring: "#a78bfa",
      Mat_Diamond_Crown: "#69e5ff",
      Mat_Thruster_Base: "#7c3aed",
      Mat_Thruster_Middle: "#69e5ff",
      Mat_Thruster_Bottom: "#7c3aed"
    }
  },
  {
    id: "orion_ceramic_white",
    name: "🔮 Orion Purple & Ceramic White (Obsidian Violet Eyes)",
    dot: "#8b5cf6",
    values: {
      Mat_Chassis_Base: "#8b5cf6",
      Mat_Pattern_All: "#ffffff",
      Mat_Stripes_Trim: "#7c3aed",
      Mat_Visor_BG: "#ffffff",
      Mat_Bezel_Trim: "#7c3aed",
      Mat_Screen_FG: "#2e1065",
      Mat_Ear_Disks: "#7c3aed",
      Mat_Ear_Emblem: "#ffffff",
      Mat_Arms_Upper: "#6d28d9",
      Mat_Arms_Forearms: "#8b5cf6",
      Mat_Hands_Accent: "#ffffff",
      Mat_Halo_Ring: "#c084fc",
      Mat_Diamond_Crown: "#ffffff",
      Mat_Thruster_Base: "#6d28d9",
      Mat_Thruster_Middle: "#ffffff",
      Mat_Thruster_Bottom: "#8b5cf6"
    }
  },
  {
    id: "cyber_violet_neon",
    name: "⚡ Cyber Violet & Electric Cyan (Purple Shell)",
    dot: "#8b5cf6",
    values: {
      Mat_Chassis_Base: "#8b5cf6",
      Mat_Pattern_All: "#38bdf8",
      Mat_Stripes_Trim: "#6d28d9",
      Mat_Visor_BG: "#0c0418",
      Mat_Bezel_Trim: "#38bdf8",
      Mat_Screen_FG: "#38bdf8",
      Mat_Ear_Disks: "#7c3aed",
      Mat_Ear_Emblem: "#38bdf8",
      Mat_Arms_Upper: "#6d28d9",
      Mat_Arms_Forearms: "#8b5cf6",
      Mat_Hands_Accent: "#38bdf8",
      Mat_Halo_Ring: "#c084fc",
      Mat_Diamond_Crown: "#38bdf8",
      Mat_Thruster_Base: "#6d28d9",
      Mat_Thruster_Middle: "#38bdf8",
      Mat_Thruster_Bottom: "#8b5cf6"
    }
  },
  {
    id: "final_for_default",
    name: "✨ Final For Default (Studio Master Edition)",
    dot: "#6848b1",
    values: {
      Mat_Chassis_Base: "#faf5ff",
      Mat_Pattern_All: "#8b5cf6",
      Mat_Stripes_Trim: "#8b5cf6",
      Mat_Visor_BG: "#6848b1",
      Mat_Bezel_Trim: "#69e5ff",
      Mat_Screen_FG: "#faf5ff",
      Mat_Ear_Disks: "#69e5ff",
      Mat_Ear_Emblem: "#a78bfa",
      Mat_Arms_Upper: "#7c3aed",
      Mat_Arms_Forearms: "#8b5cf6",
      Mat_Hands_Accent: "#69e5ff",
      Mat_Halo_Ring: "#8b5cf6",
      Mat_Diamond_Crown: "#50b0c3",
      Mat_Thruster_Base: "#8b5cf6",
      Mat_Thruster_Middle: "#00f0ff",
      Mat_Thruster_Bottom: "#8b5cf6"
    }
  },
  {
    id: "imperial_gold",
    name: "👑 Imperial Gold & Void Obsidian",
    dot: "#ffd700",
    values: {
      Mat_Chassis_Base: "#090d16",
      Mat_Pattern_All: "#ffd700",
      Mat_Stripes_Trim: "#ffd700",
      Mat_Visor_BG: "#050914",
      Mat_Bezel_Trim: "#ffd700",
      Mat_Screen_FG: "#69e5ff",
      Mat_Ear_Disks: "#ffd700",
      Mat_Ear_Emblem: "#69e5ff",
      Mat_Arms_Upper: "#1e293b",
      Mat_Arms_Forearms: "#ffd700",
      Mat_Hands_Accent: "#ffd700",
      Mat_Halo_Ring: "#ffd700",
      Mat_Diamond_Crown: "#69e5ff",
      Mat_Thruster_Base: "#1e293b",
      Mat_Thruster_Middle: "#ffd700",
      Mat_Thruster_Bottom: "#1e293b"
    }
  },
  {
    id: "liquid_platinum",
    name: "🪙 Liquid Platinum & Cyber Neon",
    dot: "#00f0ff",
    values: {
      Mat_Chassis_Base: "#0b1220",
      Mat_Pattern_All: "#00f0ff",
      Mat_Stripes_Trim: "#00f0ff",
      Mat_Visor_BG: "#040814",
      Mat_Bezel_Trim: "#00f0ff",
      Mat_Screen_FG: "#00f0ff",
      Mat_Ear_Disks: "#00f0ff",
      Mat_Ear_Emblem: "#ffffff",
      Mat_Arms_Upper: "#1e293b",
      Mat_Arms_Forearms: "#00f0ff",
      Mat_Hands_Accent: "#00f0ff",
      Mat_Halo_Ring: "#00f0ff",
      Mat_Diamond_Crown: "#ffffff",
      Mat_Thruster_Base: "#1e293b",
      Mat_Thruster_Middle: "#00f0ff",
      Mat_Thruster_Bottom: "#1e293b"
    }
  },
  {
    id: "rose_gold_prestige",
    name: "🌹 Rose Gold Prestige & Champagne",
    dot: "#fb7185",
    values: {
      Mat_Chassis_Base: "#fff1f2",
      Mat_Pattern_All: "#fb7185",
      Mat_Stripes_Trim: "#fb7185",
      Mat_Visor_BG: "#1c1917",
      Mat_Bezel_Trim: "#fb7185",
      Mat_Screen_FG: "#fda4af",
      Mat_Ear_Disks: "#fb7185",
      Mat_Ear_Emblem: "#fda4af",
      Mat_Arms_Upper: "#e11d48",
      Mat_Arms_Forearms: "#fb7185",
      Mat_Hands_Accent: "#fb7185",
      Mat_Halo_Ring: "#f43f5e",
      Mat_Diamond_Crown: "#fda4af",
      Mat_Thruster_Base: "#e11d48",
      Mat_Thruster_Middle: "#fda4af",
      Mat_Thruster_Bottom: "#e11d48"
    }
  },
  {
    id: "royal_sapphire",
    name: "💎 Royal Sapphire & Deep Cobalt",
    dot: "#3b82f6",
    values: {
      Mat_Chassis_Base: "#0f172a",
      Mat_Pattern_All: "#3b82f6",
      Mat_Stripes_Trim: "#3b82f6",
      Mat_Visor_BG: "#020617",
      Mat_Bezel_Trim: "#3b82f6",
      Mat_Screen_FG: "#60a5fa",
      Mat_Ear_Disks: "#3b82f6",
      Mat_Ear_Emblem: "#93c5fd",
      Mat_Arms_Upper: "#1d4ed8",
      Mat_Arms_Forearms: "#3b82f6",
      Mat_Hands_Accent: "#3b82f6",
      Mat_Halo_Ring: "#60a5fa",
      Mat_Diamond_Crown: "#93c5fd",
      Mat_Thruster_Base: "#1d4ed8",
      Mat_Thruster_Middle: "#60a5fa",
      Mat_Thruster_Bottom: "#1d4ed8"
    }
  },
  {
    id: "cyber_emerald",
    name: "🌿 Cyber Emerald & Radiant Jade",
    dot: "#10b981",
    values: {
      Mat_Chassis_Base: "#022c22",
      Mat_Pattern_All: "#10b981",
      Mat_Stripes_Trim: "#10b981",
      Mat_Visor_BG: "#021510",
      Mat_Bezel_Trim: "#10b981",
      Mat_Screen_FG: "#34d399",
      Mat_Ear_Disks: "#10b981",
      Mat_Ear_Emblem: "#6ee7b7",
      Mat_Arms_Upper: "#047857",
      Mat_Arms_Forearms: "#10b981",
      Mat_Hands_Accent: "#10b981",
      Mat_Halo_Ring: "#34d399",
      Mat_Diamond_Crown: "#6ee7b7",
      Mat_Thruster_Base: "#047857",
      Mat_Thruster_Middle: "#34d399",
      Mat_Thruster_Bottom: "#047857"
    }
  },
  {
    id: "solar_phoenix",
    name: "🔥 Solar Flare & Crimson Phoenix",
    dot: "#f97316",
    values: {
      Mat_Chassis_Base: "#1c1917",
      Mat_Pattern_All: "#f97316",
      Mat_Stripes_Trim: "#f97316",
      Mat_Visor_BG: "#0c0a09",
      Mat_Bezel_Trim: "#f97316",
      Mat_Screen_FG: "#fbbf24",
      Mat_Ear_Disks: "#f97316",
      Mat_Ear_Emblem: "#fde047",
      Mat_Arms_Upper: "#c2410c",
      Mat_Arms_Forearms: "#f97316",
      Mat_Hands_Accent: "#f97316",
      Mat_Halo_Ring: "#fb923c",
      Mat_Diamond_Crown: "#fde047",
      Mat_Thruster_Base: "#c2410c",
      Mat_Thruster_Middle: "#fbbf24",
      Mat_Thruster_Bottom: "#c2410c"
    }
  },
  {
    id: "dark_void_stealth",
    name: "🖤 Dark Void Stealth & Ultraviolet",
    dot: "#a855f7",
    values: {
      Mat_Chassis_Base: "#050508",
      Mat_Pattern_All: "#a855f7",
      Mat_Stripes_Trim: "#a855f7",
      Mat_Visor_BG: "#020204",
      Mat_Bezel_Trim: "#a855f7",
      Mat_Screen_FG: "#c084fc",
      Mat_Ear_Disks: "#a855f7",
      Mat_Ear_Emblem: "#e9d5ff",
      Mat_Arms_Upper: "#6b21a8",
      Mat_Arms_Forearms: "#a855f7",
      Mat_Hands_Accent: "#a855f7",
      Mat_Halo_Ring: "#c084fc",
      Mat_Diamond_Crown: "#e9d5ff",
      Mat_Thruster_Base: "#6b21a8",
      Mat_Thruster_Middle: "#c084fc",
      Mat_Thruster_Bottom: "#6b21a8"
    }
  },
  {
    id: "sakura_blossom",
    name: "🌸 Sakura Blossom & Cyber Quartz",
    dot: "#f472b6",
    values: {
      Mat_Chassis_Base: "#fdf2f8",
      Mat_Pattern_All: "#f472b6",
      Mat_Stripes_Trim: "#f472b6",
      Mat_Visor_BG: "#18181b",
      Mat_Bezel_Trim: "#f472b6",
      Mat_Screen_FG: "#fbcfe8",
      Mat_Ear_Disks: "#f472b6",
      Mat_Ear_Emblem: "#ffffff",
      Mat_Arms_Upper: "#db2777",
      Mat_Arms_Forearms: "#f472b6",
      Mat_Hands_Accent: "#f472b6",
      Mat_Halo_Ring: "#f472b6",
      Mat_Diamond_Crown: "#ffffff",
      Mat_Thruster_Base: "#db2777",
      Mat_Thruster_Middle: "#fbcfe8",
      Mat_Thruster_Bottom: "#db2777"
    }
  },
  {
    id: "cyberpunk_2077",
    name: "⚡ Cyberpunk 2077 & High Voltage",
    dot: "#eab308",
    values: {
      Mat_Chassis_Base: "#09090b",
      Mat_Pattern_All: "#facc15",
      Mat_Stripes_Trim: "#facc15",
      Mat_Visor_BG: "#030712",
      Mat_Bezel_Trim: "#06b6d4",
      Mat_Screen_FG: "#06b6d4",
      Mat_Ear_Disks: "#facc15",
      Mat_Ear_Emblem: "#06b6d4",
      Mat_Arms_Upper: "#ca8a04",
      Mat_Arms_Forearms: "#facc15",
      Mat_Hands_Accent: "#06b6d4",
      Mat_Halo_Ring: "#06b6d4",
      Mat_Diamond_Crown: "#facc15",
      Mat_Thruster_Base: "#ca8a04",
      Mat_Thruster_Middle: "#06b6d4",
      Mat_Thruster_Bottom: "#ca8a04"
    }
  },
  {
    id: "oceanic_abyss",
    name: "🌊 Oceanic Abyssal Turquoise",
    dot: "#06b6d4",
    values: {
      Mat_Chassis_Base: "#083344",
      Mat_Pattern_All: "#06b6d4",
      Mat_Stripes_Trim: "#06b6d4",
      Mat_Visor_BG: "#041e28",
      Mat_Bezel_Trim: "#06b6d4",
      Mat_Screen_FG: "#22d3ee",
      Mat_Ear_Disks: "#06b6d4",
      Mat_Ear_Emblem: "#67e8f9",
      Mat_Arms_Upper: "#0891b2",
      Mat_Arms_Forearms: "#06b6d4",
      Mat_Hands_Accent: "#06b6d4",
      Mat_Halo_Ring: "#22d3ee",
      Mat_Diamond_Crown: "#67e8f9",
      Mat_Thruster_Base: "#0891b2",
      Mat_Thruster_Middle: "#22d3ee",
      Mat_Thruster_Bottom: "#0891b2"
    }
  }
];

export const AVATAR_PATTERNS = [
  { id: "clean", name: "Clean Minimal (No Decals)", mat: "none", icon: "bi-circle" },
  { id: "racing", name: "🏎️ Dual Racing Stripes", mat: "Mat_Pattern_Racing", icon: "bi-pause" },
  { id: "equator", name: "🌐 Cyber Equator Ring", mat: "Mat_Pattern_Equator", icon: "bi-slash-circle" },
  { id: "chevrons", name: "⚡ Supersonic Speed Chevrons", mat: "Mat_Pattern_Chevrons", icon: "bi-chevron-double-right" },
  { id: "hex", name: "🔷 Cyberpunk Hex Grid Matrix", mat: "Mat_Pattern_Hex", icon: "bi-hexagon" },
  { id: "circuit", name: "🔌 Neon Circuit Conduits", mat: "Mat_Pattern_Circuit", icon: "bi-cpu" },
  { id: "orbital", name: "🪐 Orbital Gyroscope Rings", mat: "Mat_Pattern_Orbital", icon: "bi-bullseye" },
  { id: "diamond", name: "💎 Diamond Tech Lattice", mat: "Mat_Pattern_Diamond", icon: "bi-gem" },
  { id: "starburst", name: "✨ Starburst Radial Crest", mat: "Mat_Pattern_Starburst", icon: "bi-stars" },
  { id: "patches", name: "🛡️ Cyber Armor Patches", mat: "Mat_Pattern_Patches", icon: "bi-shield-shaded" },
  { id: "continents", name: "🗺️ World Map & Continents", mat: "Mat_Pattern_Continents", icon: "bi-globe-americas" }
];

export const PATTERN_MAT_NAMES = [
  "Mat_Stripes_Trim",
  "Mat_Pattern_Racing",
  "Mat_Pattern_Equator",
  "Mat_Pattern_Chevrons",
  "Mat_Pattern_Hex",
  "Mat_Pattern_Circuit",
  "Mat_Pattern_Orbital",
  "Mat_Pattern_Diamond",
  "Mat_Pattern_Starburst",
  "Mat_Pattern_Patches",
  "Mat_Pattern_Armor",
  "Mat_Pattern_Continents",
  "Mat_Pattern_WorldMap"
];

/**
 * Apply theme color mapping to a live Three.js VRM instance
 */
export function applyThemeToVrm(vrm, themeIdOrValues, THREE) {
  if (!vrm) return;
  let colorMap = {};
  if (typeof themeIdOrValues === "string") {
    const preset = AVATAR_THEMES.find(t => t.id === themeIdOrValues) || AVATAR_THEMES[0];
    colorMap = preset.values || {};
  } else if (typeof themeIdOrValues === "object" && themeIdOrValues) {
    colorMap = themeIdOrValues;
  }

  const getHexForMaterial = (matName) => {
    if (!matName) return null;
    if (colorMap[matName]) return colorMap[matName];
    if (matName.startsWith("Mat_Pattern_") || matName === "Mat_Stripes_Trim") {
      return colorMap.Mat_Pattern_All || colorMap.Mat_Stripes_Trim || null;
    }
    if (matName.includes("Screen") || matName.includes("Neon") || matName.includes("Visor_FG")) {
      return colorMap.Mat_Screen_FG || null;
    }
    return null;
  };

  const updateMaterial = (m) => {
    if (!m || !m.name) return;
    const hex = getHexForMaterial(m.name);
    if (!hex) return;

    let col;
    try {
      col = new THREE.Color(hex);
    } catch {
      return;
    }

    const isEmissive = m.name.includes("Screen") || m.name.includes("Crown") || m.name.includes("Disks");
    const shadeCol = isEmissive ? col.clone() : col.clone().multiplyScalar(0.72);

    if (m.color && typeof m.color.copy === "function") m.color.copy(col);
    if (m.shadeColor && typeof m.shadeColor.copy === "function") m.shadeColor.copy(shadeCol);
    if (m.emissive && typeof m.emissive.copy === "function") m.emissive.copy(isEmissive ? col : new THREE.Color(0x000000));

    if (m.uniforms) {
      if (m.uniforms.litFactor?.value?.copy) m.uniforms.litFactor.value.copy(col);
      if (m.uniforms.diffuse?.value?.copy) m.uniforms.diffuse.value.copy(col);
      if (m.uniforms._Color?.value?.copy) m.uniforms._Color.value.copy(col);
      if (m.uniforms.color?.value?.copy) m.uniforms.color.value.copy(col);

      if (m.uniforms.shadeColorFactor?.value?.copy) m.uniforms.shadeColorFactor.value.copy(shadeCol);
      if (m.uniforms.shadeFactor?.value?.copy) m.uniforms.shadeFactor.value.copy(shadeCol);
      if (m.uniforms._ShadeColor?.value?.copy) m.uniforms._ShadeColor.value.copy(shadeCol);

      const emColor = isEmissive ? col : new THREE.Color(0x000000);
      if (m.uniforms.emissive?.value?.copy) m.uniforms.emissive.value.copy(emColor);
      if (m.uniforms._EmissionColor?.value?.copy) m.uniforms._EmissionColor.value.copy(emColor);
      if (m.uniforms.emissionColor?.value?.copy) m.uniforms.emissionColor.value.copy(emColor);
    }
    m.needsUpdate = true;
  };

  if (vrm.materials) vrm.materials.forEach(updateMaterial);
  if (vrm.scene) {
    vrm.scene.traverse((obj) => {
      if (obj.isMesh && obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach(updateMaterial);
        else updateMaterial(obj.material);
      }
    });
  }
}

/**
 * Apply active geometric pattern to a live Three.js VRM instance
 */
export function applyPatternToVrm(vrm, patternId) {
  if (!vrm) return;
  const patternEntry = AVATAR_PATTERNS.find(p => p.id === patternId) || AVATAR_PATTERNS[0];
  const targetMat = patternEntry.mat || "none";

  const updatePatternMat = (m) => {
    if (!m || !m.name) return;
    if (PATTERN_MAT_NAMES.includes(m.name)) {
      const isTarget = targetMat !== "none" && (m.name === targetMat || (targetMat === "Mat_Pattern_Racing" && m.name === "Mat_Stripes_Trim") || (targetMat === "Mat_Pattern_Patches" && m.name === "Mat_Pattern_Armor") || (targetMat === "Mat_Pattern_Continents" && m.name === "Mat_Pattern_WorldMap"));
      m.visible = isTarget;
      m.opacity = isTarget ? 1.0 : 0.0;
      m.transparent = !isTarget;
      if (m.uniforms) {
        if (m.uniforms.colorAlpha?.value && typeof m.uniforms.colorAlpha.value === "object" && "w" in m.uniforms.colorAlpha.value) {
          m.uniforms.colorAlpha.value.w = isTarget ? 1.0 : 0.0;
        }
        if (m.uniforms._Color?.value && typeof m.uniforms._Color.value === "object" && "w" in m.uniforms._Color.value) {
          m.uniforms._Color.value.w = isTarget ? 1.0 : 0.0;
        }
      }
      m.needsUpdate = true;
    }
  };

  if (vrm.materials) vrm.materials.forEach(updatePatternMat);
  if (vrm.scene) {
    vrm.scene.traverse((obj) => {
      if (obj.isMesh && obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach(updatePatternMat);
        else updatePatternMat(obj.material);
      }
    });
  }
}
