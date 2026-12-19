// The magnifier follows the text caret. With the magnifier on and following focus
// (accessibility.magnifierFollow = "focus"), the server tells every first-party surface to watch
// its caret ("a11y:caret-follow" {active}). While active, a surface reports where the caret is in
// an editable field ("a11y:caret" {rect, viewport}, CSS pixels in its own viewport) at most once
// per animation frame and only when it moved. The server adds the window's place from the
// compositor and sends the point to the appmage-a11y plugin as {center}. While inactive no DOM
// listener is attached: the only cost is one socket listener and one query per connection.
// Installed with the UI Controller (and AccessibleNames) on every first-party surface.
// Design: project/docs/architecture/design/ui/accessibility.md ("Text caret").

const TEXT_INPUTS = new Set(["text", "search", "url", "tel", "password", "email", ""]);

// What a hidden copy of a field needs to lay its text out exactly like the field does
// (the textarea-caret-position technique).
const MIRROR_PROPS = [
  "boxSizing", "width", "height", "overflowX", "overflowY",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontSizeAdjust", "lineHeight", "fontFamily",
  "textAlign", "textTransform", "textIndent", "letterSpacing", "wordSpacing", "tabSize", "direction",
];

/** The focused element, looking into open shadow roots. */
export function deepActiveElement(doc) {
  let el = doc?.activeElement || null;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/** True for a field the person types text into: a text-like input, a textarea, or editable content. */
export function isEditable(el) {
  if (!el || el.disabled || el.readOnly) return false;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName === "INPUT") return TEXT_INPUTS.has(String(el.type || "").toLowerCase());
  return Boolean(el.isContentEditable);
}

const plainRect = (r) => (r ? { x: r.left ?? r.x ?? 0, y: r.top ?? r.y ?? 0, width: r.width || 0, height: r.height || 0 } : null);
const isEmptyRect = (r) => !r || (!r.width && !r.height && !r.x && !r.y);

/** Where the caret is inside a text input or textarea, measured on a hidden copy; null when it cannot be measured. */
export function fieldCaretRect(el, win) {
  let position;
  try {
    position = el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd;
  } catch {
    return null; // a type without a text selection
  }
  if (!Number.isInteger(position)) return null;
  const doc = el.ownerDocument;
  const style = win.getComputedStyle(el);
  const isInput = el.tagName === "INPUT";
  const mirror = doc.createElement("div");
  const s = mirror.style;
  for (const prop of MIRROR_PROPS) s[prop] = style[prop];
  s.position = "absolute";
  s.visibility = "hidden";
  s.top = "0";
  s.left = "-9999px";
  s.whiteSpace = isInput ? "pre" : "pre-wrap";
  s.overflowWrap = isInput ? "normal" : "break-word";
  if (isInput) s.overflow = "hidden";
  // A password field shows dots; lay out dots, never the secret.
  const value = el.type === "password" ? "•".repeat(String(el.value || "").length) : String(el.value || "");
  mirror.textContent = value.slice(0, position);
  const marker = doc.createElement("span");
  marker.textContent = value.slice(position) || ".";
  mirror.appendChild(marker);
  doc.body.appendChild(mirror);
  try {
    const box = el.getBoundingClientRect();
    const border = (side) => parseFloat(style[`border${side}Width`]) || 0;
    const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2 || marker.offsetHeight || 16;
    const x = box.left + marker.offsetLeft + border("Left") - (el.scrollLeft || 0);
    const y = box.top + marker.offsetTop + border("Top") - (el.scrollTop || 0);
    // Keep the caret inside the field (a long line scrolled out of view).
    const cx = Math.min(Math.max(x, box.left), box.left + box.width);
    const cy = Math.min(Math.max(y, box.top), Math.max(box.top, box.top + box.height - lineHeight));
    return { x: cx, y: cy, width: 1, height: Math.min(lineHeight, box.height || lineHeight) };
  } finally {
    mirror.remove();
  }
}

/** Where the caret is in editable content (a collapsed selection's rectangle), or null. */
export function selectionCaretRect(doc) {
  const sel = doc.getSelection?.();
  if (!sel?.rangeCount || !sel.focusNode) return null;
  const range = doc.createRange();
  try {
    range.setStart(sel.focusNode, sel.focusOffset);
    range.collapse(true);
  } catch {
    return null;
  }
  const rects = range.getClientRects?.() || [];
  const rect = plainRect(rects.length ? rects[rects.length - 1] : range.getBoundingClientRect());
  if (!isEmptyRect(rect)) return rect;
  // An empty line has no caret box: its own element's top-left stands in.
  const node = sel.focusNode.nodeType === 1 ? sel.focusNode : sel.focusNode.parentElement;
  const box = plainRect(node?.getBoundingClientRect?.());
  return isEmptyRect(box) ? null : { x: box.x, y: box.y, width: 1, height: Math.min(box.height, 24) || 16 };
}

/**
 * The caret's rectangle in the visual viewport (CSS pixels), or null when no editable field of this
 * page has the keyboard. Falls back to the field's own rectangle when the caret cannot be measured.
 */
export function caretRect(win) {
  const doc = win.document;
  if (!doc?.hasFocus?.()) return null;
  const el = deepActiveElement(doc);
  if (!isEditable(el)) return null;
  let rect = null;
  try {
    rect = el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? fieldCaretRect(el, win) : selectionCaretRect(doc);
  } catch {
    rect = null;
  }
  if (isEmptyRect(rect)) rect = plainRect(el.getBoundingClientRect());
  if (isEmptyRect(rect)) return null;
  // Pinch zoom: client rectangles are in the layout viewport; the window shows the visual one.
  const vv = win.visualViewport;
  const scale = Number(vv?.scale) > 0 ? Number(vv.scale) : 1;
  const ox = Number(vv?.offsetLeft) || 0;
  const oy = Number(vv?.offsetTop) || 0;
  return { x: (rect.x - ox) * scale, y: (rect.y - oy) * scale, width: rect.width * scale, height: rect.height * scale };
}

/**
 * Calls measure() at most once per animation frame after schedule(), and send() only when the
 * rounded rectangle differs from the last one sent. reset() forgets the last one.
 */
export function createCaretSender({ win, measure, send }) {
  let frame = 0;
  let last = "";
  const flush = () => {
    frame = 0;
    const rect = measure();
    if (!rect) return;
    const rounded = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    const key = `${rounded.x},${rounded.y},${rounded.width},${rounded.height}`;
    if (key === last) return;
    last = key;
    send(rounded);
  };
  return {
    schedule() {
      if (!frame) frame = win.requestAnimationFrame(flush);
    },
    cancel() {
      if (frame) win.cancelAnimationFrame(frame);
      frame = 0;
    },
    reset() {
      last = "";
    },
    get pending() {
      return Boolean(frame);
    },
  };
}

const EVENTS = ["selectionchange", "input"];
// Focus is a fresh report even when the caret did not move: the compositor centres a window that
// gets keyboard focus (or the pointer moved the view meanwhile), so on returning to a field the
// caret must be sent again ("refocus"), not dropped as unchanged (found live 2026-12-07).
const FOCUS_EVENTS = ["focusin"];

/** Watches the caret only while the server says the magnifier follows it. */
export class CaretFollow {
  constructor(win, emit) {
    this.win = win;
    this.active = false;
    this.sender = createCaretSender({
      win,
      measure: () => caretRect(win),
      send: (rect) => {
        const payload = { rect, viewport: { width: win.innerWidth, height: win.innerHeight } };
        if (this.refocus) payload.refocus = true;
        this.refocus = false;
        emit(payload);
      },
    });
    this.refocus = false;
    this.onChange = () => this.sender.schedule();
    this.onFocus = () => {
      this.refocus = true;
      this.sender.reset();
      this.sender.schedule();
    };
  }

  get log() {
    return this._log || (this._log = this.win.Logger ? new this.win.Logger("CaretFollow") : null);
  }

  setActive(active) {
    const next = Boolean(active);
    if (next === this.active) return;
    this.active = next;
    const doc = this.win.document;
    if (next) {
      for (const name of EVENTS) doc.addEventListener(name, this.onChange, true);
      for (const name of FOCUS_EVENTS) doc.addEventListener(name, this.onFocus, true);
      // The window getting the keyboard back (Alt+Tab, a click on it).
      this.win.addEventListener?.("focus", this.onFocus);
      // A scrolled field or page moves the caret without a selection change.
      doc.addEventListener("scroll", this.onChange, { capture: true, passive: true });
      this.sender.reset();
      this.sender.schedule();
    } else {
      for (const name of EVENTS) doc.removeEventListener(name, this.onChange, true);
      for (const name of FOCUS_EVENTS) doc.removeEventListener(name, this.onFocus, true);
      this.win.removeEventListener?.("focus", this.onFocus);
      this.refocus = false;
      doc.removeEventListener("scroll", this.onChange, { capture: true });
      this.sender.cancel();
    }
    this.log?.debug?.(`Caret following ${next ? "on" : "off"}`);
  }
}

export function installCaretFollow(appClient, win = typeof window !== "undefined" ? window : null) {
  if (!win?.document || win.__appmageCaretFollow) return win?.__appmageCaretFollow || null;
  const socket = appClient?.socket || appClient?.rpcClient?.socket;
  if (!socket?.on || !socket.emit) return null;
  const follow = new CaretFollow(win, (payload) => socket.emit("a11y:caret", payload));
  socket.on("a11y:caret-follow", (state) => follow.setActive(Boolean(state?.active)));
  // The server answers only while caret following is on, so this costs one message per connection.
  const ask = () => socket.emit("a11y:caret-follow:query");
  socket.on("connect", ask);
  socket.on("disconnect", () => follow.setActive(false));
  if (socket.connected) ask();
  win.__appmageCaretFollow = follow;
  return follow;
}
