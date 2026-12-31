/**
 * Where the notifications go while a panel popup is open where they usually show: beside it, so neither covers the
 * other. All boxes are { left, top, width, height } in the page's pixels. Returns { left } or { right } for the
 * notifications' column, or null when it can stay where it is (also when neither side has room, as on a phone).
 */
export function besideSurface({ surface, toasts, view, gap = 12, margin = 8 }) {
  const height = Math.max(toasts.height, 160); // an empty column has no height yet
  const top = toasts.fromBottom ? view.height - margin - height : toasts.top;
  const apart = surface.left >= toasts.left + toasts.width || surface.left + surface.width <= toasts.left
    || surface.top >= top + height || surface.top + surface.height <= top;
  if (apart) return null;
  const left = surface.left, right = view.width - surface.left - surface.width;
  const needed = toasts.width + gap + margin;
  if (Math.max(left, right) < needed) return null;
  return left >= right ? { right: view.width - surface.left + gap } : { left: surface.left + surface.width + gap };
}
