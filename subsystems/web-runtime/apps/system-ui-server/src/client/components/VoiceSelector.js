// subsystems/web-runtime/apps/system-ui-server/src/client/components/VoiceSelector.js
//
// Interactive, glassmorphic Voice Selector component for AppMageOS.
// Supports multi-provider voice catalogues, live audio sample previews,
// gender/provider filtering, search, and constrained selection.

import { DesktopComponentBase } from "./DesktopComponentBase.js";

export class VoiceSelector extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    this.allVoices = [];
    this.filteredVoices = [];
    this.availableProviders = [];
    this.selectedValue = config.value || null;
    this.searchTerm = "";
    this.genderFilter = "all";
    this.providerFilter = "all";
    this.constraints = config.constraints || {};
    this.onSelect = typeof config.onSelect === "function" ? config.onSelect : null;

    this.audioPlayer = new Audio();
    this.modalElement = null;
    this.container = null;
    this.selectBtn = null;
    this._currentPreviewBtn = null;
  }

  async initialize() {
    await this.loadVoices();
  }

  setConstraints(constraints = {}) {
    this.constraints = constraints;
    this.filterAndRender();
  }

  setValue(value) {
    this.selectedValue = value;
    this._updateButtonLabel();
    if (this.modalElement) {
      this.renderVoiceList();
    }
  }

  getValue() {
    return this.selectedValue;
  }

  async loadVoices() {
    try {
      if (typeof this.rpc === "function") {
        this.allVoices = await this.rpc("VoiceSelectorRpc.getVoices", { filters: this.constraints }) || [];
      } else if (this.appClient?.rpcClient) {
        this.allVoices = await this.appClient.rpcClient.call("VoiceSelectorRpc.getVoices", { filters: this.constraints }) || [];
      }
      const providers = new Set(this.allVoices.map((v) => v.provider).filter(Boolean));
      this.availableProviders = Array.from(providers);
      this.filterAndRender();
    } catch (err) {
      this.log?.error?.("Failed to load voice catalogue:", err);
    }
  }

  filterAndRender() {
    this.filteredVoices = this.allVoices.filter((voice) => {
      // 1. Hard Constraints
      if (this.constraints.provider && voice.provider !== this.constraints.provider) return false;
      if (this.constraints.modelId && voice.modelId !== this.constraints.modelId) return false;
      if (this.constraints.isRealtime === true && !voice.isRealtime) return false;
      if (this.constraints.isStreaming === true && !voice.isStreaming) return false;
      if (this.constraints.isTts === true && !voice.isTts) return false;

      // 2. User Search & Filter Chips
      const s = this.searchTerm.toLowerCase().trim();
      const matchesSearch = s ? voice.label.toLowerCase().includes(s) || (voice.description && voice.description.toLowerCase().includes(s)) : true;
      const matchesGender = this.genderFilter === "all" ? true : voice.gender === this.genderFilter;
      const matchesProvider = (this.providerFilter === "all" || this.constraints.provider) ? true : voice.provider === this.providerFilter;

      return matchesSearch && matchesGender && matchesProvider;
    });

    if (this.modalElement) {
      this.renderVoiceList();
    }
  }

  async handlePreview(e, voice) {
    e.stopPropagation();
    const btn = e.currentTarget;
    if (btn.disabled) return;

    this.audioPlayer.pause();
    this.audioPlayer.currentTime = 0;

    if (this._currentPreviewBtn && this._currentPreviewBtn !== btn) {
      this._currentPreviewBtn.disabled = false;
      this._currentPreviewBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
    }

    this._currentPreviewBtn = btn;
    btn.disabled = true;
    btn.innerHTML = `<div class="vs-spinner"></div>`;

    const resetBtn = () => {
      btn.disabled = false;
      btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
      this.audioPlayer.onended = null;
      this.audioPlayer.onerror = null;
    };

    this.audioPlayer.onended = resetBtn;
    this.audioPlayer.onerror = () => {
      this.log?.warn?.("Failed to play voice preview audio.");
      resetBtn();
    };

    try {
      const rpcCall = typeof this.rpc === "function" ? this.rpc : (m, p) => this.appClient.rpcClient.call(m, p);
      const res = await rpcCall("VoiceSelectorRpc.getVoiceSample", {
        voiceId: voice.voiceId || voice.id,
        modelId: voice.modelId,
        provider: voice.provider,
      });

      if (res?.audioBase64) {
        this.audioPlayer.src = `data:${res.mimeType || "audio/mp3"};base64,${res.audioBase64}`;
        await this.audioPlayer.play();
      } else {
        resetBtn();
      }
    } catch (err) {
      this.log?.error?.("Voice sample preview failed:", err);
      resetBtn();
    }
  }

  selectVoice(voice) {
    this.selectedValue = voice.voiceId || voice.id || voice.value;
    this._updateButtonLabel();
    this.hide();
    if (typeof this.onSelect === "function") {
      this.onSelect(this.selectedValue, voice);
    }
  }

  renderVoiceList() {
    if (!this.modalElement) return;
    const listEl = this.modalElement.querySelector(".vs-voice-list");
    if (!listEl) return;

    if (this.filteredVoices.length === 0) {
      listEl.innerHTML = `
        <div class="vs-empty-state">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
          <p>${this.t("No voices match the selected criteria.")}</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = "";
    this.filteredVoices.forEach((v) => {
      const isSelected = (v.voiceId === this.selectedValue) || (v.id === this.selectedValue) || (v.value === this.selectedValue);
      const item = document.createElement("div");
      item.className = `vs-voice-item ${isSelected ? "selected" : ""}`;

      const providerBadge = `<span class="vs-badge vs-badge-provider">${v.provider}</span>`;
      const genderBadge = `<span class="vs-badge vs-badge-gender">${v.gender || "neutral"}</span>`;
      const realtimeBadge = v.isRealtime ? `<span class="vs-badge vs-badge-realtime" data-i18n="Realtime">Realtime</span>` : "";

      item.innerHTML = `
        <button type="button" class="vs-preview-btn" title="${this.t("Play Voice Sample")}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
        </button>
        <div class="vs-voice-info">
          <div class="vs-voice-name">${this._escape(v.name || v.id)}</div>
          <div class="vs-voice-meta">
            ${providerBadge}
            ${genderBadge}
            ${realtimeBadge}
            <span class="vs-voice-model">${this._escape(v.modelId || "")}</span>
          </div>
        </div>
        <div class="vs-select-action">
          ${isSelected ? `<svg class="vs-check-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>` : ""}
        </div>
      `;

      const previewBtn = item.querySelector(".vs-preview-btn");
      previewBtn.addEventListener("click", (e) => this.handlePreview(e, v));

      item.addEventListener("click", () => this.selectVoice(v));
      listEl.appendChild(item);
    });
  }

  _createModalStructure() {
    if (this.modalElement) return;

    this.modalElement = document.createElement("div");
    this.modalElement.className = "vs-modal-backdrop";
    this.modalElement.innerHTML = `
      <div class="vs-modal-dialog">
        <div class="vs-modal-header">
          <div class="vs-modal-title">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
            <span>${this.t("Select AI Voice")}</span>
          </div>
          <button type="button" class="vs-modal-close" aria-label="Close" data-i18n-aria-label="Close">&times;</button>
        </div>
        <div class="vs-modal-controls">
          <div class="vs-search-wrap">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" x2="16.65" y1="21" y2="16.65"/></svg>
            <input type="search" class="vs-search-input" placeholder="${this.t("Search voices by name or description...")}">
          </div>
          <div class="vs-filter-row">
            <select class="vs-select vs-gender-select">
              <option value="all">${this.t("All Genders")}</option>
              <option value="female">${this.t("Female")}</option>
              <option value="male">${this.t("Male")}</option>
              <option value="neutral">${this.t("Neutral")}</option>
            </select>
            <select class="vs-select vs-provider-select">
              <option value="all">${this.t("All Providers")}</option>
              ${this.availableProviders.map((p) => `<option value="${p}">${p.toUpperCase()}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="vs-voice-list"></div>
      </div>
    `;

    document.body.appendChild(this.modalElement);

    // Event handlers
    const closeBtn = this.modalElement.querySelector(".vs-modal-close");
    closeBtn.addEventListener("click", () => this.hide());

    this.modalElement.addEventListener("click", (e) => {
      if (e.target === this.modalElement) this.hide();
    });

    const searchInput = this.modalElement.querySelector(".vs-search-input");
    searchInput.addEventListener("input", (e) => {
      this.searchTerm = e.target.value;
      this.filterAndRender();
    });

    const genderSelect = this.modalElement.querySelector(".vs-gender-select");
    genderSelect.addEventListener("change", (e) => {
      this.genderFilter = e.target.value;
      this.filterAndRender();
    });

    const providerSelect = this.modalElement.querySelector(".vs-provider-select");
    providerSelect.addEventListener("change", (e) => {
      this.providerFilter = e.target.value;
      this.filterAndRender();
    });
  }

  show() {
    this._createModalStructure();
    this.filterAndRender();
    this.modalElement.classList.add("open");
  }

  hide() {
    this.audioPlayer.pause();
    this.audioPlayer.currentTime = 0;
    if (this.modalElement) {
      this.modalElement.classList.remove("open");
    }
  }

  render() {
    if (!this.container) {
      this.container = document.createElement("div");
      this.container.className = "voice-selector-wrapper";
      this.container.innerHTML = `
        <button type="button" class="vs-trigger-btn">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
          <span class="vs-btn-text">${this.t("Select a Voice...")}</span>
          <svg class="vs-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>
        </button>
      `;
      this.selectBtn = this.container.querySelector(".vs-trigger-btn");
      this.selectBtn.addEventListener("click", () => this.show());
    }
    this._updateButtonLabel();
    return this.container;
  }

  _updateButtonLabel() {
    if (!this.selectBtn) return;
    const textEl = this.selectBtn.querySelector(".vs-btn-text");
    if (!textEl) return;

    const selectedVoice = this.allVoices.find((v) => v.voiceId === this.selectedValue || v.id === this.selectedValue || v.value === this.selectedValue);
    if (selectedVoice) {
      textEl.textContent = `${selectedVoice.name || selectedVoice.id} (${selectedVoice.provider || ""})`;
    } else if (this.selectedValue) {
      textEl.textContent = this.selectedValue;
    } else {
      textEl.textContent = this.t("Select a Voice...");
    }
  }

  _escape(str) {
    if (str === null || str === undefined) return "";
    return String(str).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }
}
