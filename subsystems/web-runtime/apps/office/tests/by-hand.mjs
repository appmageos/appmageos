// What a person does with the keyboard and the mouse, as code for the page. Used by the live script on a running system
// (tests/live/everyday.live.mjs) and tried in the real editors by tests/browser/editors/by-hand.mjs.

/** `here`: the document on screen. The other tabs are in the page too, but take no room in it. */
export const HERE = 'const here = [...document.querySelectorAll(".oof-tab-container")].find(item => item.getClientRects().length); if (!here) throw new Error("No document is on screen"); const pause = ms => new Promise(resolve => setTimeout(resolve, ms)); ';
const INSERT = text => `if (!document.execCommand("insertText", false, ${JSON.stringify(text)})) throw new Error("The text was not taken");`;

/** `office`: Office's root component, in the window of the system or on the page that tries the editors alone. */
const OFFICE = 'const office = [...app.layoutEngine?.layers?.values() || []].map(layer => layer.components?.get("office-app")?.instance).find(Boolean) || app; ';
/** The field the words of the document on screen are typed into. The editor keeps it outside the page it draws. */
const WORDS = `${OFFICE}const area = office.openEdits.view.dom; `;

/** Typing at the end of the text document, by the browser's own way for typed text. */
export const TYPE_AT_END = text => `${HERE}${WORDS}area.focus(); const caret = getSelection(); caret.selectAllChildren(area.lastElementChild); caret.collapseToEnd(); await pause(200); ${INSERT(text)} return true;`;
/** All words of the text document chosen. */
export const CHOOSE_ALL = `${HERE}${WORDS}area.focus(); document.execCommand("selectAll"); await pause(200); return true;`;
/** Typing into a field, in place of what is there. */
export const TYPE_INTO = (selector, text) => `const field = document.querySelector(${JSON.stringify(selector)}); field.focus(); field.select(); ${INSERT(text)} return field.value;`;
/** A formula or value typed into the bar above the cells, and Enter. */
export const FILL_CELL = text => `${HERE}const bar = here.querySelector(".srb-formula-input"); bar.focus(); bar.value = ${JSON.stringify(text)}; bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); return true;`;
/** A button of the ribbon, by its picture; TAB: the ribbon's tab it is on, counted from 0. */
export const PRESS = (icon, tab = null) => `${HERE}${tab === null ? "" : `here.querySelectorAll(".orb-tab-btn")[${tab}].click(); await pause(100); `}const button = [...here.querySelectorAll("button")].find(item => item.querySelector(".${icon}")); if (!button || button.disabled) throw new Error("The button ${icon} can't be pressed"); button.click(); return true;`;
/** The marker, dragged over the second line of a page of smallPdf. A pointer made by a script can't be captured, so capturing is left out. */
export const MARK_SECOND_LINE = `${HERE}
  const press = () => [...here.querySelectorAll("button")].find(item => item.querySelector(".bi-highlighter")).click();
  press(); await pause(300);
  const page = here.querySelector(".oof-pdf-page-container"), layer = [...page.querySelectorAll("canvas")].at(-1), box = page.getBoundingClientRect();
  layer.setPointerCapture = () => {};
  const move = (type, x, y) => layer.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, isPrimary: true, clientX: box.left + x / 595 * box.width, clientY: box.top + y / 842 * box.height }));
  move("pointerdown", 74, 140); await pause(500); move("pointermove", 150, 140); move("pointermove", 230, 140); move("pointerup", 230, 140);
  await pause(300); press(); return true;`;
