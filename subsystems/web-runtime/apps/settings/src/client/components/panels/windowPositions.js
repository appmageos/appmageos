// The nine places a mini window can sit; matches system-ui-server's desktop/anchors.js.
export const WINDOW_POSITIONS = [
  ["top-left", "Top left"], ["top-center", "Top center"], ["top-right", "Top right"],
  ["middle-left", "Middle left"], ["center", "Center"], ["middle-right", "Middle right"],
  ["bottom-left", "Bottom left"], ["bottom-center", "Bottom center"], ["bottom-right", "Bottom right"],
];

export function positionOptions(selected, t = (k) => k) {
  return WINDOW_POSITIONS.map(([value, label]) => `<option value="${value}"${value === selected ? " selected" : ""}>${t(label)}</option>`).join("");
}
