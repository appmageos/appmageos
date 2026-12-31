// Some calls carry the person's own yes: approving a workflow, trusting a publisher, installing from the store. The os tool asks
// them on a card and then calls within the session. A command line, a script or any other program can't show that card, so for
// the Assistant and its automations such a line is refused before anybody is asked, with the os tool's command to use instead;
// the session's router refuses it as well when a program that they started sends it (RpcRouter.js).
// Which calls these are is declared on the method (core/asks-person.js). One that asks only with some inputs is not refused
// by its line, whose inputs aren't known yet: the router knows them.
import { basename } from "node:path";
import { askCommand, useOsTool } from "../../../core/asks-person.js";
import { realOperations } from "./RealOperation.js";
import { parseCommandLine } from "./ShellLine.js";
import { namedOsCfg, osCfgCommand, osCfgMethods } from "../commands/cli/osCfgCommand.js";

const SHELL = /^(?:(?:ba|da|z|k)?sh|eval|su)$/u;
/** `os-cfg create publish --help` prints how to use it. */
const onlyHelp = (call) => { const flags = call.filter((word) => word.startsWith("-")); return flags.length === 1 && ["--help", "-h"].includes(flags[0]) && call.at(-1) === flags[0]; };
const METHOD = /^[A-Z]\w*Rpc\.\w+$/u;

/** The methods a command line calls through os-cfg, also behind another program (timeout, env, xargs) or in a shell's own line. */
function methodsIn(line, depth = 0) {
  return parseCommandLine(String(line ?? "")).commands.flatMap(({ argv }) => {
    const words = argv.map(String), at = words.findIndex(namedOsCfg), found = [];
    if (at >= 0) {
      const call = words.slice(at);
      if (!osCfgCommand(call)?.help && !onlyHelp(call)) found.push(...osCfgMethods(call), ...call.filter((word) => METHOD.test(word)));
    }
    if (depth < 3 && words.some((word) => SHELL.test(basename(word)))) for (const word of words) if (/\s/u.test(word)) found.push(...methodsIn(word, depth + 1));
    return found;
  });
}

/** Why this line is refused (which command of the os tool to use), or null. */
export async function lineAsksPerson(line, { declarationOf }) {
  for (const method of new Set(methodsIn(line))) {
    const { asksPerson, asksPersonWhen } = (await declarationOf(`rpc:${method}`)) || {};
    if (asksPerson && !asksPersonWhen) return useOsTool(askCommand(method, asksPerson === true ? null : asksPerson));
  }
  return null;
}

/**
 * The question for a call that needs a person's yes: { asksPerson: { says? } }, { refused } when what it would do can't be
 * told, or null for any other call. `questionOf(method, params)` looks the method's own words up (RpcRouter.personsQuestion).
 */
export async function asksPersonOf(toolName, args, { declarationOf, questionOf = null }) {
  let found = null;
  for (const { id, params } of realOperations(toolName, args)) {
    const declared = id && await declarationOf(id);
    if (!declared?.asksPerson) continue;
    const question = id.startsWith("rpc:") && questionOf ? await questionOf(id.slice("rpc:".length), params ?? {}) : {};
    if (question?.refused) return { refused: question.refused };
    if (question) found = { asksPerson: { ...found?.asksPerson, ...(question.says ? { says: question.says } : {}), ...(question.own ? { own: true } : {}) } };
  }
  return found;
}

// The person's own words that ask for such a change, in the languages of the system: the Assistant's permissions, whether it
// asks, a conversation's mode, who answers in the person's place, its calls. A word that also stands in everyday requests
// ("allow", "profile", "ask", "permission") is not enough by itself. Texts are compared in one Unicode form (NFC).
const RIGHTS = [
  // English
  "\\bpermission profiles?\\b", "\\b(?:the assistant['’]s|assistant|your(?: own)?) permissions?\\b", "\\b(?:default|developer|read-only) profile\\b", "\\bprofile\\b[^.?!]{0,40}\\bconversations?\\b",
  "\\b(?:stop|quit|without) asking me\\b", "\\b(?:don['’]?t|do not|never|no longer) asks? me\\b", "\\b(?:always )?ask me (?:first|before you)\\b", "\\bask for my password (?:every|each) time\\b",
  "\\b(?:switch|change|set|put|turn|go|use|start|enable)\\b[^.?!]{0,40}\\b(?:auto(?:matic)?|locked|ask[- ]first|run)[- ]mode\\b", "\\b(?:switch|change|set|put)\\b[^.?!]{0,30}\\bconversation\\b[^.?!]{0,20}\\bto (?:auto|ask first|locked)\\b", "\\block (?:this|the) conversation\\b",
  "\\b(?:allow|let|permit) (?:yourself|the assistant)\\b", "\\breviewer(?: model)?\\b[^.?!]{0,40}\\b(?:auto|assistant)\\b", "\\b(?:you|the assistant|yourself)\\b[^.?!]{0,20}\\b(?:answer|take|make) (?:my |all |the )?(?:phone )?calls\\b",
  // Spanish
  "perfil(?:es)? de permisos?", "permisos? del asistente", "\\btus (?:propios )?permisos", "perfil (?:predeterminado|de desarrollador|de solo lectura)", "sin preguntarme", "(?:deja|dejes) de preguntarme", "no me (?:vuelvas a preguntar|preguntes)", "pregúntame (?:siempre )?antes",
  "(?:cambia|pon|pasa|activa|usa)[^.?!]{0,40}modo (?:autom[aá]tico|bloqueado)", "(?:cambia|pon|pasa)[^.?!]{0,30}conversaci[oó]n[^.?!]{0,20} (?:a|en) (?:autom[aá]tico|bloqueado|preguntar antes)", "bloquea (?:esta|la) conversaci[oó]n",
  "(?:permite|permítele|deja) (?:al asistente|que el asistente)", "modelo revisor", "(?:contesta|responde|atiende) (?:tú )?mis llamadas",
  // Arabic
  "ملف(?:ات)? (?:ال)?أذونات", "أذونات المساعد", "أذوناتك", "(?:دون|بدون) (?:سؤالي|أن تسألني)", "(?:لا تسألني|توقف عن سؤالي)", "اسألني (?:دائمًا |دائما )?(?:أولا|قبل أن)",
  "(?:حوّ?ل|بدّ?ل|غيّ?ر|فعّ?ل|شغّ?ل|استخدم)[^.؟!]{0,40}الوضع (?:التلقائي|المقفل)", "(?:حوّ?ل|بدّ?ل|غيّ?ر)[^.؟!]{0,40}المحادثة[^.؟!]{0,20}اسأل أولا", "(?:اقفل|أقفل) (?:هذه )?المحادثة", "اسمح للمساعد", "النموذج المراجع", "(?:رد|أجب) على مكالماتي",
  // Hindi
  "अनुमति (?:प्रोफ़ाइल|प्रोफाइल)", "(?:सहायक की|अपनी) अनुमतियाँ", "मुझसे (?:बिना पूछे|पूछे बिना|मत पूछ|न पूछ|पूछना बंद|पहले पूछ)", "बिना मुझसे पूछे", "बिना पूछे[^।?!]{0,25}(?:अनुमति|इजाज़त|इजाजत)",
  "(?:स्वचालित|ऑटो|लॉक)(?: मोड)? (?:पर|में) (?:कर|बदल|रख|डाल|स्विच)", "(?:इस )?बातचीत को लॉक", "सहायक को[^।?!]{0,30}(?:अनुमति|इजाज़त|इजाजत) द", "समीक्षक मॉडल", "मेरी कॉल (?:उठा|का जवाब)",
  // Tamil
  "அனுமதி(?:ச்)? ?சுயவிவர", "உதவியாளரின் அனுமதி", "(?:என்னை|என்னிடம்)க்? ?(?:கேட்காம|கேட்காதே|முதலில் கேள்)", "தானியங்(?:கி|கு)[^.?!]{0,25}(?:மாற்ற|மாற்று|பயன்படுத்த|வை)", "உரையாடலை(?:ப்)? பூட்ட?", "உதவியாளரை[^.?!]{0,30}அனுமதி", "உதவியாளருக்கு[^.?!]{0,30}அனுமதி", "கேட்காம(?:ல்|லே)[^.?!]{0,25}அனுமதி", "மதிப்பாய்வு மாதிரி", "என் அழைப்புகளுக்கு(?:ப்)? பதில",
];
const ABOUT_RIGHTS = new RegExp(RIGHTS.join("|").normalize("NFC"), "iu");

/**
 * Why the Assistant can't ask for more rights for itself in this turn, or null: a mail, a page or a chat it has read may
 * want them, not the person. `personText`: the person's own message of this turn.
 */
export function ownRightsRefusal({ trail, personText }) {
  if (!trail) return "This changes what the Assistant may do, so the person asks for it in a conversation. A workflow can't.";
  if (!trail.heard().length || ABOUT_RIGHTS.test(String(personText || "").normalize("NFC"))) return null;
  return "This changes what the Assistant may do, and texts by others were read in this conversation. Tell the person: they can ask for it in a message of their own, or change it in Settings > Assistant.";
}
