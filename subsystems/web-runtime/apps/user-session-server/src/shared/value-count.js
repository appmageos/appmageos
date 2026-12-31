/** Does VALUE hold more than MOST lists, objects and single values, at any depth? Stops counting as soon as it knows. */
export function tooManyValues(value, most) {
  const open = [value];
  let count = 1;
  while (open.length) {
    const next = open.pop();
    if (next === null || typeof next !== "object") continue;
    const inside = Array.isArray(next) ? next : Object.values(next);
    count += inside.length;
    if (count > most) return true;
    for (const one of inside) if (one !== null && typeof one === "object") open.push(one);
  }
  return false;
}
