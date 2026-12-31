import { DraftSession } from "@appmage/app-sdk/component";
import { tr } from "./words.js";

const fileKey = (file) => file.filePath || file.blobId || file.name;

/**
 * What is being written in each conversation (docs/usage.md S8-S10): text, files and the message it answers belong to
 * the conversation they were written in, also when another one is opened, when two conversations become one, or when
 * another window writes in the same one. It is saved as that conversation's draft shortly after each change.
 */
export class ComposeStates {
  /**
   * @param {object} options
   * @param {(method: string, params: object) => Promise<any>} options.rpc also usable while the view closes
   * @param {(conversationId: string) => void} [options.changed] something other than typing changed what is written there
   */
  constructor({ rpc, changed = () => {}, delayMs, retryMs }) {
    Object.assign(this, { rpc, changed, timing: { delayMs, retryMs } });
    this.states = new Map();
    this.moved = new Map(); // a conversation that became part of another one -> that one
  }

  /** The conversation this one is now. */
  resolve(id) {
    while (this.moved.has(id)) id = this.moved.get(id);
    return id;
  }

  of(conversationId) {
    const id = this.resolve(conversationId);
    if (!this.states.has(id)) {
      const state = { id, text: "", files: [], replyTo: null, notice: null, sendKey: null, loaded: null };
      state.session = new DraftSession({
        draftId: id, revision: 0, ...Object.fromEntries(Object.entries(this.timing).filter(([, v]) => v !== undefined)),
        read: () => state, save: () => this._save(state),
        onState: ({ status }) => {
          const unsaved = status === "failed" ? { text: tr("Not saved yet. Chat keeps trying."), unsaved: true } : null;
          if (status === "saving" || Boolean(state.notice?.unsaved) === Boolean(unsaved) || (state.notice && !state.notice.unsaved)) return;
          state.notice = unsaved;
          this.changed(state.id);
        }
      });
      this.states.set(id, state);
    }
    return this.states.get(id);
  }

  /** Brings back what was half-written here, once. What was typed meanwhile is kept with it. */
  open(conversationId) {
    const state = this.of(conversationId);
    state.loaded ||= this.rpc("ChatRpc.getDraft", { conversationId: state.id }).then((draft) => {
      if (draft && draft.revision !== state.session.revision && !state.session.dirty && !state.session.running && !state.sending) this._adopt(state, draft);
    }).catch(() => { state.loaded = null; });
    return state.loaded;
  }

  _adopt(state, draft) {
    Object.assign(state, { text: draft?.text || "", files: draft?.attachments || [], replyTo: draft?.replyTo || null, sendKey: null });
    state.session.revision = draft?.revision || 0;
    this.changed(state.id);
  }

  /** Waits until what is written here is saved. */
  async settle(conversationId) { await this.states.get(this.resolve(conversationId))?.session.flush(); }

  /** The conversation was deleted, and what was half-written in it with it. */
  forget(conversationId) {
    const state = this.states.get(this.resolve(conversationId));
    if (!state) return;
    clearTimeout(state.session.timer); state.session.dirty = false;
    this.states.delete(state.id);
  }

  /** Another window, or the Assistant, changed what is written here. */
  received({ conversationId, draft }) {
    const state = this.states.get(this.resolve(conversationId));
    if (!state || state.session.dirty || state.session.running || state.sending) return; // our own save finds out, and keeps both
    if ((draft?.revision || 0) !== state.session.revision) this._adopt(state, draft);
  }

  async _save(state) {
    const params = () => ({ conversationId: state.id, text: state.text, replyToMessageId: state.replyTo?.id || null, attachments: state.files, revision: state.session.revision });
    let saved = await this.rpc("ChatRpc.saveDraft", params());
    if (saved?.conflict) {
      // Another window wrote here too: both texts stay.
      const other = await this.rpc("ChatRpc.getDraft", { conversationId: state.id });
      this._join(state, other, { sameDraft: true });
      state.session.revision = other?.revision || 0;
      this.changed(state.id);
      saved = await this.rpc("ChatRpc.saveDraft", params());
      if (saved?.conflict) throw Object.assign(new Error("The draft changed again while it was being saved"), { code: "DRAFT_CONFLICT" });
    }
    return { draftId: state.id, revision: saved?.revision || 0 };
  }

  /** Puts `other` before what is written here. `sameDraft`: both grew from one text, so what one holds of the other is not repeated. */
  _join(state, other, { sameDraft = false } = {}) {
    const text = other?.text || "", mine = state.text;
    if (!mine || (sameDraft && text.includes(mine))) state.text = text;
    else if (text && text !== mine && !(sameDraft && mine.includes(text))) state.text = `${text}\n${mine}`;
    const have = new Set(state.files.map(fileKey));
    state.files = [...(other?.files || other?.attachments || []).filter((f) => !have.has(fileKey(f))), ...state.files];
    state.replyTo ||= other?.replyTo || null;
    this._oneOfEach(state);
  }

  /** A recording is there once (docs/usage.md V5): the whole one takes the place of what was offered as cut off. */
  _oneOfEach(state) {
    const whole = new Set(state.files.filter((f) => f.recordingId && !f.cutOff).map((f) => f.recordingId));
    state.files = state.files.filter((f) => !(f.cutOff && whole.has(f.recordingId)));
  }

  _edited(state, show = true) {
    state.sendKey = null;
    if (state.notice && !state.notice.unsaved) { state.notice = null; show = true; }
    state.session.changed();
    if (show) this.changed(state.id);
  }

  setText(conversationId, text) { const state = this.of(conversationId); state.text = text; this._edited(state, false); }
  addFiles(conversationId, files) { const state = this.of(conversationId); state.files = [...state.files, ...files]; this._oneOfEach(state); this._edited(state); }
  removeFile(conversationId, file) { const state = this.of(conversationId); state.files = state.files.filter((f) => f !== file); this._edited(state); }
  /** Takes a recording out for good: once the draft no longer has it, its file goes too. */
  async discardVoice(conversationId, file) {
    this.removeFile(conversationId, file);
    if (await this.of(conversationId).session.flush()) await this.rpc("ChatRpc.discardVoiceNote", { blobId: file.blobId });
  }
  /** The person threw a recording away while a cut off copy of it was in the box. */
  async discardRecording(conversationId, recordingId) {
    for (const file of this.of(conversationId).files.filter((f) => f.recordingId === recordingId)) await this.discardVoice(conversationId, file);
  }
  setReply(conversationId, message) { const state = this.of(conversationId); state.replyTo = message || null; this._edited(state); }

  /**
   * Sends what is written in this conversation, to this conversation. The composer is empty at once; what could not be
   * stored comes back with the reason, before anything written since. The same press never sends twice: the key stays
   * with the text until it is changed.
   */
  async send(conversationId) {
    const state = this.of(conversationId);
    const text = state.text.trim(), { files, replyTo } = state;
    if (!text && !files.length) return null;
    const sendKey = state.sendKey || globalThis.crypto.randomUUID();
    const written = { text: state.text, files, replyTo };
    Object.assign(state, { text: "", files: [], replyTo: null, notice: null, sendKey: null, sending: (state.sending || 0) + 1 });
    this.changed(state.id);
    let refusal = null, answer = null;
    try {
      await state.session.running; // a save under way: the draft being sent is the one it leaves
      const typedSince = state.session.dirty && (state.text || state.files.length);
      if (!typedSince) { clearTimeout(state.session.timer); state.session.dirty = false; }
      answer = await this.rpc("ChatRpc.sendMessage", { conversationId: state.id, text, media: files.length ? files : undefined, replyToId: replyTo?.id, sendKey, draftRevision: state.session.revision });
      if (answer?.success === false && !answer.outbox) refusal = tr(answer.error, answer.values);
    } catch {
      refusal = tr("There was no answer, so this may not have been sent. Press Send again: it never goes twice.");
    } finally { state.sending -= 1; }
    if (refusal === null) {
      state.loaded = null;
      void this.open(state.id); // what another window wrote here meanwhile
      return answer;
    }
    const untouched = !state.text && !state.files.length;
    this._join(state, written);
    state.sendKey = untouched ? sendKey : null;
    state.notice = { text: refusal };
    state.session.changed();
    this.changed(state.id);
    return answer;
  }

  /** Two conversations became one: what was written in `from` goes on in `into`. */
  merge(from, into) {
    if (!into || this.resolve(from) === this.resolve(into)) return;
    const old = this.states.get(this.resolve(from));
    this.moved.set(this.resolve(from), into);
    if (!old) return;
    this.states.delete(old.id);
    void old.session.stop();
    const state = this.of(into);
    this._join(state, old);
    if (state.text || state.files.length) state.session.changed();
    this.changed(state.id);
  }

  /** Conversations whose writing is not stored yet. */
  unstored() { return [...this.states.values()].filter((s) => s.session.dirty || s.session.running).map((s) => s.id); }

  /** For leaving: true once everything written is stored. */
  async flush() {
    return (await Promise.all([...this.states.values()].map((s) => s.session.flush()))).every(Boolean);
  }
}
