// The Menu key and Shift+F10 open the right-click menu of what has the keyboard focus, in every window.
// WebKitGTK makes no `contextmenu` event from these keys with GTK 4 (WebKitWebViewBase.cpp has the call only inside
// `#if !USE(GTK4)`), so this makes one, at the focused element. A menu that listens for `contextmenu` needs nothing more for the keyboard.
//
// It comes last: a text field has EditMenu.js, and an app that handles the key itself calls preventDefault().
// A list that keeps the focus on itself and only marks its item says which element is meant: setMenuKeyTarget().
// Guideline: built-in-app-development-guidelines.md, "The menu key". Gate: scripts/check-edit-menu.mjs.
import { textFieldOf } from "./TextFieldKeys.js";

const FLAG = "__appmageMenuKey";
const INSET = 12, DOWN = 32;
const targets = new Map(); // element -> () => element | null

/**
 * The menu key pressed in `element` (or in a window where nothing has the focus) is for the element that `find`
 * answers, or for `element` itself when it answers null. Returns a function that takes this back.
 */
export function setMenuKeyTarget(element, find = () => null) {
  targets.set(element, find);
  return () => targets.delete(element);
}

export const isMenuKey = (event) => !event.ctrlKey && !event.altKey && !event.metaKey && (event.key === "ContextMenu" || (event.key === "F10" && Boolean(event.shiftKey)));

/** Where the menu opens: in the element's visible part, near its start and top, so the element stays readable. */
export function menuPoint(rect, width, height, rtl = false) {
  const left = Math.max(0, rect.left), right = Math.min(width, rect.right), top = Math.max(0, rect.top), bottom = Math.min(height, rect.bottom);
  const inset = Math.min(INSET, Math.max(0, right - left) / 2);
  return { x: Math.round(rtl ? right - inset : left + inset), y: Math.round(Math.min(top + DOWN, (top + Math.max(top, bottom)) / 2 + INSET, Math.max(top, bottom - 1))) };
}

/** Nothing has the focus: the window's own list or surface, unless something lies over it, such as a dialog that waits for an answer. */
function unfocused(win) {
  const own = [...targets.keys()].filter((list) => list.isConnected && list.getClientRects().length).at(-1);
  if (!own) return win.document.body;
  const element = targets.get(own)() ?? own, { x, y } = pointIn(element, win);
  return own.contains(win.document.elementFromPoint(x, y)) ? element : null;
}

function meant(event, win) {
  const doc = win.document, element = event.composedPath?.()[0] ?? event.target;
  if (!element?.closest || element === doc.documentElement || element === doc.body) return unfocused(win);
  for (let node = element; node; node = node.parentElement) if (targets.has(node)) return targets.get(node)() ?? element;
  return element;
}

const pointIn = (element, win) => menuPoint(element.getBoundingClientRect(), win.innerWidth, win.innerHeight, win.getComputedStyle(element).direction === "rtl");

/** Once for a page. */
export function installMenuKey(win) {
  if (win[FLAG]) return;
  win[FLAG] = true;
  win.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || !isMenuKey(event) || textFieldOf(event)) return;
    const element = meant(event, win);
    // `inert`: the window waits for the answer to a question. The mouse opens no menu there either.
    if (!element || element.closest("[inert]")) return;
    if (event.repeat) { event.preventDefault(); return; }
    const { x, y } = pointIn(element, win);
    const menu = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, view: win, button: 2, clientX: x, clientY: y, screenX: x, screenY: y });
    if (!element.dispatchEvent(menu)) event.preventDefault();
  });
}
