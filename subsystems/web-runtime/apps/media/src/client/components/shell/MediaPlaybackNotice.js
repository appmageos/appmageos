// The line that says what did not play and what happens next (docs/usage.md, "When something doesn't play").
const TEXT = {
  missing: "“{title}” isn't there any more.",
  empty: "The playlist “{title}” is empty.",
  nested: "“{title}” is a playlist inside a playlist. Open it by itself.",
  unsupported: "“{title}” can't be played: its format isn't supported or the file is damaged.",
  network: "“{title}” can't be reached. Check your internet connection or try again later.",
  unknown: "“{title}” couldn't be played."
};

export class MediaPlaybackNotice {
  t(key, values) { return (typeof window !== "undefined" && window.translationManager?.t) ? window.translationManager.t(key, values) : key; }

  constructor({ playbackState, playbackController }) {
    this.state = playbackState;
    this.playback = playbackController;
    this.element = document.createElement("div");
    this.element.className = "media-notice";
    this.element.setAttribute("role", "status");
    this.element.hidden = true;
    this.element.addEventListener("click", event => {
      if (event.target.closest(".media-notice-retry")) this.playback.retryFailed();
      else if (event.target.closest(".media-notice-dismiss")) this.state.setNotice(null);
    });
    this._onLanguageChanged = () => { this._shown = null; this.update(); };
    if (typeof window !== "undefined") window.addEventListener?.("languageChanged", this._onLanguageChanged);
  }

  static text(notice, t) {
    const said = [t(TEXT[notice.kind] || TEXT.unknown, { title: notice.title })];
    if (notice.next) said.push(t("Playing the next one."));
    else if (notice.stopped) said.push(t("{count} titles in a row couldn't be played, so playback stopped.", { count: notice.count }));
    return said.join(" ");
  }

  update() {
    const notice = this.state.notice;
    if (notice === this._shown) return;
    this._shown = notice;
    this.element.hidden = !notice;
    if (!notice) { this.element.replaceChildren(); return; }
    this.element.innerHTML = `
      <i class="bi bi-exclamation-triangle-fill" aria-hidden="true"></i>
      <span class="media-notice-text"></span>
      <button type="button" class="media-btn media-btn-ghost media-notice-retry"><span></span></button>
      <button type="button" class="media-btn media-btn-ghost media-notice-dismiss"><span></span></button>`;
    // A title comes from a file or a station: text, never markup.
    this.element.querySelector(".media-notice-text").textContent = MediaPlaybackNotice.text(notice, (key, values) => this.t(key, values));
    this.element.querySelector(".media-notice-retry span").textContent = this.t("Try again");
    this.element.querySelector(".media-notice-dismiss span").textContent = this.t("Dismiss");
  }

  destroy() {
    if (typeof window !== "undefined") window.removeEventListener?.("languageChanged", this._onLanguageChanged);
  }
}
