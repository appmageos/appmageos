// What the window holds of a conversation: its messages, the reply being written, an approval it waits on. Each
// conversation has its own, so another one can be opened while a reply runs, and the reply goes on in its own
// conversation. Only the open one and those still at work are held; the others are read from the server when opened.
const EMPTY = {
  messages: () => [], sending: () => false, pendingApproval: () => null,
  _streamingMsg: () => null, _queuedMessages: () => [], _modelInitializing: () => false,
  _historyProblem: () => null, _historyHasMore: () => false, _historyOldestSeq: () => null, _loadingOlder: () => false,
};

const newView = (threadId) => ({ threadId, ...Object.fromEntries(Object.entries(EMPTY).map(([name, value]) => [name, value()])) });

export const atWork = (view) => Boolean(view.sending || view._streamingMsg || view.pendingApproval || view._queuedMessages.length);

/** Kept while another one is open: at work, or a voice call runs in it. */
const kept = (view) => atWork(view) || Boolean(view.inCall);

export class ConversationViews {
  constructor() {
    this.open = newView(null);
    this.held = new Map();
    this.acting = null; // the conversation in() works on
  }

  get current() { return this.acting || this.open; }

  get(threadId) { return this.open.threadId === threadId ? this.open : this.held.get(threadId); }

  all() { return [this.open, ...this.held.values()]; }

  show(threadId) {
    if (this.open.threadId === null) this.open.threadId = threadId;
    if (this.open.threadId === threadId) return;
    if (kept(this.open)) this.held.set(this.open.threadId, this.open);
    this.open = this.held.get(threadId) || newView(threadId);
    this.held.delete(threadId);
  }

  /** Runs `change` (synchronous) on the conversation it belongs to, whichever one is open by now. */
  in(view, change) {
    const before = this.acting;
    this.acting = view;
    try { return change(); } finally {
      this.acting = before;
      if (view !== this.open && this.held.get(view.threadId) === view && !kept(view)) this.held.delete(view.threadId);
    }
  }

  forget(threadId) { this.held.delete(threadId); }
}

/** Gives `prototype` the fields of the current conversation, by the names the window uses, and `threadId` to open one. */
export function holdConversationViews(prototype) {
  const views = (app) => (app._views ||= new ConversationViews());
  Object.defineProperty(prototype, "views", { configurable: true, get() { return views(this); } });
  Object.defineProperty(prototype, "threadId", { configurable: true, get() { return views(this).current.threadId; }, set(id) { views(this).show(id); } });
  for (const name of Object.keys(EMPTY)) {
    Object.defineProperty(prototype, name, { configurable: true, get() { return views(this).current[name]; }, set(value) { views(this).current[name] = value; } });
  }
}
