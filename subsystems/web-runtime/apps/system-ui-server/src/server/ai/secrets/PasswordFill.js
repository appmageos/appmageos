// PasswordFill -- types a saved password into a web page's password field for the Assistant
//, without the value ever reaching the model, a tool result, a log or the history.
// The server resolves the value (AgentSecrets.fillValue: only on the site it was saved for) and
// runs the fixed script below in the tab; the script only ever reports how many fields it
// filled and their labels.
// page-names: document location getComputedStyle HTMLInputElement

/**
 * Runs inside the page. Self-contained: serialized with toString() and called with one JSON
 * argument. Fills only real password fields, and only while the page is still on the exact approved origin.
 */
export function fillPasswordScript(args) {
  if (!args.origin || location.origin !== args.origin) return { ok: false, code: "NAVIGATED", error: "The page moved to another site; nothing was filled." };
  const clean = (text) => String(text || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const labelOf = (el) => clean(el.getAttribute("aria-label") || (el.labels && el.labels[0] && el.labels[0].innerText)
    || el.getAttribute("placeholder") || el.getAttribute("name") || "password");
  const visible = (el) => {
    if (!el || el.closest("[aria-hidden=true], [hidden]")) return false;
    const box = el.getBoundingClientRect();
    if (!box.width && !box.height) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  };
  // A password field: type=password, a password autocomplete hint, or one a page's "show
  // password" toggle turned into text after browser.page.read marked it (and named like one).
  const isPassword = (el) => {
    if (!el || el.tagName !== "INPUT" || el.disabled || el.readOnly) return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    const auto = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (type === "password" || /(^|\s)(new|current)-password(\s|$)/.test(auto)) return true;
    return el.getAttribute("data-appmage-secret") === "1" && /pass(word|wd|phrase)?/i.test([el.getAttribute("name"), el.getAttribute("id"), labelOf(el)].join(" "));
  };
  const roots = [document];
  for (const root of roots) {
    for (const node of root.querySelectorAll("*")) if (node.shadowRoot) roots.push(node.shadowRoot);
  }
  const inputs = roots.flatMap(root => [...root.querySelectorAll("input")]).filter(el => el.tagName === "INPUT" && visible(el));
  const fields = inputs.filter(isPassword);
  const rootOf = el => el.getRootNode?.() || document;
  const group = el => {
    if (el.form) return el.form;
    let parent = el.parentElement || el.getRootNode?.();
    while (parent && parent !== document && parent !== document.body && parent !== document.documentElement) {
      const controls = [...parent.querySelectorAll('input,button,[role="button"]')];
      if (controls.some(node => node.tagName === "BUTTON" || node.type === "submit") ||
          controls.filter(node => node.tagName === "INPUT" && visible(node)).length > 1) return parent;
      parent = parent.parentElement || parent.parentNode;
    }
    return el.parentElement || rootOf(el);
  };
  const textInputs = inputs.filter(el => /^(?:text|email|tel|)$/iu.test(el.getAttribute("type") || "") &&
    !el.getAttribute("data-appmage-secret") && !/one-time-code|cc-|password/iu.test(el.getAttribute("autocomplete") || ""));
  const unrelated = el => /search|newsletter|account[-_ ]?(number|no)/iu.test([el.getAttribute("name"), el.getAttribute("id"), labelOf(el)].join(" "));
  const identity = el => !unrelated(el) && (/\b(?:username|email)\b/iu.test(el.getAttribute("autocomplete") || "") ||
    /user|login|e[-_ ]?mail|account/iu.test([el.getAttribute("name"), el.getAttribute("id"), labelOf(el)].join(" ")));
  const continuation = el => [...group(el).querySelectorAll('button,input[type="submit"],[role="button"]')].some(button =>
    /^(?:next|continue|sign in|log in)$/iu.test(clean(button.innerText || button.value)) && visible(button));
  const sameOrigin = el => !el.form?.action || new URL(el.form.action, location.href).origin === args.origin;
  const setUser = el => {
    if (!sameOrigin(el) || location.origin !== args.origin) return false;
    if (el.value === args.username) return true;
    if (el.value || el.disabled || el.readOnly) return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, args.username);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value === args.username && location.origin === args.origin && sameOrigin(el);
  };
  if (args.usernameStep) {
    if (fields.length) return { ok: true, passwordStep: true };
    const users = textInputs.filter(el => identity(el) && continuation(el) &&
      textInputs.filter(other => group(other) === group(el)).length === 1);
    if (!args.username || users.length !== 1) return { ok: false, code: "NO_UNIQUE_LOGIN_FIELD" };
    if (!setUser(users[0])) return { ok: false, code: "USERNAME_MISMATCH" };
    return { ok: true, usernameFilled: true };
  }
  let targets;
  if (args.ref) {
    const el = roots.map(root => root.querySelector?.(`[data-appmage-ref="${Number(args.ref)}"]`)).find(Boolean);
    if (!el) return { ok: false, code: "NOT_FOUND", error: `No element ${args.ref} on the page now; read the page again.` };
    if (!isPassword(el)) return { ok: false, code: "NOT_A_PASSWORD_FIELD", error: "That is not a password field; a password is only ever filled into one." };
    targets = [el];
  } else if (args.text) {
    const want = clean(args.text).toLowerCase();
    targets = fields.filter((el) => labelOf(el).toLowerCase().includes(want));
    if (!targets.length) return { ok: false, code: "NOT_FOUND", error: `No password field labelled "${args.text}".`, fields: fields.map(labelOf) };
  } else {
    // Unnamed: a login page's one field, or a sign-up page's password and its confirmation.
    if (!fields.length) return { ok: false, code: "NO_PASSWORD_FIELD", error: "There is no password field on the page now." };
    if (fields.length > 2) return { ok: false, code: "AMBIGUOUS", error: "Several password fields; say which (its label, or a ref from browser.page.read).", fields: fields.map(labelOf) };
    targets = fields;
  }
  let user = null;
  const password = targets[0];
  if (args.username && fields.length === 1 && targets.length === 1 &&
      !/new-password/iu.test(password.getAttribute("autocomplete") || "")) {
    if (!sameOrigin(password)) return { ok: false, code: "FORM_ORIGIN" };
    const nearby = textInputs.filter(el => !unrelated(el) && group(el) === group(password));
    const users = nearby.filter(identity);
    if (users.length > 1 || (!users.length && nearby.length > 1)) return { ok: false, code: "AMBIGUOUS_USERNAME" };
    user = users[0] || nearby[0];
    if (user && !setUser(user)) return { ok: false, code: "USERNAME_MISMATCH" };
  }
  for (const el of targets) {
    if (el.form?.action && new URL(el.form.action, location.href).origin !== args.origin) return { ok: false, code: "FORM_ORIGIN" };
    el.focus();
    if (user && (user.isConnected === false || group(user) !== group(el) || user.value !== args.username ||
        !sameOrigin(user) || !sameOrigin(el))) return { ok: false, code: "USERNAME_MISMATCH" };
    if (location.origin !== args.origin || !visible(el) || !isPassword(el) || el.isConnected === false) return { ok: false, code: "NAVIGATED" };
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, args.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.setAttribute("data-appmage-secret", "1");
  }
  return { ok: true, ...(user ? { usernameFilled: true } : {}), filled: targets.length, fields: targets.map(labelOf) };
}

/** The script text for one fill; it carries the value, so it is never logged or returned. */
export function fillPasswordSource({ value, origin, username = null, usernameStep = false, ref = null, text = null }) {
  return `(${fillPasswordScript.toString()})(${JSON.stringify({ value, origin, username, usernameStep, ref, text })})`;
}
