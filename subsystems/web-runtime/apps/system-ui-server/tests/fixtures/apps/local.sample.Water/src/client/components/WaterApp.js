// Sample front end: one button and today's total, through the app SDK.
import { appmage } from "/app-sdk/app";

export class WaterApp extends HTMLElement {
  async connectedCallback() {
    this.innerHTML = `<main style="font: var(--os-font-body, inherit); padding: var(--os-space-4, 16px)"><p id="total"></p><button id="add">Add a glass</button></main>`;
    this.querySelector("#add").addEventListener("click", async () => this.show(await appmage.backend.call("add-water", { ml: 250 })));
    appmage.commands.register("show-today", async () => { this.show(await appmage.backend.call("today")); return { shown: true }; });
    this.show(await appmage.backend.call("today"));
  }

  show({ totalMl, goalMl }) {
    this.querySelector("#total").textContent = `${totalMl} of ${goalMl} ml today`;
  }
}
