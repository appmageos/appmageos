import { DraftSession } from "@appmage/app-sdk/component";
import { splitMessage } from "./attachments.js";

/**
 * What is written in each conversation's message box and not sent yet: text and attached files. It belongs to the
 * conversation it was written in and is stored shortly after each change (server: AssistantDrafts.js), so closing the
 * window, a crash or a restart doesn't lose it.
 *
 * A message being sent is `held` until the server has it. One that never arrived comes back into the message box when
 * the conversation is opened again.
 */
export class AgentDrafts {
  /**
   * @param {object} options
   * @param {(method: string, params: object) => Promise<any>} options.rpc also usable while the window closes
   * @param {(threadId: string) => void} [options.changed] something other than typing changed what is written there
   * @param {(threadId: string, preview: string|null) => void} [options.stored] what the conversation list shows of it
   */
  constructor({ rpc, changed = () => {}, stored = () => {}, delayMs, retryMs }) {
    Object.assign(this, { rpc, changed, stored });
    this.timing = Object.fromEntries(Object.entries({ delayMs, retryMs }).filter(([, value]) => value !== undefined));
    this.states = new Map();
  }

  of(threadId) {
    if (!this.states.has(threadId)) {
      const state = { id: threadId, text: "", files: [], held: [], notSaved: false, loaded: null };
      state.session = new DraftSession({
        draftId: threadId, revision: 0, ...this.timing, read: () => ({}), save: () => this._save(state),
        onState: ({ status }) => {
          if (status === "saving") return;
          state.notSaved = status === "failed";
          this.changed(threadId);
        },
      });
      this.states.set(threadId, state);
    }
    return this.states.get(threadId);
  }

  /** Brings back what was written here, once. What was typed meanwhile is kept with it. */
  open(threadId) {
    const state = this.of(threadId);
    state.loaded ||= this.rpc("AiAgentRpc.getDraft", { threadId }).then((draft) => {
      if (!draft || draft.revision === state.session.revision || state.session.running) return;
      this._join(state, draft);
      state.session.revision = draft.revision;
      if (draft.held?.length) state.session.changed();
      this.changed(threadId);
    }).catch(() => { state.loaded = null; });
    return state.loaded;
  }

  async _save(state) {
    const save = () => this.rpc("AiAgentRpc.saveDraft", { threadId: state.id, text: state.text, files: state.files,
      held: state.held.map(({ messageId, text, at }) => ({ messageId, text, at })), revision: state.session.revision });
    let saved = await save();
    if (saved?.conflict) {
      // Another window wrote here too: both texts stay.
      this._join(state, saved.draft);
      state.session.revision = saved.draft.revision;
      this.changed(state.id);
      saved = await save();
      if (saved?.conflict) throw Object.assign(new Error("The draft changed again while it was being saved"), { code: "DRAFT_CONFLICT" });
    }
    const arrived = new Set(saved?.arrived || []);
    state.held = state.held.filter((message) => !arrived.has(message.messageId));
    // A message on its way is not a draft to the person.
    this.stored(state.id, state.text || state.files.length || state.held.some((m) => !m.onItsWay) ? saved?.preview ?? null : null);
    return { draftId: state.id, revision: saved?.revision || 0 };
  }

  /** Puts a stored draft before what is written here; what one holds of the other is not repeated. */
  _join(state, draft) {
    const mine = new Set(state.held.map((m) => m.messageId));
    const back = (draft.held || []).filter((m) => !mine.has(m.messageId)).map((m) => splitMessage(m.text));
    const before = [...back.map((m) => m.text), draft.text || ""].filter(Boolean).join("\n");
    if (!state.text || before.includes(state.text)) state.text = before;
    else if (before && !state.text.includes(before)) state.text = `${before}\n${state.text}`;
    state.files = [...new Set([...back.flatMap((m) => m.files), ...(draft.files || []), ...state.files])];
  }

  write(threadId, { text, files }) {
    const state = this.of(threadId);
    Object.assign(state, { text, files });
    state.session.changed();
  }

  /** Adds to what is written in a conversation, which may no longer be the open one (a file picker, dictation). */
  add(threadId, { text = "", files = [] }) {
    const state = this.of(threadId);
    this.write(threadId, { text: [state.text.trimEnd(), text].filter(Boolean).join(" "), files: [...new Set([...state.files, ...files])] });
    this.changed(threadId);
  }

  /** This message is on its way. */
  hold(threadId, { messageId, text }) {
    const state = this.of(threadId);
    state.held = [...state.held.filter((m) => m.messageId !== messageId), { messageId, text, at: Date.now(), onItsWay: true }];
    state.session.changed();
    // The second save, a moment later, hears that it arrived.
    void state.session.flush().then(() => { if (state.held.length) state.session.changed(); });
  }

  /** It arrived, or the person took it back. */
  release(threadId, messageId) {
    const state = this.of(threadId);
    if (!state.held.some((m) => m.messageId === messageId)) return;
    state.held = state.held.filter((m) => m.messageId !== messageId);
    state.session.changed();
  }

  /** It may not have arrived; Retry is beside it as long as it is on screen. */
  failed(threadId, messageId) {
    const message = this.of(threadId).held.find((m) => m.messageId === messageId);
    if (message) message.onItsWay = false;
  }

  /** The conversation was read again: a message that never arrived is no longer on screen, so it is back in the message box. */
  async bringBack(threadId, shownIds) {
    const state = this.of(threadId);
    state.held = state.held.filter((m) => !shownIds.has(m.messageId));
    if (!state.held.some((m) => !m.onItsWay)) return;
    state.session.changed();
    await state.session.flush(); // the server drops the ones it has
    const lost = state.held.filter((m) => !m.onItsWay);
    state.held = state.held.filter((m) => m.onItsWay);
    if (!lost.length) return;
    this._join(state, { held: lost });
    state.session.changed();
    this.changed(threadId);
  }

  /** The conversation was deleted. */
  forget(threadId) {
    void this.states.get(threadId)?.session.stop();
    this.states.delete(threadId);
  }

  /** Conversations whose writing is not stored yet. */
  unstored() { return [...this.states.values()].filter((s) => s.session.dirty || s.session.running).map((s) => s.id); }

  /** For leaving: true once everything written is stored. */
  async flush() {
    return (await Promise.all([...this.states.values()].map((s) => s.session.flush()))).every(Boolean);
  }
}
