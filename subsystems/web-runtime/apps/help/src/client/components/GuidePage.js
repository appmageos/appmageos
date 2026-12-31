import { escapeHtml, loadUntrustedRenderer, renderUntrusted, safeLink } from "@appmage/app-sdk";
import { headingAnchor, resolveGuideLink } from "../helpGuide.js";

/** The guide at the right: safe HTML made from its Markdown, its links, and the part it is opened at. */
export class GuidePage {
  constructor({ element, t, log, onGuide, onWeb }) {
    Object.assign(this, { element, t, log, onGuide, onWeb, reference: null });
    element.addEventListener("click", (event) => this.onClick(event));
  }

  get scrollTop() { return this.element.scrollTop || 0; }

  busy(on) {
    if (on) this.element.setAttribute("aria-busy", "true");
    else this.element.removeAttribute("aria-busy");
  }

  async show({ reference, markdown, builtIn = true }, { section = null, scrollTop = 0 } = {}) {
    const html = await this.guideHtml(markdown);
    this.reference = reference;
    // Our guides are written in English, also when the window reads from right to left; a maker's in any language.
    this.element.innerHTML = `<article class="help-guide" ${builtIn ? 'lang="en" dir="ltr"' : 'dir="auto"'} data-i18n-skip>${html}</article>`;
    for (const link of this.element.querySelectorAll("a")) {
      const { kind } = resolveGuideLink(link.getAttribute("href"), reference);
      if (kind === "none") { link.classList.add("help-link-none"); link.removeAttribute("href"); }
      else if (kind === "web") link.setAttribute("rel", "noopener noreferrer");
    }
    this.busy(false);
    this.element.scrollTop = scrollTop;
    return section ? this.toSection(section) : null;
  }

  /** Scrolls to the heading with this anchor; null when the guide has none, and it stays at its top. */
  toSection(section) {
    const heading = [...this.element.querySelectorAll("h2, h3, h4")].find((node) => headingAnchor(node.textContent) === section);
    if (!heading) return null;
    heading.scrollIntoView?.({ block: "start" });
    return section;
  }

  failed(text, retry) {
    this.busy(false);
    this.element.innerHTML = `<div class="help-failed" role="alert"><p data-i18n="${escapeHtml(text)}">${escapeHtml(this.t(text))}</p>
      <button type="button" class="os-button" data-i18n="Try again">${escapeHtml(this.t("Try again"))}</button></div>`;
    this.element.querySelector("button")?.addEventListener("click", retry);
  }

  onClick(event) {
    const link = event.target?.closest?.("a");
    if (!link) return null;
    event.preventDefault();
    const target = resolveGuideLink(link.getAttribute("href"), this.reference);
    if (target.kind === "guide") return this.onGuide(target);
    if (target.kind === "web") return this.onWeb(target.url);
    return null;
  }

  /** The guide as safe HTML (client core). Pictures point at the website, so they are left out. */
  async guideHtml(markdown) {
    await loadUntrustedRenderer().catch((error) => this.log.warn("Guide renderer not loaded", { error: error?.message }));
    // A link to another guide is a relative .md path, one to a part of this guide a #name; resolveGuideLink decides what a click does.
    return renderUntrusted(markdown, { breaks: false, pictures: false, resolveLink: (href) => (/^(?:[\w./-]+\.md)?(?:#[\w-]*)?$/u.test(href) ? href : safeLink(href)) });
  }
}
