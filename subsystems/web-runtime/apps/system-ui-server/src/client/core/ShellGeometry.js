export function placeEdgeMenu({ x = 0, y = 0, width, height, viewportWidth, viewportHeight, edge, gap = 10 }) {
  let left = Number(x) || 0;
  let top = Number(y) || 0;
  // The overlay layer surface is already laid out inside the panel's exclusive
  // zone. Adding panel thickness here offsets the menu twice after the panel
  // and overlay windows were consolidated.
  if (edge === "top") top = gap;
  if (edge === "bottom") top = viewportHeight - height - gap;
  if (edge === "left") left = gap;
  if (edge === "right") left = viewportWidth - width - gap;

  return {
    x: Math.max(gap, Math.min(left, viewportWidth - width - gap)),
    y: Math.max(gap, Math.min(top, viewportHeight - height - gap))
  };
}
