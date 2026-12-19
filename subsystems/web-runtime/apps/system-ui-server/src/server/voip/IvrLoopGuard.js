// The phone-menu loop guard (Assistant phone calls design §4.1 step 7): the same menu heard a
// third time ends the call as not-achieved ("menu loop") instead of pressing keys forever.
const words = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/u).filter(Boolean);
const MENU = /\b(press|say)\b/iu;

function similar(a, b) {
  const x = new Set(a); const y = new Set(b);
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.max(1, Math.min(x.size, y.size)); // overlap: a menu with "sorry" in front is the same menu
}

export class IvrLoopGuard {
  constructor({ maxPasses = 3, threshold = 0.85 } = {}) {
    this.maxPasses = maxPasses;
    this.threshold = threshold;
    this.menus = []; // [{words, passes}]
  }

  /** Note what the line said; returns {menu, passes, loop}. Only menu prompts count. */
  hear(text) {
    if (!MENU.test(String(text || ""))) return { menu: false, passes: 0, loop: false };
    const heard = words(text);
    let menu = this.menus.find((m) => similar(m.words, heard) >= this.threshold);
    if (!menu) this.menus.push(menu = { words: heard, passes: 0 });
    menu.passes += 1;
    return { menu: true, passes: menu.passes, loop: menu.passes >= this.maxPasses };
  }
}
