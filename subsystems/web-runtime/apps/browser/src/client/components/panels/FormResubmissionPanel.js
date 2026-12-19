/**
 * "Confirm form resubmission" bubble, anchored to the omnibox security badge
 * like the saved-login bubbles (same card, caret and motion).
 *
 * A browser-owned prompt: page text is never used for the buttons or the
 * warning, and only the destination origin is shown, never the full URL or
 * the form data. Cancel is the default (focused on open, so Enter cancels);
 * Escape cancels; Tab stays inside the bubble. Resubmit needs a trusted click.
 */
const ALERT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M12 8v4M12 15.5v.01"/></svg>';
let sequence = 0;

/** Scheme://host[:port] only; anything that does not parse shows nothing. */
export const destinationOrigin = value => {
  try {
    const url = new URL(String(value || ""));
    return url.origin && url.origin !== "null" ? url.origin : url.protocol.replace(/:$/, "");
  } catch { return ""; }
};

export class FormResubmissionPanel {
  constructor(host) { this.host = host; }

  render({ origin }) {
    const { host } = this;
    const id = "obtp-resubmit-" + (++sequence);
    const site = destinationOrigin(origin);
    let answered = false;
    const answer = action => {
      if (answered) return;
      answered = true;
      host.finish(action);
    };

    const card = host.el("section", "obtp-login obtp-resubmit");
    card.setAttribute("role", "alertdialog");
    card.setAttribute("aria-modal", "false");
    card.setAttribute("tabindex", "-1");
    card.setAttribute("aria-labelledby", id + "-title");

    const header = host.el("header", "obtp-login-head");
    const tile = host.el("span", "obtp-login-tile obtp-login-tile-warn");
    tile.setAttribute("aria-hidden", "true");
    tile.innerHTML = ALERT;
    const heading = host.el("div", "obtp-login-heading");
    const title = host.el("h2", "obtp-title obtp-login-title", host.t("Confirm form resubmission"));
    title.setAttribute("id", id + "-title");
    heading.append(title);
    const described = [];
    if (site) {
      const where = host.el("bdi", "obtp-login-origin obtp-resubmit-origin", site);
      where.setAttribute("id", id + "-origin");
      where.setAttribute("dir", "ltr");
      where.setAttribute("title", site);
      described.push(id + "-origin");
      heading.append(where);
    }
    header.append(tile, heading);

    const warning = host.el("p", "obtp-login-note obtp-resubmit-note",
      host.t("The form will be sent again. This can repeat an action, such as a payment or a message."));
    warning.setAttribute("id", id + "-note");
    described.push(id + "-note");
    card.setAttribute("aria-describedby", described.join(" "));

    const actions = host.el("footer", "obtp-actions obtp-login-actions");
    const end = host.el("div", "obtp-login-actions-end obtp-resubmit-actions");
    const button = (label, action, variant) => {
      const control = host.el("button", "obtp-btn obtp-btn-" + variant, label);
      control.type = "button";
      control.setAttribute("data-resubmit-action", action);
      control.addEventListener("click", event => {
        if (!event?.isTrusted) return;
        answer(action);
      });
      return control;
    };
    // DOM order keeps the default first for focus; CSS puts it at the inline end.
    const cancel = button(host.t("Cancel"), "cancel", "primary");
    cancel.setAttribute("autofocus", "");
    const resubmit = button(host.t("Resubmit"), "resubmit", "secondary");
    end.append(cancel, resubmit);
    actions.append(end);
    card.append(header, warning, actions);

    card.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault?.();
        event.stopPropagation?.();
        return answer("cancel");
      }
      // Enter anywhere but on a button cancels; on a button it activates that button.
      if (event.key === "Enter" && event.target?.tagName !== "BUTTON") {
        event.preventDefault?.();
        return answer("cancel");
      }
      if (event.key !== "Tab") return;
      event.preventDefault?.();
      const order = [resubmit, cancel];
      const active = card.ownerDocument?.activeElement;
      const at = order.indexOf(active);
      const next = at < 0 ? cancel : order[(at + (event.shiftKey ? order.length - 1 : 1)) % order.length];
      next.focus?.();
    });

    host.container.append(card);
    (globalThis.requestAnimationFrame || setTimeout)(() => {
      if (card.isConnected) cancel.focus?.({ preventScroll: true });
    });
  }
}
