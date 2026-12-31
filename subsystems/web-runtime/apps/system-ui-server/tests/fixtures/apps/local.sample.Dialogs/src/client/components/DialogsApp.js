// Test only: every way an installed app asks the person something. Each line shows "waiting" until the answer is back,
// so a dialog whose answer never reaches the app is seen at once.
import { appmage } from "/app-sdk/app";

const ASKS = {
  "alert": () => { alert("Alert from the sample"); return "closed"; },
  "confirm": () => confirm("Confirm from the sample"),
  "prompt": () => prompt("Prompt from the sample", "blue"),
  "os-alert": () => window.AppMageDialog.alert("OS alert from the sample"),
  "os-confirm": () => window.AppMageDialog.confirm("OS confirm from the sample"),
  "os-prompt": () => window.AppMageDialog.prompt("OS prompt from the sample"),
  "sdk-file": () => appmage.files.pick({ mode: "open-file" }),
};

export class DialogsApp extends HTMLElement {
  connectedCallback() {
    this.innerHTML = `<main>${[...Object.keys(ASKS)].map((name) => `<p><button data-ask="${name}">${name}</button> <output data-answer="${name}"></output></p>`).join("")}
      <p><input type="file" data-ask="web-file"> <output data-answer="web-file"></output></p></main>`;
    // From code: the page's content policy ignores style attributes.
    Object.assign(this.querySelector("main").style, { padding: "16px", background: "white", color: "black" });
    for (const [name, ask] of Object.entries(ASKS)) this.querySelector(`[data-ask="${name}"]`).addEventListener("click", () => this.run(name, ask));
    const file = this.querySelector('[data-ask="web-file"]');
    file.addEventListener("click", () => this.say("web-file", "waiting"));
    file.addEventListener("change", () => this.say("web-file", file.files[0]?.name ?? null));
    file.addEventListener("cancel", () => this.say("web-file", "cancelled"));
  }

  async run(name, ask) {
    this.say(name, "waiting");
    try { this.say(name, await ask()); } catch (error) { this.say(name, `error: ${error?.code || error?.name}`); }
  }

  say(name, answer) { this.querySelector(`[data-answer="${name}"]`).textContent = typeof answer === "string" ? answer : JSON.stringify(answer ?? null); }
}
