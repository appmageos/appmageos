/**
 * WebKit draws its own caps lock sign inside every password field. Where a page shows its own, this
 * rule takes WebKit's away, otherwise two signs stand side by side.
 *
 * WebKit sets `display` on its sign as an important inline style (TextFieldInputType.cpp), so
 * `display: none` from a page never wins. The picture and the room it takes can be changed.
 */
export const HIDE_WEBKIT_CAPS_LOCK_SIGN = `
  input[type="password"]::-webkit-caps-lock-indicator {
    content: none !important;
    visibility: hidden !important;
    width: 0 !important;
    max-width: 0 !important;
  }
`;
