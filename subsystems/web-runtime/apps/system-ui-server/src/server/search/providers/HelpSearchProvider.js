import { OmniSearchProvider } from "../OmniSearchProvider.js";
import { guideLibrary, questionWords } from "../../help/GuideLibrary.js";

const HELP_APP_ID = "org.appmage.Help";
/** Words that make a search a question, in the languages of the interface. */
const ASKS = new Set(["how", "why", "where", "what", "help", "guide", "cómo", "como", "dónde", "donde", "qué", "ayuda", "guía", "كيف", "أين", "لماذا", "مساعدة",
  "எப்படி", "எங்கே", "ஏன்", "என்ன", "உதவி", "कैसे", "कहाँ", "क्यों", "क्या", "मदद"].map(OmniSearchProvider.fold));
const MOST = 4;

/**
 * The installed guides for people. A question ("how do I add a printer") finds the guides that answer it; other words
 * find a guide only by its name, below the app or the setting itself.
 */
export class HelpSearchProvider extends OmniSearchProvider {
  static id = "help";
  static holds = { none: "names of our own guides" };
  static label = "Help";
  static icon = "bi bi-question-circle";
  static priority = 42;
  static opensOnly = true;
  static defaultEnabled = true;

  async search(query) {
    const words = OmniSearchProvider.fold(query).split(/[^\p{L}\p{N}\p{M}-]+/u).filter(Boolean);
    const asks = words.length > 1 && words.some((word) => ASKS.has(word));
    if (questionWords(query).join("").length < 3 && !asks) return [];
    const { t, names } = await this.language();
    const found = await guideLibrary(this.appServer).search(query, { limit: MOST, names });
    const results = found.filter((hit) => asks || hit.titled === hit.asked).map((hit, index) => this.createResult({
      id: `guide:${hit.reference}`, title: hit.heading ? `${hit.title} › ${hit.heading}` : hit.title, subtitle: `${t("Help")} • ${t(hit.appName)}`,
      category: "Help", badge: "GUIDE", score: (asks ? 440 : 170) - index,
      actions: [{ id: "default", label: t("Open guide"), icon: "bi bi-book" }],
      payload: { guide: hit.section ? `${hit.reference}#${hit.section}` : hit.reference }
    }));
    if (asks && !results.length) {
      results.push(this.createResult({ id: "open", title: t("Help"), subtitle: t("Read the guides that came with this computer"), category: "Help", badge: "GUIDE", score: 300,
        actions: [{ id: "default", label: t("Open"), icon: "bi bi-book" }] }));
    }
    return results;
  }

  async execute(item) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");
    return registry.launchApp(HELP_APP_ID, item.payload?.guide ? { tab: String(item.payload.guide) } : {});
  }
}
