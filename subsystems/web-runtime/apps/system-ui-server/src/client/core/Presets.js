export const OS_PRESETS = {
  "cupertino": {
    name: "Cupertino (Dual Panel)",
    description: "Menu panel at the top and a dock panel at the bottom.",
    panels: [
      {
        id: "cupertino_top",
        position: "top",
        autoHide: false,
        height: 32,
        layout: {
          left: ["launcher", "taskrunner", "workspaces", "cloudsync"],
          center: [],
          right: ["agenttrigger", "tray", "systemmonitor", "quicksettings", "clock"]
        }
      },
      {
        id: "cupertino_dock",
        position: "bottom",
        autoHide: false,
        height: 64,
        visualStyle: "floating",
        layout: { left: [], center: ["dock"], right: [] }
      }
    ],
    dock: {
      style: "nested",
      position: "bottom",
      iconSize: 48,
      magnify: false,
      bounce: true
    }
  },
  "redmond": {
    name: "Redmond (Nested Left)",
    description: "Panel at the bottom with a left-aligned nested dock.",
    panels: [
      {
        id: "redmond_bottom",
        position: "bottom",
        autoHide: false,
        height: 48,
        layout: {
          left: ["launcher", "workspaces", "taskrunner", "cloudsync", "agenttrigger", "dock"],
          center: [],
          right: ["tray", "systemmonitor", "clock", "quicksettings"]
        }
      }
    ],
    dock: {
      style: "nested",
      position: "bottom",
      iconSize: 36,
      magnify: false,
      bounce: false
    }
  },
  "chromeos": {
    name: "ChromeOS (Nested Center)",
    description: "Panel at the bottom with a center-aligned nested dock.",
    panels: [
      {
        id: "chromeos_bottom",
        position: "bottom",
        autoHide: false,
        height: 48,
        layout: {
          left: ["launcher", "workspaces", "taskrunner", "cloudsync", "agenttrigger"],
          center: ["dock"],
          right: ["tray", "systemmonitor", "clock", "quicksettings"]
        }
      }
    ],
    dock: {
      style: "nested",
      position: "bottom",
      iconSize: 36,
      magnify: false,
      bounce: false
    }
  },
  // Windows 11 (25H2) taskbar: Start, then Task View (workspaces), then the apps, centred; the
  // Assistant and background tasks on the left, then the tray, Quick Settings and the
  // clock at the very end.
  "windows11": {
    name: "Windows 11 (Centred Taskbar)",
    description: "Taskbar at the bottom: Start and apps centred, the clock at the end.",
    panels: [
      {
        id: "windows11_taskbar",
        position: "bottom",
        autoHide: false,
        height: 48,
        layout: {
          left: ["agenttrigger", "taskrunner", "cloudsync"],
          center: ["launcher", "workspaces", "dock"],
          right: ["tray", "systemmonitor", "quicksettings", "clock"]
        }
      }
    ],
    dock: {
      style: "nested",
      position: "bottom",
      iconSize: 32,
      magnify: false,
      bounce: false
    }
  },
  "ubuntu": {
    name: "Ubuntu (Left Dock)",
    description: "Panel at the top with a left-aligned vertical dock.",
    panels: [
      {
        id: "ubuntu_top",
        position: "top",
        autoHide: false,
        height: 32,
        layout: {
          // The apps button at the top left, then the workspace indicator; the dock has no
          // show-apps button of its own, so there is one launcher.
          left: ["launcher", "workspaces", "taskrunner", "cloudsync", "agenttrigger"],
          center: ["clock", "systemmonitor"],
          right: ["tray", "quicksettings"]
        }
      },
      {
        id: "ubuntu_left",
        position: "left",
        autoHide: false,
        // The Ubuntu Dock's column: 48px icons at 100% scale in a ~60px strip.
        height: 60,
        visualStyle: "floating",
        layout: {
          left: ["dock"],
          center: [],
          right: []
        }
      }
    ],
    dock: {
      style: "nested",
      position: "left",
      iconSize: 40,
      magnify: false,
      bounce: false
    }
  },
  "classic": {
    name: "Classic (Nested Top)",
    description: "Panel at the top with a nested dock.",
    panels: [
      {
        id: "classic_top",
        position: "top",
        autoHide: false,
        height: 40,
        layout: {
          left: ["launcher", "workspaces", "taskrunner", "cloudsync", "agenttrigger", "dock"],
          center: ["clock", "systemmonitor"],
          right: ["tray", "quicksettings"]
        }
      }
    ],
    dock: {
      style: "nested",
      position: "top",
      iconSize: 28,
      magnify: false,
      bounce: false
    }
  },
  "orion": {
    name: "Orion (Nested Top Center)",
    description: "Panel at the top with a centered nested dock.",
    panels: [
      {
        id: "orion_top",
        position: "top",
        autoHide: false,
        height: 48,
        layout: {
          left: ["launcher", "workspaces", "taskrunner", "cloudsync", "agenttrigger", "windowcontrols"],
          center: ["dock"],
          right: ["tray", "systemmonitor", "clock", "quicksettings"]
        }
      }
    ],
    dock: {
      style: "nested",
      position: "top",
      iconSize: 36,
      magnify: false,
      bounce: false
    }
  }
};

/** The preset a new user gets (the Orion style's layout). */
export const DEFAULT_PRESET_ID = "orion";

/**
 * The presets as a chooser lists them (Settings > Dock & Panel), the default first, the
 * rest as declared above. name and description are translation keys. A new preset added to
 * OS_PRESETS appears in Settings with no Settings code.
 */
export function presetChoices(presets = OS_PRESETS) {
  return Object.entries(presets)
    .map(([id, preset]) => ({ id, name: preset.name || id, description: preset.description || "" }))
    .sort((a, b) => Number(b.id === DEFAULT_PRESET_ID) - Number(a.id === DEFAULT_PRESET_ID));
}

export function getEffectivePanelSettings(baseSettings, presetId) {
  let effective;
  if (!presetId || presetId === "custom" || !OS_PRESETS[presetId]) {
    effective = { ...baseSettings };
  } else {
    effective = { ...baseSettings, ...OS_PRESETS[presetId] };
  }

  // Ensure we always have a panels array
  if (!effective.panels || !Array.isArray(effective.panels)) {
    effective.panels = [
      {
        id: "default-panel",
        position: effective.position || "top",
        height: effective.height !== undefined ? effective.height : 48,
        autoHide: Boolean(effective.autoHide),
        layout: effective.layout || {
          left: ["launcher", "workspaces", "taskrunner", "cloudsync", "agenttrigger", "windowcontrols"],
          center: ["dock"],
          right: ["recordingindicator", "tray", "systemmonitor", "clock", "quicksettings"]
        }
      }
    ];
  }
  effective.presetMode = presetId;
  return effective;
}

export function getEffectivePanel(baseSettings, presetId, panelId = "default-panel") {
  const effective = getEffectivePanelSettings(baseSettings || {}, presetId);
  const panels = effective.panels || [];
  const panel = panels.find(item => item.id === panelId)
    || (panelId === "default-panel" ? panels[0] : null)
    || panels[0]
    || {};

  return {
    ...panel,
    presetMode: effective.presetMode,
    panelId: panel.id || panelId
  };
}

export function getEffectiveDockSettings(baseSettings, presetId) {
  if (!presetId || presetId === "custom" || !OS_PRESETS[presetId]) {
    return { ...baseSettings, style: "nested" };
  }
  return { ...baseSettings, ...OS_PRESETS[presetId].dock, style: "nested", presetMode: presetId };
}
