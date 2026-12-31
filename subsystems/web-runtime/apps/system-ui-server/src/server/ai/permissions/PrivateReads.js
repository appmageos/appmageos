// Reading the person's mail, chats, calls, clipboard, terminal or browsing history after somebody else's text has come into the
// conversation. A page, a mail or a file may hold words written to steer the Assistant, so from then on such a
// read is the person's to decide, unless they asked for that kind of thing in their own words. Reading them is
// free before anything from outside was read, and once the person has said yes for that kind.
//
// What a read reveals is declared where it is made: `private: "mail"` on an RPC method or an app command, or its
// app permission (mail.read, messages.read, clipboard.read). `private: "none"` for one of those that holds
// nothing of it (a list of accounts). `private: "notifications"`: the answer itself leaves out what a conversation may
// not see (PrivateNotifications.js), so only a workflow is asked about it as a whole. What a workflow or its run holds
// is looked up (`holds`, WorkflowReads.js).
import { cliInputsOf } from "../commands/cli/CliGroup.js";
import { isOsCfg, namedOsCfg, osCfgCommand, osCfgLine, osCfgMethods, rpcCallOf } from "../commands/cli/osCfgCommand.js";
import { RPC_TOOLS, realOperations } from "./RealOperation.js";
import { parseCommandLine } from "./ShellLine.js";
import { OWN_STATE_APPS, ownStateRead } from "./OwnStateReads.js";
import { titleIsOwn } from "../catalogue/ScreenContext.js";

export const PRIVATE_KINDS = Object.freeze(["mail", "chats", "calls", "clipboard", "terminal", "notifications", "history"]);

/** Where a text came from when it has no name of its own. The conversation shows them translated. */
export const SOURCES = Object.freeze({
  mail: "your mail", chats: "your chats", calls: "your calls", clipboard: "your clipboard", terminal: "the Terminal", history: "your browsing history",
  search: "a web search", page: "a web page", file: "a file", command: "a command's output", app: "an installed app", notification: "a notification", notifications: "your notifications",
  calendar: "your calendar", message: "a message you did not write", helper: "a helper's report", project: "a project", contacts: "your contacts", found: "a search on this computer", window: "the title of a window", recalled: "an earlier conversation", earlier: "something earlier in this conversation",
});

const WANTS = Object.freeze({ mail: "read your mail", chats: "read your chats", calls: "read your calls", clipboard: "read your clipboard", terminal: "read what is in your Terminal", notifications: "read your notifications", history: "read your browsing history" });

// A word of its own: \b knows no vowel signs, and Hindi, Tamil and Arabic find short words inside longer ones
// (कहा in कहाँ, "where"). BORDER stands in front of every one of them, END behind those that are longer words too.
const BORDER = String.raw`(?<![\p{L}\p{M}])`;
const END = String.raw`(?![\p{L}\p{M}])`;
const own = (words) => new RegExp(`${BORDER}(?:${words})`, "u");

// What was missed while away, not on a page, in a text or at the station ("what did I miss in this article", "did I
// miss the bus"): a question about anything at all, without the thing it was missed in. A time or the messages
// themselves may follow; anything else is a question about that thing.
const WHILE = String.raw`(?:last|past|recent|previous|few|\d+|two|three|mornings?|afternoons?|evenings?|nights?|weekends?|weeks?|months?|days?|hours?|minutes?|meantime|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|january|february|march|april|may|june|july|august|september|october|november|december|work|chats?|e-?mails?|mails?|messages?|inbox|calls?|whatsapp|telegram|signal|slack|discord)\b`;
const IN_SOMETHING = String.raw`(?!\s+(?:(?:in|on|at|about|of)\s+(?!(?:(?:the|this|that|these|those|my|our|an?)\s+)?${WHILE})|from\s+(?:the|this|that|these|those|my|our|an?|page|chapter)\s+(?!${WHILE})))`;
const MISSED = [ // the thing it was missed in stands behind
  new RegExp(String.raw`\b(?:what\s+(?:(?:did|have|had)\s+(?:i|we)\s+miss(?:ed)?|(?:(?:i|we)(?:['’]ve|\s+have)?|(?:have|had)\s+(?:i|we))\s+missed)|(?:did|have)\s+(?:i|we)\s+miss(?:ed)?\s+(?:anything|something|much)|(?:anything|everything|something)\s+(?:that\s+)?(?:i|we)(?:['’]ve|\s+have)?\s+missed)\b${IN_SOMETHING}`, "iu"),
  /(?<!\p{L})(?:qu[eé]\s+(?:es\s+lo\s+que\s+)?me\s+(?:perd[ií]|he\s+perdido)|me\s+(?:perd[ií]|he\s+perdido)\s+(?:de\s+)?algo)(?!\p{L})(?!\s+(?:del\s|(?:en|de|sobre)\s+(?:(?:el|la|los|las|este|esta|ese|esa|una?|mi|tu|su)\s+(?!últim|mañana|tarde|noche|semana|correo|chat|bandeja)|p[aá]gina|cap[ií]tulo)))/iu,
  own(String.raw`(?:(?:ماذا|ما\s+الذي|شو|ايش)\s+فاتني|هل\s+فاتني\s+(?:أي\s+)?شي)(?!\S*\s+(?:(?:في|على)\s+(?!(?:هذا\s+|هذه\s+|آخر\s+)?(?:ال)?(?:ساع|يوم|أيام|أسبوع|شهر|صباح|مساء|ليل|غياب))|(?:من|عن)\s+(?:هذا|هذه|ذلك|تلك|ال)(?!\s*(?:ال)?(?:ساعة|يوم|أسبوع|صباح|مساء))))`),
];
// In Hindi and Tamil that thing stands in front ("इस लेख में ... छूट गया"): its word is looked for among the words before.
const MISSED_AFTER = [
  { missed: own(String.raw`(?:क्या|कुछ)\s+(?:(?:मुझसे|मुझ\s+से|मेरा|मैंने|क्या|कुछ)\s+)*(?:छूट\s*(?:ग|ा)|मिस\s*(?:किया|कर|हुआ|हो))`),
    inside: (word, next) => /^(?:में|से|पर)$/u.test(next) && !/^मुझ|हफ|सप्ताह|सुबह|शाम|बीच|दिन|घंट|महीन|रात|कल|आज/u.test(word) },
  { missed: own(String.raw`(?:என்ன|எதை(?:யும்|யாவது)?)\s+(?:நான்\s+)?தவறவிட்ட|தவறவிட்ட[\p{L}\p{M}]*\s+என்ன`),
    inside: (word) => /ில்$/u.test(word) && !/வார|நேர|நாள|மணி|மாத|இரவ|கால|சமீப/u.test(word) },
];
const NAMES_MISSING = /miss|perd|فاتني|छूट|मिस|தவறவிட்ட/iu; // most texts end here
function saysMissed(sentence) {
  if (!NAMES_MISSING.test(sentence)) return false;
  if (MISSED.some((words) => words.test(sentence))) return true;
  return MISSED_AFTER.some(({ missed, inside }) => {
    const found = missed.exec(sentence);
    if (!found) return false;
    const before = sentence.slice(0, found.index).split(/\s+/u);
    return !before.some((word, at) => inside(word, before[at + 1] ?? ""));
  });
}
// A person asks at the start or the end of what they write; what they paste between is as long as it likes.
const JUDGED = 2000;
export const judged = (text) => { const all = String(text ?? ""); return all.length > 2 * JUDGED ? `${all.slice(0, JUDGED)}\n${all.slice(-JUDGED)}` : all; };

// The words a person uses for each kind, in the languages of AppMageOS. Somebody asking what a person said or
// wrote means mail, chats and calls alike, and so does somebody asking what they have missed.
export const SAID = [/\b(?:say|says|said|told|tell(?:s|ing)?\s+me\s+what|repl(?:y|ies|ied)|answer(?:ed|s)?\s+me|wrote|written|texted|sent\s+me|send\s+me|heard\s+from|hear\s+(?:back\s+)?from|unread|catch\s+me\s+up|caught\s+up|brief(?:ing)?|my\s+day|what['’]?s\s+(?:new|up)|anything\s+(?:new|urgent|important|i\s+should\s+know))\b/iu,
  /\b(?:dijo|dice|respondi[oó]|contest[oó]|escribi[oó]|mand[oó]|envi[oó]|sin\s+leer|novedades|mi\s+d[ií]a|al\s+d[ií]a)(?!\p{L})/iu,
  // كتب is also "books", الجديد "the new one" and يومي "daily"; புதிதாக is also "a new ...": those need a word beside them.
  own(String.raw`[وف]?(?:قال(?:ت|وا|لي|له|لك)?${END}|رد(?:ت|وا|ّ)?${END}|أرسل|ارسل|غير\s+مقروء|(?:ماذا|ما|ما\s+الذي)\s+كتب(?:ت|وا)?${END}|هل\s+كتب(?:ت|وا)?${END}(?!\s+ال)|كتب(?:ت|وا)?\s+(?:لي|لنا|إلي|إلينا)${END}|ما\s+(?:هو\s+)?الجديد${END}|كيف\s+(?:كان\s+|يبدو\s+|سيكون\s+|هو\s+)?يومي${END})`),
  own(String.raw`(?:कहा|बोला|लिखा|भेजा|मेरा\s+दिन)${END}|जवाब|अपठित|नया\s+क्या`),
  own(String.raw`சொன்ன|பதில்|எழுதின|அனுப்பின|படிக்காத|என்\s+நாள்${END}|என்ன\s+புதிதாக|புதிதாக\s+(?:என்ன|(?:\S+\s+)?வந்த)`),
];
// What makes "call" something on a page or in a program.
const NO_CALL = String.raw`(?!\s+(?:to\s+action|for\s+(?!me\b)|stacks?|sites?|graphs?|signs?|cent(?:er|re)s?|options?)\b)`;
const ASKED = Object.freeze({
  mail: [/\b(?:e-?mails?|mails?|inbox|gmail|outlook|newsletters?|correos?|bandeja|bz[oó]n)\b/iu, own(String.raw`[وفبكل]{0,2}(?:ال)?(?:بريد|إيميل|ايميل|وارد${END})`), own(String.raw`(?:ई-?मेल(?:ों|्स)?|मेल)${END}|इनबॉक्स`), /(?:மின்னஞ்சல்|மெயில்|இன்பாக்ஸ்)/u,
    /\b(?:messages?|mensajes?)\b/iu, /(?:رسالة|رسائل|رسايل)/u, /(?:संदेश|मैसेज)/u, /(?:செய்தி|மெசேஜ்)/u, ...SAID],
  chats: [/\b(?:chats?|messages?|dms?|whatsapp|telegram|signal|slack|discord|sms|texts?\s+(?:from|with)|conversations?|mensajes?|conversaci[oó]n(?:es)?)\b/iu,
    /(?:رسالة|رسائل|رسايل|محادث|دردش|واتساب|تيليجرام|تلغرام)/u, /(?:चैट|संदेश|मैसेज|बातचीत|व्हाट्सऐप|व्हाट्सएप|टेलीग्राम)/u, /(?:அரட்டை|செய்தி|மெசேஜ்|உரையாடல்|வாட்ஸ்அப்|வாட்சப்|டெலிகிராம்)/u, ...SAID],
  // Reading them, or doing something with the call that goes on. "Call Ann", "a function called x", a page's "call to
  // action", "calls for papers" and "what does this call do in the code" are none of them.
  calls: [new RegExp(String.raw`\b(?:(?:my|any|new|missed|recent|last|latest|past|phone|incoming|outgoing|current|other)\s+(?:phone\s+)?calls?${NO_CALL}`
      + String.raw`|calls\s+(?:from|with|today|yesterday|this\s+(?:morning|afternoon|evening|week|month))|how\s+many\s+calls\s+(?:did|have|do)\s+(?:i|we)`
      + String.raw`|(?:answer|take|accept|pick\s+up|put|end|hold|pause|resume|mute|unmute|transfer|forward|reject|decline|join|leave|finish|record|summari[sz]e|on|during|after|before|about|was|did|(?:transcript|recording|summary|notes)\s+(?:of|from))\s+(?:the|this|that)\s+call${NO_CALL}`
      + String.raw`|(?:the|this|that)\s+call\s+(?:with|from|about|went|goes|going|ended)|call\s+(?:history|log|list|transcript)|who(?:['’]s|\s+is|\s+has|\s+had)?\s+(?:just\s+)?(?:call(?:ed|ing)|rang|ringing|phoned)`
      + String.raw`|(?:call(?:ed|ing)|rang|phoned)\s+(?:me|back)|(?:did|has|have|had)\s+(?:any|some)(?:one|body)\s+(?:\S+\s+)?(?:call|ring|rung|phone)(?:ed|d)?`
      + String.raw`|did\s+(?:\S+\s+){1,4}?(?:call|ring|phone)\s+(?:me|us|back|again|today|yesterday|this\s+(?:morning|afternoon|evening|week)|last\s+night)|on\s+the\s+(?:phone|line)|hang\s+up|on\s+hold|voice\s?mails?)\b`, "iu"),
    /^\s*(?:(?:and|so|hey|hi)[\s,]+)?did\s+(?:\S+\s+){1,4}?(?:call|ring|phone)\s*[?.!]*\s*$/iu,
    /(?<!\p{L})(?:(?:llamadas|(?:la|esta|esa|mi|[uú]ltima)\s+llamada)(?!\s+a\s+(?:la\s+(?:acci[oó]n|api|funci[oó]n)|ponencias|funciones))|alguien\s+(?:me\s+)?(?:llam[oó]|ha\s+llamado)|(?:llam[oó]|ha\s+llamado)\s+(?:alguien|la|el)|qui[eé]n\s+(?:me\s+)?(?:llam[oó]|llama|est[aá]\s+llamando)|me\s+(?:llam[oó]|llamaron|ha\s+llamado|han\s+llamado)|cuelga|colgar|buz[oó]n\s+de\s+voz)(?!\p{L})/iu,
    /(?:مكالم|هل\s+اتصل|من\s+(?:الذي\s+)?(?:اتصل|يتصل)|(?:اتصل|يتصل)\s+بي|المتصل|البريد\s+الصوتي)/u,
    /(?:(?:मिस्ड|छूटी|पिछली|मेरी|मेरे|नई|यह|ये|इस|फ़ोन|फोन)\s+(?:हुई\s+)?कॉल|कॉल\s*(?:्स|हिस्ट्री|लॉग|इतिहास|सूची|आई|आया|आए|काट|होल्ड)|(?:किसने|किसका|कौन)\s+(?:\S+\s+)?(?:कॉल|फ़ोन|फोन)|क्या\s+[^?।]*(?:कॉल|फ़ोन|फोन)\s+(?:बैक\s+)?(?:किया|की)|वॉइस\s?मेल|वॉयस\s?मेल)/u,
    /(?:அழைப்பு|யார்\s+(?:\S+\s+)?அழைத்த|என்னை\s+அழைத்த|குரல்\s*(?:அஞ்சல்|மின்னஞ்சல்)|வாய்ஸ்\s*மெயில்|அழைத்தா)/u, ...SAID],
  clipboard: [/\b(?:clipboard|copy|copied|paste[ds]?|pasting|portapapeles|copi(?:[eé]|ado|ada|ar|aste)|peg(?:a|ar|ado|ue)|cop[ií]a)(?!\p{L})/iu, /(?:الحافظة|نسخ|لصق|الصق)/u, /(?:क्लिपबोर्ड|कॉपी|पेस्ट|चिपका)/u, /(?:கிளிப்போர்டு|நகலெடு|நகலகம்|ஒட்டு|காப்பி|பேஸ்ட்)/u],
  terminal: [/\b(?:terminals?|shell|console|command\s+line|prompt|commands?|build|compil\w*|errors?|fail(?:s|ed|ing|ure)?|output|logs?|terminal(?:es)?|consola|comandos?|error(?:es)?|fall[oóa]\w*|salida)(?!\p{L})/iu,
    /(?:الطرفية|طرفية|الأمر|أمر|خطأ|فشل|مخرجات|سجل)/u, /(?:टर्मिनल|कमांड|कमाण्ड|त्रुटि|एरर|विफल|आउटपुट|लॉग)/u, /(?:டெர்மினல்|முனையம்|கட்டளை|பிழை|தோல்வி|வெளியீடு|பதிவு)/u],
  // The pages visited, here and as open tabs on the person's other computers.
  history: [/\b(?:tabs?|pesta[ñn]as?)\b[^.?!]*\b(?<!\b(?:this|est[ea])\s+)(?:computers?|laptop|pc|machine|ordenador(?:es)?|port[aá]til|equipos?)(?!\p{L})/iu,
    /علام(?:ة|ات)\s+(?:ال)?تبويب[^.؟!]*(?<!هذا\s+ال)(?:جهاز|أجهز|كمبيوتر|حاسوب|لابتوب)/u, /टैब[^.?!।]*(?<!इस\s+)(?:कंप्यूटर|लैपटॉप)|(?<!इस\s+)(?:कंप्यूटर|लैपटॉप)[^.?!।]*टैब/u,
    /(?:தாவல்|டேப்)[^.?!]*(?<!இந்த(?:க்)?\s+)(?:கணினி|லேப்டாப்)|(?<!இந்த(?:க்)?\s+)(?:கணினி|லேப்டாப்)[^.?!]*(?:தாவல்|டேப்)/u,
    /\b(?:history|did\s+i\s+visit|visited|browsed|browsing|(?:was|been)\s+(?:looking\s+at|reading|on)|looked\s+at|historial|visit(?:[eé]|ado|ada|aste)|naveg(?:u[eé]|ado|aci[oó]n))(?!\p{L})/iu,
    /(?:سجل\s+التصفح|السجل|زرت|زرته|زرتها|تصفحت)/u, /(?:हिस्ट्री|इतिहास|देखी\s+थी|देखा\s+था|खोली\s+थी|खोला\s+था|विज़िट)/u, /(?:வரலாறு|பார்த்த|உலாவிய|சென்ற\s+தள)/u],
});

/** The kinds of the person's things their own words ask for. */
export function kindsAskedFor(text) {
  const said = judged(text);
  const missed = wishes(said).some(saysMissed);
  return PRIVATE_KINDS.filter((kind) => (missed && ANYBODY.includes(kind)) || ASKED[kind]?.some((words) => words.test(said)));
}
const ANYBODY = ["mail", "chats", "calls"]; // where somebody may have said or missed something

// Asking for the notifications, or what was missed, is asking for all of them, whoever they are from
// (PrivateNotifications.js). Changing or clearing them, their settings, and notifications as a subject are none of it.
const ALERTS = String.raw`(?:notifications?|alerts?)(?=\s*(?:$|[,:)"”]|(?:from|do|did|have|are|came|come|say|says|said|i|that|today|yesterday|since|please|now|for\s+me|to\s+me|out|aloud|yet|waiting|again|right|if|when|about|there)\b))`;
const NOTIFICATIONS = [
  new RegExp(String.raw`\b(?:(?:read|show|list|check|see|open|summari[sz]e|sum\s+up|go\s+through|tell|give|view|get|hear)\s+(?:me\s+)?(?:about\s+)?(?:all\s+)?(?:of\s+)?(?:(?:my|the|any|these|those|today['’]s)\s+)?(?:(?:new|latest|last|unread|recent|missed|other)\s+)*${ALERTS}`
    + String.raw`|any\s+(?:(?:new|other|unread|important|urgent|more|missed)\s+)*${ALERTS}|(?:do|did|have)\s+(?:i|we)\s+(?:have|get|got|gotten|receive|received|miss|missed)\s+(?:(?:a|an|any|some|new|the)\s+)*${ALERTS}`
    + String.raw`|what\s+(?:(?:new|other)\s+)?${ALERTS}\s+(?:do|did|have|are|came|come)|what\s+(?:did|do|does)\s+(?:the|that|this|those|these|my)\s+(?:\S+\s+){0,3}?${ALERTS}\s+(?:say|mean)`
    + String.raw`|what\s+(?:is|are|was|were)\s+(?:that|my|those|these)\s+(?:\S+\s+)?${ALERTS}|in\s+(?:my|the)\s+${ALERTS}|catch\s+me\s+up\s+on\s+(?:(?:my|the)\s+)?${ALERTS})`, "iu"),
  /(?<!\p{L})(?:(?:tengo|hay|recib[ií]|he\s+recibido|me\s+(?:han\s+)?lleg\p{L}*)\s+(?:(?:alguna|nuevas?|unas?|m[aá]s)\s+)*notificaci[oó]n(?:es)?|(?:lee|leer|l[eé]eme|di|dime|decir|muestra|mu[eé]strame|ens[eé][ñn]ame|abre|revisa|resume|res[uú]meme|lista|ver)\s+(?:todas\s+)?(?:(?:las?|mis?)\s+)?(?:(?:nuevas|[uú]ltimas?)\s+)?notificaci[oó]n(?:es)?|(?:mis|qu[eé]|alguna)\s+(?:nuevas?\s+)?notificaci[oó]n(?:es)?|qu[eé]\s+(?:dec[ií]an?|dicen?)\s+(?:las?|esas?)\s+(?:\p{L}+\s+)?notificaci[oó]n(?:es)?)(?!\p{L})(?!\s+push)/iu,
  /(?:[إا]شعاراتي|(?:ما|ماذا|هي|اقر[أا]|اقرئي|اعرض|أعرض|لخص|أخبرني|قل|أي|هل|لدي|عندي|وصلني|وصلتني)\s+(?:لي\s+)?(?:(?:لدي|عندي|وصلني|وصلتني|أي|عن|آخر|جميع|كل)\s+)*(?:ال)?[إا]شعار)/u,
  /(?:(?:मेरी|मेरे|नई|नए|कोई|क्या|कौन\s+सी)\s+(?:\S+\s+)?(?:सूचना|नोटिफिकेशन)|(?:सूचना\S*|नोटिफिकेशन\S*)\s+(?:\S+\s+)?(?:पढ|दिखा|बता|सुना|आई|आए))/u,
  /(?:(?:என்|எனது|எனக்கு|புதிய|ஏதாவது|என்ன)\s+(?:\S+\s+)?அறிவிப்பு|அறிவிப்பு\S*\s+(?:\S+\s+)?(?:படி|காட்டு|சொல்|வாசி|உள்ளன|இருக்|வந்த))/u,
];
const NOT_READING = /\b(?:turn(?:ed)?\s+(?:\S+\s+){0,3}(?:off|on)|switch\s+(?:\S+\s+){0,3}(?:off|on)|disable|enable|mute|unmute|silence|stop|block|allow|hide|clear|dismiss|delete|remove|settings?|preferences)\b|(?<!\p{L})(?:desactiv|activ|silenci|ajustes|configura|borr|elimin|quit|bloque|limpi)\p{L}*|[إا]عدادات|[أا]وقف|عط[ّ]?ل|[أا]?كتم|احذف|امسح|شغ[ّ]?ل|تفعيل|सेटिंग|बंद|चालू|म्यूट|हटा|मिटा|அமைப்பு|அணை|நிறுத்|முடக்|நீக்|இயக்|அழி/iu;
// One wish at a time: "read my notifications and then clear them" asks for them, and to clear them.
const wishes = (text) => String(text ?? "").normalize("NFC").split(/[.?!;¿¡؟।\n]+|(?<!\p{L})(?:and|then|but|y|luego|ثم|और|फिर|பிறகு)(?!\p{L})/u);
export const asksForNotifications = (text) => wishes(judged(text)).some((wish) => !NOT_READING.test(wish) && (saysMissed(wish) || NOTIFICATIONS.some((words) => words.test(wish.trim()))));

// The conversation of a phone call the Assistant made or answered holds what was said in it (voip/AgentVoiceSession.js).
const CALL_THREAD = "voip-";
export const isCallThread = (threadId) => String(threadId ?? "").startsWith(CALL_THREAD);
const WHOLE_CALL_THREAD = /^voip-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu; // such a name counts under any name of an input

/** Whether inputs name the conversation of a call, whatever tool or method they are for; the caller's own is not counted. */
function namesCallThread(value, own, names = false) {
  if (typeof value === "string") return (names ? isCallThread(value) : WHOLE_CALL_THREAD.test(value)) && value !== own;
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, inner]) => namesCallThread(inner, own, (Array.isArray(value) && names) || /thread|conversation/iu.test(key)));
}
/** The same for the words of an os-cfg line, also --option=word. A name of a file is none. */
const lineNamesCallThread = (argv, own) => argv.slice(1).some((word) => { const said = String(word).replace(/^--[\w-]+=/u, ""); return isCallThread(said) && !/[./]/u.test(said) && said !== own; });

// The os-cfg commands that bring what a workflow or its run holds; the words of the line say which one.
const WORKFLOW_LINES = Object.freeze({ "workflow create": "WorkflowRpc.create", "workflow run": "WorkflowRpc.run", "workflow run show": "WorkflowRpc.runShow" });

/**
 * Whether a line in which the shell still fills in a word (`later`, ShellLine.js) may name such a conversation by it: the
 * command or the method takes one of the Assistant's conversations. A method that declares nothing may.
 */
async function mayNameCallThread(part, call, declarationOf) {
  if (!part.later) return false;
  if (call) { const declared = await declarationOf(`rpc:${call.method}`); return !declared || declared.takesThread !== false; }
  const line = osCfgLine(part);
  return Boolean(line) && cliInputsOf(line.spec).some(({ name }) => /thread/iu.test(name));
}

/**
 * What of the person's one call reads: ["mail", ...]. A line of os-cfg calls counts like the calls themselves.
 * `parts`: also what the answer itself would leave out for a conversation (the notifications).
 */
export async function privateKindsOf(toolName, args = {}, { declarationOf = async () => null, threadId = null, parts = false } = {}) {
  const kinds = new Set();
  const add = (kind) => { if (PRIVATE_KINDS.includes(kind)) kinds.add(kind); };
  const ofCall = async (tool, input) => {
    for (const { id, params } of realOperations(tool, input)) {
      if (!id) continue;
      const declared = await declarationOf(id, params ?? {});
      if (declared?.private !== "notifications" || parts) add(declared?.private);
      for (const kind of declared?.holds || []) add(kind);
    }
  };
  if (RPC_TOOLS.has(toolName) || toolName === "os_semantic_ui") await ofCall(toolName, args);
  if (namesCallThread(args, threadId)) add("calls");
  if (toolName === "phone_call" && args?.action === "status") add("calls"); // the same as VoipRpc.getCall
  if (toolName === "run_shell_command") {
    for (const part of parseCommandLine(String(args?.command ?? "")).commands) {
      const { argv } = part;
      if (!argv.length || !namedOsCfg(argv[0])) continue;
      const call = rpcCallOf(part);
      if (call) await ofCall("os_rpc_call", call); else add(osCfgCommand(part)?.private);
      const workflow = WORKFLOW_LINES[osCfgCommand(part)?.path.join(" ")];
      if (workflow && !osCfgCommand(part).help) await ofCall("os_rpc_call", { method: workflow, params: { words: argv.slice(1).map(String) } });
      // A named command that calls a method whose answer leaves something out.
      if (parts && !call) for (const method of osCfgMethods(part)) if ((await declarationOf(`rpc:${method}`))?.private === "notifications") add("notifications");
      // Every event of the session as it comes: notifications, messages, calls. Nobody can take a part out of a stream.
      if (osCfgCommand(part)?.path.join(" ") === "rpc events") for (const kind of PRIVATE_KINDS) add(kind);
      if ((call ? namesCallThread(call, threadId) : lineNamesCallThread(argv, threadId)) || await mayNameCallThread(part, call, declarationOf)) add("calls");
    }
  }
  return [...kinds];
}

/**
 * Where the answers of the Assistant's own tools come from: one of SOURCES, from the answer. Null only when this one
 * answer holds nothing of anybody else's. A tool that stands neither here nor in OWN_STATE_TOOLS counts as
 * SOURCES.earlier: a new tool brings somebody else's text until its entry says why it does not.
 */
const remembered = (value) => (value?.ok === false || value?.own === true ? null : SOURCES.recalled);
const TOOL_SOURCES = Object.freeze({
  web_search: () => SOURCES.search,
  web_fetch: (value, args) => hostOf(value?.result?.url || value?.url || args?.url) || SOURCES.page,
  read_file: () => SOURCES.file, search_files: () => SOURCES.file,
  shell_read_output: () => SOURCES.command, shell_write_stdin: () => SOURCES.command, run_privileged: () => SOURCES.command, actions: () => SOURCES.command,
  search_memory: remembered, read_conversation: remembered,
  search_conversation_history: (value) => (value?.count === 0 ? null : SOURCES.earlier),
  wait_agents: (value) => (helperWords(value) ? SOURCES.helper : null), list_agents: (value) => (helperWords(value) ? SOURCES.helper : null),
  projects_read: () => SOURCES.project, projects_write: () => SOURCES.project, creator_context: () => SOURCES.project,
  phone_call: () => SOURCES.message, // what the other side said
});
// What the list of helpers says without any of their words (SubAgentManager.summary): the task is the Assistant's own.
const HELPER_STATE = new Set(["agentId", "name", "status", "parentThreadId", "rootThreadId", "childThreadId", "depth", "task", "model", "backendId", "thinkingLevel", "mode",
  "tools", "narrow", "undeliveredEvents", "lastEventSeq", "createdAt", "updatedAt", "kind", "callId"]);
const helperWords = (value) => Boolean(value?.events) || (value?.agents || []).some((agent) => Object.entries(agent || {}).some(([key, said]) => said && !HELPER_STATE.has(key)));

const JUDGED_BY_OPERATION = "operationSource judges each operation it runs";
const OWN_WORDS = "answers with whether it was done";
const ACCESS = "answers with what the Assistant may do here";
const JOB_STATE = "names of jobs and whether they run; their output comes with shell_read_output";
const SECRET_NAMES = "names of secrets and whether they were used, never other text";
const SCREEN_STATE = "windows and controls of this computer";
const HELPER_SET_UP = "a helper's id and state; its words come with wait_agents";
/** The exceptions: tools whose answers hold nobody else's text, each with the reason. */
export const OWN_STATE_TOOLS = Object.freeze({
  os: JUDGED_BY_OPERATION, os_rpc_call: JUDGED_BY_OPERATION, os_semantic_ui: JUDGED_BY_OPERATION,
  os_discover: "our own catalogue of commands; what it lists of the screen is judged by its titles", os_cfg_list_rpc_methods: "our own catalogue of commands",
  list_directory: "names of files, like the windows of this computer; their contents come with read_file",
  write_file: OWN_WORDS, edit_file: OWN_WORDS, delete_file: OWN_WORDS,
  grant_file_scope: ACCESS, request_sandbox_access: ACCESS, request_permissions: ACCESS, permissions_status: ACCESS, check_permission: ACCESS,
  shell_list_jobs: JOB_STATE, shell_kill_job: JOB_STATE,
  secret_list: SECRET_NAMES, secret_generate: SECRET_NAMES, secret_fill: SECRET_NAMES, secret_show: SECRET_NAMES, secret_type: SECRET_NAMES,
  avatar_control: SCREEN_STATE, arrange_windows: SCREEN_STATE, show: SCREEN_STATE, end_voice: OWN_WORDS,
  manage_triggers: "the wake-ups the Assistant set up itself",
  spawn_agent: HELPER_SET_UP, send_message: HELPER_SET_UP, followup_task: HELPER_SET_UP, interrupt_agent: HELPER_SET_UP, stop_agent: HELPER_SET_UP,
  resume_agent: HELPER_SET_UP, close_agent: HELPER_SET_UP, update_agent: HELPER_SET_UP, report_to_parent: OWN_WORDS,
});

const hostOf = (address) => { try { return new URL(String(address)).hostname.replace(/^www\./u, "") || null; } catch { return null; } };

const CALENDAR_READS = /^(?:rpc:CalendarRpc\.|app:org\.appmage\.Calendar:calendar\.(?:occurrences|event\.read|ics\.export)$)/u;

/** What an os-cfg line printed, as the data it is; undefined when it can't be read as one. */
function printed(value) {
  const text = value?.stdout ?? value?.output;
  try { return JSON.parse(String(text)); } catch { return undefined; }
}

/**
 * Whether calendar data holds words of somebody else: an entry that is not marked as the person's own (`own`, kept
 * with each entry by UnifiedCalendarService), a calendar somebody else shares, or iCalendar text, which has no mark.
 */
function holdsOthersEntries(data) {
  if (typeof data === "string") return data.includes("BEGIN:VEVENT");
  if (!data || typeof data !== "object") return false;
  if (!Array.isArray(data)) {
    if (typeof data.accessRole === "string") return data.accessRole !== "owner" || data.own === false; // named by an app
    if (data.own === true) return false;
    if (["title", "description", "location"].some((field) => typeof data[field] === "string" && data[field])) return true;
  }
  return Object.values(data).some(holdsOthersEntries);
}

/** Whether a list of windows, tabs or pages has a title that is not ours: a page, a document or a program chose it. */
function holdsOthersTitle(data, titles) {
  if (!data || typeof data !== "object") return false;
  const app = /^org\.appmage\.(\w+)$/u.exec(data.appId)?.[1];
  if (typeof data.title === "string" && !titleIsOwn(data.title, app ? [...titles, app] : titles)) return true;
  return Object.values(data).some((value) => holdsOthersTitle(value, titles));
}
/** Whether a list names an app that is not part of the system: its maker wrote its name and description. */
const holdsOthersApp = (data) => Boolean(data) && typeof data === "object"
  && ((typeof data.id === "string" && data.builtIn !== true) || Object.values(data).some(holdsOthersApp));
/** Whether a guide, or a list of guides, is of an app that is not part of the system: its maker wrote it. An answer that names no app counts too. */
const holdsOthersGuide = (data) => {
  const answer = data?.result ?? data;
  if (answer?.ok === false) return false;
  const guides = answer?.apps ?? answer?.guides ?? [answer];
  return !Array.isArray(guides) || !guides.every((guide) => typeof guide?.app === "string" && guide.builtIn === true);
};

/** The reads judged by what they answered: which, whether the answer holds somebody else's text, and whose. */
export const JUDGED_READS = Object.freeze([
  [/^rpc:(?:DesktopWindowRpc\.(?:listWindows|listCompositorViews|listCaptureSources|listFrozenWindows|getWorkspaceState)|UiControllerRpc\.(?:surfaces|resolveTarget))$/u, holdsOthersTitle, SOURCES.window],
  [/^rpc:AppCenterRpc\.(?:listInstalled|listUpdates)$/u, holdsOthersApp, SOURCES.app],
  [/^rpc:HelpRpc\.(?:getGuide|listGuides|searchGuides)$/u, holdsOthersGuide, SOURCES.app],
]);
const LIVE_LISTS = new Set(["live_list", "live_resolve"]); // os_discover: what is on the screen

/** The same for what an os-cfg line printed; what can't be read as data may hold them. */
const printedOthersEntries = (value) => { const data = printed(value); return data === undefined || holdsOthersEntries(data); };

/**
 * Whose text a call's answer brought in: a site by its name, else one of SOURCES. Null for the computer's own state
 * (settings, windows titled only with our own words) and the person's own calendar entries: asking after each of those
 * would teach people to click yes. `ownTitles`: the names of our apps, in every language.
 */
export async function sourceOf(toolName, args, value, { kinds = [], declarationOf = async () => null, ownTitles = async () => [], fromShell = false } = {}) {
  const page = () => hostOf(value?.url || value?.page?.url || value?.result?.url) || SOURCES.page;
  if (Object.hasOwn(TOOL_SOURCES, toolName)) return TOOL_SOURCES[toolName](value, args);
  if (kinds.length) return SOURCES[kinds[0]];
  if (toolName === "run_shell_command") {
    const lines = parseCommandLine(String(args?.command ?? "")).commands;
    if (!lines.length || !lines.every(({ argv }) => argv.length && isOsCfg(argv[0]))) return SOURCES.command;
    for (const line of lines) {
      const command = osCfgCommand(line);
      const group = command?.path[0];
      if (group === "web") return SOURCES.page;
      if (group === "calendar") { if (!command.help && printedOthersEntries(value)) return SOURCES.calendar; continue; }
      if (group === "memory") { if (!command.help && printed(value)?.own !== true) return SOURCES.recalled; continue; }
      // A named command counts like the methods it says it calls.
      const call = rpcCallOf(line);
      const calls = call ? [call] : command?.help ? [] : osCfgMethods(line).map((method) => ({ method, params: {} }));
      // What a line prints that names no method we know, and is none of our own guides.
      if (!calls.length && !command?.help && !["docs", "caps", "help"].includes(group)) return SOURCES.command;
      for (const one of calls) {
        const source = await sourceOf("os_rpc_call", one, value, { declarationOf, ownTitles, fromShell: true });
        if (source) return source;
      }
    }
    return null;
  }
  if (!Object.hasOwn(OWN_STATE_TOOLS, toolName)) return SOURCES.earlier;
  if (toolName === "os_discover" && LIVE_LISTS.has(args?.operation)) return holdsOthersTitle(value, await ownTitles()) ? SOURCES.window : null;
  for (const operation of realOperations(toolName, args)) {
    const source = await operationSource(operation, { value, page, args, declarationOf, ownTitles, fromShell });
    if (source) return source;
  }
  return null;
}

// Reads with a name for where their text comes from. The first that fits counts.
const READ_SOURCES = Object.freeze([
  [/^rpc:AiAgentRpc\.webSearch$/u, SOURCES.search],
  [/^rpc:AiAgentRpc\.(?:getHistory|searchThread|listThread)/u, SOURCES.recalled],
  [/^rpc:AiAgentRpc\.listSubAgents$/u, SOURCES.helper],
  [/^rpc:NotificationRpc\.(?:list|summar)/u, SOURCES.notification],
  [/^rpc:ProjectsRpc\./u, SOURCES.project],
  [/^(?:rpc:ContactsRpc\.|app:org\.appmage\.Contacts:)/u, SOURCES.contacts],
  [/^rpc:OmniSearchRpc\./u, SOURCES.found],
  [/^rpc:(?:MachinesComponentRpc\.getLogs|AppCenterRpc\.getContainerLogs)$/u, SOURCES.command],
  [/^app:org\.appmage\.(?:Machines:machines\.component\.logs|AppCenter:appcenter\.container\.logs)/u, SOURCES.command],
  [/^app:org\.appmage\.(?:Office|TextEditor|Files|Photos|Media|Draw):/u, SOURCES.file],
  [/^app:org\.appmage\.Mail:/u, SOURCES.mail],
  [/^app:org\.appmage\.Chat:/u, SOURCES.chats],
  [/^app:org\.appmage\.Terminal:/u, SOURCES.terminal],
]);
const CHANGES = new Set(["local-write", "outward", "destructive", "privileged"]);

/**
 * Whose text one operation's answer holds. A change answers with what it did. Every read counts as somebody else's
 * text unless its declaration (`returns: "own"`) or OwnStateReads.js says why not; so does an operation that can't be
 * told, like a step on a page.
 */
async function operationSource({ id, control, risk }, { value, page, args, declarationOf, ownTitles, fromShell }) {
  if (!id) {
    if (CHANGES.has(risk)) return null; // ends the session
    const app = control && (args?.target?.appId ?? args?.params?.target?.appId ?? /^app:([^:]+)$/u.exec(String(args?.params?.surface ?? ""))?.[1]);
    if (app === "org.appmage.Browser") return page();
    return app && Object.hasOwn(OWN_STATE_APPS, app) ? null : SOURCES.app;
  }
  const read = id.startsWith("app:org.appmage.") ? await declarationOf(id) : null;
  if (read?.state) return read.returns === "own" ? null : SOURCES[read.private] || READ_SOURCES.find(([which]) => which.test(id))?.[1] || SOURCES.app;
  if (/^(?:app:org\.appmage\.Browser:|rpc:OsBrowserRpc\.)/u.test(id)) return page();
  if (CALENDAR_READS.test(id)) return (fromShell ? printedOthersEntries(value) : holdsOthersEntries(value)) ? SOURCES.calendar : null;
  if (/^app:(?!org\.appmage\.)/u.test(id)) return SOURCES.app;
  const judged = JUDGED_READS.find(([which]) => which.test(id));
  if (judged) {
    const [, holds, source] = judged;
    const data = fromShell ? printed(value) : value; // what can't be read as data may hold them
    return data === undefined || holds(data, await ownTitles()) ? source : null;
  }
  const declared = await declarationOf(id);
  if (UI_STEPS.test(id)) return SOURCES.app;
  if (CHANGES.has(declared?.risk)) return null;
  if (declared?.returns === "own" || ownStateRead(id)) return null;
  if (Object.values(declared?.destinations || {}).includes("fetch")) return page();
  if (Object.values(declared?.paths || {}).some((mode) => mode.startsWith("read"))) return SOURCES.file;
  return READ_SOURCES.find(([which]) => which.test(id))?.[1] || SOURCES.earlier;
}
// Steps on a page that could not be read out of the call.
const UI_STEPS = /^rpc:UiControllerRpc\.(?:runBatch|executeSemantic)$/u;

/**
 * The read of the person's things this call may not make by itself: { kind, source }, or null.
 * @param {import("./Destinations.js").AddressTrail|null} trail the conversation's
 */
export async function privateRead(toolName, args, { trail = null, declarationOf, threadId = null } = {}) {
  if (!trail) return null;
  for (const kind of await privateKindsOf(toolName, args, { declarationOf, threadId })) {
    const source = trail.steers(kind);
    if (source) return { kind, source };
  }
  return null;
}

/** The question in words: "After reading example.com, the Assistant wants to read your clipboard." */
export const privateReadReason = ({ kind, source }) => `After reading ${source}, the Assistant wants to ${WANTS[kind]}.`;
