import { escapeHtml } from "@appmage/app-sdk/component";

const nameOf = place => [place.name, place.region, place.country].filter(Boolean).join(", ");

/**
 * The weather place in the clock widget's settings: a town's name, looked up on request, and the places found to choose
 * from. Empty means the city of the computer's time zone. Nothing is looked up before the person asks.
 */
export class WeatherPlaceField {
  /** owner: a component (t, el). find(name) answers { ok, places }. location: the chosen place's name, "" for automatic. */
  constructor(owner, { find, location = "", automatic = "" }) {
    this.owner = owner;
    this.find = find;
    this.location = location;
    this.automatic = automatic;
    this.places = [];
  }

  mount(host) {
    this.host = host;
    const t = text => escapeHtml(this.owner.t(text));
    const hint = this.automatic ? this.owner.t("Empty: {city}, the city of your time zone.", { city: this.automatic }) : this.owner.t("Empty: the city of your time zone.");
    host.innerHTML = `<label for="weather-place">${t("Weather location")}</label><div class="config-find"><input id="weather-place" name="place" autocomplete="off" maxlength="120" value="${escapeHtml(this.location)}" aria-describedby="weather-place-note"><button type="button" data-place-find>${t("Search")}</button></div><p id="weather-place-note" class="config-note" data-place-note role="status">${escapeHtml(hint)}</p><div data-place-results role="radiogroup" aria-label="${t("Places found")}"></div>`;
    const input = host.querySelector("[name=place]");
    host.querySelector("[data-place-find]").addEventListener("click", () => this.search());
    // Enter looks the place up; it must not save a name without its place.
    input.addEventListener("keydown", event => { if (event.key === "Enter" && this.typed() && this.typed() !== this.location) { event.preventDefault(); this.search(); } });
    input.addEventListener("input", () => { this.places = []; host.querySelector("[data-place-results]").innerHTML = ""; });
  }

  typed() { return String(this.host.querySelector("[name=place]").value || "").trim(); }
  note(text) { this.host.querySelector("[data-place-note]").textContent = text; }

  async search() {
    const name = this.typed(), turn = this._turn = (this._turn || 0) + 1;
    if (!name) return;
    this.note(this.owner.t("Searching…"));
    const answer = await this.find(name).catch(() => null);
    if (turn !== this._turn || name !== this.typed()) return; // typed on meanwhile
    this.places = answer?.ok ? answer.places : [];
    this.note(!answer?.ok ? this.owner.t("Places can't be looked up right now. Check the connection and try again.")
      : this.places.length ? this.owner.t("Choose the place.") : this.owner.t("No place with this name was found."));
    this.host.querySelector("[data-place-results]").innerHTML = this.places.map((place, index) =>
      `<label><span><input type="radio" name="foundPlace" value="${index}" ${index ? "" : "checked"}> ${escapeHtml(nameOf(place))}</span></label>`).join("");
  }

  /** What to save: null for no change, { location: "" } for automatic, the chosen place, or undefined when one has to be chosen first. */
  value() {
    const typed = this.typed();
    if (typed === this.location) return null;
    if (!typed) return { location: "" };
    const place = this.places[Number(this.host.querySelector("[name=foundPlace]:checked")?.value ?? NaN)];
    return place ? { location: place.name, latitude: place.latitude, longitude: place.longitude } : undefined;
  }
}
