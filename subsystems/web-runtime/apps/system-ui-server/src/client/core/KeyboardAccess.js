/**
 * Keyboard use of an app's own dialogs, cards, rows and menus.
 *
 * `holdModal` keeps the keyboard inside an open dialog: Tab goes round in it, Escape closes it, and when it is gone the focus
 * goes back to where it was. `pressKeys` makes elements that only had a click handler reachable: Tab stops at them, Enter and
 * Space press them, arrows move in an open menu and Escape closes it.
 */
import { fieldOwnsKey } from "./TextFieldKeys.js";

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])";
const open = [];

export const isShown = (el) => (typeof el.getClientRects === "function" ? el.getClientRects().length > 0 : true);
const stops = (root) => [...root.querySelectorAll(FOCUSABLE)].filter(isShown);
/** What a redraw replaces an element with: the same kind of element with the same words. */
const signature = (el) => `${el.tagName}|${el.classList?.[0] || ""}|${JSON.stringify({ ...el.dataset })}|${(el.textContent || "").trim()}`;

/**
 * Hold the keyboard in the dialog ROOT until it is removed. `close` is what Escape does; while `busy()` is true it does
 * nothing. `focus` is the element to start at (default: the first field, else the first button). Returns the release function;
 * `root.remove()` releases too.
 */
export function holdModal(root, { close = () => root.remove(), busy = () => false, focus = null } = {}) {
  const doc = root.ownerDocument || globalThis.document;
  const before = doc?.activeElement;
  if (!doc?.addEventListener) return () => {};
  const keydown = (event) => {
    // Only the topmost dialog acts; a native <dialog> over it has its own keys.
    if (open.at(-1) !== root || event.defaultPrevented || fieldOwnsKey(event) || doc.querySelector("dialog[open]")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy()) close();
      return;
    }
    if (event.key !== "Tab") return;
    const all = stops(root);
    if (!all.length) { event.preventDefault(); return; }
    const inside = root.contains(doc.activeElement), edge = event.shiftKey ? all[0] : all.at(-1);
    if (inside && doc.activeElement !== edge) return;
    event.preventDefault();
    (event.shiftKey ? all.at(-1) : all[0]).focus();
  };
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    open.splice(open.indexOf(root), 1);
    doc.removeEventListener("keydown", keydown, true);
    if (before?.isConnected && (!doc.activeElement || doc.activeElement === doc.body)) before.focus?.();
  };
  const remove = root.remove.bind(root);
  root.remove = () => { remove(); release(); };
  open.push(root);
  doc.addEventListener("keydown", keydown, true);
  queueMicrotask(() => {
    if (!held || root.contains(doc.activeElement)) return;
    const all = stops(root);
    (focus || all.find(el => /^(INPUT|SELECT|TEXTAREA)$/u.test(el.tagName)) || all.find(el => !el.matches?.(".close, [data-action='close']")) || all[0])?.focus();
  });
  return release;
}

/**
 * Keyboard for everything under ROOT that matches PRESS and has only a click handler, also what is drawn later. MENUS matches
 * the app's pop-up menus; a menu closes on a click elsewhere, which is what Escape does. Returns the stop function.
 */
export function pressKeys(root, { press, menus = null }) {
  const doc = root?.ownerDocument || root;
  if (!doc?.addEventListener) return () => {};
  const label = (el) => {
    if (!el.matches?.(press) || el.hasAttribute("tabindex")) return;
    el.setAttribute("tabindex", "0");
    if (el.hasAttribute("role") || el.querySelector("button, a[href]")) return;   // a control inside a button is not announced
    el.setAttribute("role", menus && el.closest(menus) ? "menuitem" : "button");
  };
  const labelAll = (node) => { if (node.nodeType && node.nodeType !== 1) return; label(node); node.querySelectorAll?.(press).forEach(label); };
  labelAll(root);
  const openMenu = () => (menus ? [...doc.querySelectorAll(menus)].find(isShown) : null);
  let opener = null;
  const keydown = (event) => {
    if (event.defaultPrevented || fieldOwnsKey(event) || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target, menu = openMenu();
    if (menu && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const back = opener;
      doc.body.dispatchEvent(new (globalThis.PointerEvent || globalThis.Event)("pointerdown", { bubbles: true }));
      doc.body.click();
      if (back?.isConnected) back.focus();
      return;
    }
    if (menu?.contains(target) && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const all = stops(menu), at = all.indexOf(target);
      event.preventDefault();
      (event.key === "Home" ? all[0] : event.key === "End" ? all.at(-1) : all[(at + (event.key === "ArrowDown" ? 1 : -1) + all.length) % all.length])?.focus();
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && target.matches?.(press) && !/^(BUTTON|A|INPUT|SELECT|TEXTAREA|SUMMARY)$/u.test(target.tagName)) {
      event.preventDefault();
      target.click();
    }
  };
  // A press by keyboard (no pointer: detail 0) that opens a menu goes into it; one that redraws the place it was pressed
  // finds the same element again.
  const click = (event) => {
    if (event.detail !== 0 || !event.target.closest) return;
    const pressed = event.target.closest(`button, a, ${press}`);
    if (!pressed) return;
    const was = signature(pressed), inMenu = menus && pressed.closest(menus);
    setTimeout(() => {
      const menu = openMenu(), active = doc.activeElement;
      if (menu && !menu.contains(active)) { opener = pressed; stops(menu)[0]?.focus(); return; }
      if (inMenu || pressed.isConnected || (active && active !== doc.body)) return;
      const again = [...doc.querySelectorAll(pressed.tagName)].find(el => signature(el) === was);
      if (again) { label(again); again.focus(); }
    }, 0);
  };
  doc.addEventListener("keydown", keydown);
  doc.addEventListener("click", click, true);
  const observer = typeof globalThis.MutationObserver === "function" ? new MutationObserver(changes => { for (const change of changes) change.addedNodes.forEach(labelAll); }) : null;
  observer?.observe(root === doc ? doc.body : root, { childList: true, subtree: true });
  return () => { observer?.disconnect(); doc.removeEventListener("keydown", keydown); doc.removeEventListener("click", click, true); };
}
