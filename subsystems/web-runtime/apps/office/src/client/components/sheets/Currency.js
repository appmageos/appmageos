import { contractError } from "@appmage/app-sdk";
import { sessionFormatsTag } from "@appmage/app-sdk/region-formats";

/** The money of a country (ISO 4217), for "Dates, numbers and currency" in Settings. A country that isn't here has to be named. */
const EURO = "AD AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MC ME MT NL PT SI SK SM VA XK";
const OTHERS = "AE:AED AR:ARS AU:AUD BD:BDT BH:BHD BO:BOB BR:BRL CA:CAD CH:CHF CL:CLP CN:CNY CO:COP CR:CRC CZ:CZK DK:DKK DO:DOP DZ:DZD EC:USD EG:EGP GB:GBP GT:GTQ HK:HKD HN:HNL HU:HUF ID:IDR IL:ILS IN:INR IQ:IQD IS:ISK JO:JOD JP:JPY KE:KES KR:KRW KW:KWD LB:LBP LI:CHF LK:LKR LY:LYD MA:MAD MX:MXN MY:MYR NG:NGN NI:NIO NO:NOK NP:NPR NZ:NZD OM:OMR PA:PAB PE:PEN PH:PHP PK:PKR PL:PLN PR:USD PY:PYG QA:QAR RO:RON RS:RSD RU:RUB SA:SAR SD:SDG SE:SEK SG:SGD SV:USD SY:SYP TH:THB TN:TND TR:TRY TW:TWD UA:UAH US:USD UY:UYU VE:VES VN:VND YE:YER ZA:ZAR";
const MONEY = new Map([...EURO.split(" ").map(country => [country, "EUR"]), ...OTHERS.split(" ").map(pair => pair.split(":"))]);

/** The currency of the person's region; US dollars as long as no region is chosen, null when its currency isn't known here. */
export function regionCurrency(tag = sessionFormatsTag()) {
  const country = /-([A-Z]{2})$/u.exec(tag || "")?.[1];
  return country ? MONEY.get(country) || null : "USD";
}

/** The number format of an amount in this currency, with the sign where the person's region writes it. */
export function currencyPattern(code = regionCurrency(), tag = sessionFormatsTag()) {
  const currency = code?.toUpperCase();
  if (!currency || !Intl.supportedValuesOf("currency").includes(currency)) throw contractError("CURRENCY_UNKNOWN", "Name the currency by its three letters, such as EUR or INR");
  const parts = new Intl.NumberFormat(tag || "en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).formatToParts(1), at = type => parts.findIndex(part => part.type === type);
  const digits = parts[at("fraction")]?.value.length || 0, sign = `"${parts[at("currency")].value.replace(/["\u200e\u200f\u061c]/gu, "")}"`, amount = `#,##0${digits ? `.${"0".repeat(digits)}` : ""}`;
  const isBefore = at("currency") < at("integer"), gap = parts.some(({ type, value }, index) => type === "literal" && /\s/u.test(value) && Math.abs(index - at("currency")) === 1) ? " " : "";
  return isBefore ? `${sign}${gap}${amount}` : `${amount}${gap}${sign}`;
}
