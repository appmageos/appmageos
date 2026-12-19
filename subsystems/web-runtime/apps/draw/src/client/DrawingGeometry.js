// Selection is document-local; IDs survive save/reload and undo/redo.
export function elementBounds(element) {
  if (element.type === "rect") return { x: Math.min(element.x, element.x + element.w), y: Math.min(element.y, element.y + element.h), w: Math.abs(element.w), h: Math.abs(element.h) };
  if (element.type === "circle") return { x: element.x - element.r, y: element.y - element.r, w: element.r * 2, h: element.r * 2 };
  if (element.type === "text") return { x: element.x, y: element.y - (element.size || 16), w: String(element.text || "").length * (element.size || 16) * 0.65, h: element.size || 16 };
  const points = element.points || [1, 2, 3].filter(i => Number.isFinite(element[`x${i}`]) && Number.isFinite(element[`y${i}`])).map(i => ({ x: element[`x${i}`], y: element[`y${i}`] }));
  if (!points.length) return null;
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

export function hitElement(elements, point, tolerance = 6) {
  return [...elements].reverse().find(element => {
    if (element.type === "eraser") return false;
    const box = elementBounds(element);
    return box && point.x >= box.x - tolerance && point.x <= box.x + box.w + tolerance
      && point.y >= box.y - tolerance && point.y <= box.y + box.h + tolerance;
  })?.id ?? null;
}
