import { esc } from "../escape.js";

/** Buttons, by the choice they stand for (ContactLossGuard on the server names the choices). */
const CHOICES = {
  "keep-here": "Keep Them Here", "delete-here": "Delete Them Here Too",
  "restore": "Bring Them Back", "keep-there": "Leave Them in {account}", "delete-there": "Delete Them in {account} Too"
};

/** What is to be answered about an account as a whole (docs/usage.md, "Many contacts at once"), over the list until it is answered. */
export class ContactsQuestions {
  constructor(store, t) {
    this.store = store;
    this.t = t;
    this.container = document.createElement("div");
    this.container.setAttribute("data-i18n-skip", "");
    this.unsubscribe = store.subscribe(state => this.render(state));
    this.render(store.getState());
  }

  render({ sources }) {
    const open = sources.flatMap(source => (source.questions || []).map(question => ({ ...question, sourceId: source.id, account: source.displayName || source.id })));
    const key = JSON.stringify(open);
    if (key === this._shown) return;   // a button being pressed is not replaced by every change of the list
    this._shown = key;
    this.container.innerHTML = open.map(question => `
      <div class="contacts-question" role="alert">
        <span>${esc(this.t(question.text, { account: question.account, count: question.count }))}</span>
        ${question.choices.length ? `<div class="contacts-question-choices">${question.choices.map(choice => `
          <button type="button" class="btn-sm-action" data-source="${esc(question.sourceId)}" data-choice="${esc(choice)}">${esc(this.t(CHOICES[choice], { account: question.account }))}</button>`).join("")}</div>` : ""}
      </div>`).join("");
    for (const button of this.container.querySelectorAll("[data-choice]")) button.addEventListener("click", async () => {
      button.disabled = true;
      await this.store.run("contacts.source.decide", { sourceId: button.dataset.source, choice: button.dataset.choice });
      button.disabled = false;
    });
  }

  destroy() { this.unsubscribe(); }
}
