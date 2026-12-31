const EDGE = 8;
let closeOpen = null; // one menu is open at a time

/** How far a box ({ left, right }) has to move sideways to lie within another, and never past its left edge. */
export function shiftInto(box, room) {
  const over = Math.min(0, room.right - EDGE - box.right);
  return box.left + over < room.left + EDGE ? room.left + EDGE - box.left : over;
}

/** The part of the window where the menu can be seen: the composer and every pane around it cut off what goes past their edge. */
function roomFor(menu) {
  const room = { left: 0, right: globalThis.document?.documentElement?.clientWidth ?? Infinity }, around = [menu.closest(".mail-composer-window")];
  for (let pane = menu.parentElement; pane; pane = pane.parentElement) if (getComputedStyle(pane).overflowX !== "visible") around.push(pane);
  for (const pane of around) {
    const box = pane?.getBoundingClientRect();
    if (box) { room.left = Math.max(room.left, box.left); room.right = Math.min(room.right, box.right); }
  }
  return room;
}

/** Moves an open menu sideways until it can be seen whole. For every menu of Mail that opens under or above its button. */
export function keepInside(menu) {
  menu.style.translate = "";
  const box = menu.getBoundingClientRect?.();
  if (!box) return;
  const by = shiftInto(box, roomFor(menu));
  if (by) menu.style.translate = `${by}px`;
}

/**
 * The menu of a button in the composer: it opens above it and closes by a choice, Escape or a click elsewhere.
 * @param {() => string | Promise<string>} html draws it when it opens
 * @param {(element: object) => void} choose gets the pressed element that has a data-choose attribute
 * @param {() => void} [opened] for what the menu holds besides its choices
 */
export function bindComposerMenu(button, menu, { html, choose, opened = null }) {
  if (!button || !menu) return null;
  const close = () => { menu.style.display = "none"; button.setAttribute("aria-expanded", "false"); document.removeEventListener("click", close); if (closeOpen === close) closeOpen = null; };
  button.setAttribute("aria-haspopup", "menu"); button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (menu.style.display !== "none") return close();
    menu.innerHTML = await html(); // html-ok: the menus of sendLater.js and templates.js, whose values are escaped there
    closeOpen?.(); closeOpen = close;
    menu.style.display = "flex"; keepInside(menu); button.setAttribute("aria-expanded", "true");
    document.addEventListener("click", close);
    opened?.();
    menu.querySelector(".menu-item")?.focus();
    return undefined;
  });
  menu.addEventListener("click", (event) => {
    event.stopPropagation();
    const pressed = event.target?.closest?.("[data-choose]");
    if (pressed) { close(); choose(pressed); }
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); button.focus(); return; }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key], items = step ? [...menu.querySelectorAll(".menu-item")] : [], at = items.indexOf(document.activeElement);
    if (at < 0) return; // in a field of the menu the arrows are the field's
    event.preventDefault(); event.stopPropagation();
    items[(at + step + items.length) % items.length].focus();
  });
  return { close };
}
