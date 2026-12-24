const STATUS_APPLETS = ["tray", "quicksettings", "clock"];

/** Whether an applet marks the status area of a panel, where the system's own signs go (withSystemApplets). */
export const isStatusApplet = (id) => STATUS_APPLETS.includes(id);

export const hasStatusArea = (layout) => ["left", "center", "right"].some((section) => (layout?.[section] || []).some(isStatusApplet));
