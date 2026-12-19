/** Renders the HTTP Basic/Digest auth prompt. */
export class AuthPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;

    // Header with lock icon
    const header = host.el("div", "obtp-title");
    header.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg> <span>${host.t("Sign in")}</span>`;
    host.container.append(header);

    // Realm / host badge
    const realmText = `${props.host || ""}${props.realm ? " · " + props.realm : ""}`;
    if (realmText) {
      const realmEl = host.el("div", "obtp-row-hint", realmText);
      realmEl.style.marginBlockEnd = "10px";
      host.container.append(realmEl);
    }

    // Error banner on retry
    if (props.isRetry) {
      const errorBanner = host.el("div");
      errorBanner.style.background = "rgba(239, 68, 68, 0.15)";
      errorBanner.style.border = "var(--os-border-width, 1px) solid var(--bs-danger, #ef4444)";
      errorBanner.style.borderRadius = "var(--os-radius-sm, 8px)";
      errorBanner.style.color = "var(--bs-danger, #ef4444)";
      errorBanner.style.fontSize = "var(--os-text-xs, 12px)";
      errorBanner.style.padding = "6px 10px";
      errorBanner.style.marginBlockEnd = "10px";
      errorBanner.textContent = host.t("Username or password incorrect. Try again.");
      host.container.append(errorBanner);
    }

    const formGroup = host.el("div");
    formGroup.style.display = "flex";
    formGroup.style.flexDirection = "column";
    formGroup.style.gap = "8px";

    const user = host.el("input", "obtp-input");
    user.placeholder = host.t("Username");
    user.style.inlineSize = "100%";
    user.setAttribute("autocomplete", "username");

    const pass = host.el("input", "obtp-input");
    pass.type = "password";
    pass.placeholder = host.t("Password");
    pass.style.inlineSize = "100%";
    pass.setAttribute("autocomplete", "current-password");

    formGroup.append(user, pass);
    host.container.append(formGroup);

    const submit = () => host.finish("sign-in", { username: user.value, password: pass.value });
    user.addEventListener("keydown", e => { if (e.key === "Enter") pass.focus(); });
    pass.addEventListener("keydown", e => { if (e.key === "Enter") submit(); });

    const actions = host.el("div", "obtp-actions");
    actions.append(
      host.button("obtp-btn", host.t("Cancel"), () => host.finish("cancel")),
      host.button("obtp-btn obtp-btn-primary", host.t("Sign in"), submit)
    );
    host.container.append(actions);
    requestAnimationFrame(() => user.focus());
  }
}
