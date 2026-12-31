// Finding contacts by what is typed on a dial pad: part of a number, however it is written, or a name spelled with the
// letters on the keys (2 = ABC … 9 = WXYZ).

const KEY_OF = Object.fromEntries(["abc", "def", "ghi", "jkl", "mno", "pqrs", "tuv", "wxyz"].flatMap((letters, index) => [...letters].map(letter => [letter, String(index + 2)])));

/** The digits of a typed number ("+1 (202) 555" -> "1202555"); "" when it is not one. */
export const typedDigits = text => (/^[\d\s()+.\-/]+$/u.test(text) ? text.replace(/\D/gu, "") : "");

/** True when a contact's number holds these digits, whatever stands between them. */
export const numberHas = (phone, digits) => [phone.value, phone.valueNormalized].some(value => String(value || "").replace(/\D/gu, "").includes(digits));

/** A name as keys: "Zoë B" -> "963 2". Letters that are on no key stay as they are. */
export const keypadDigits = name => Array.from(String(name || "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, ""), letter => KEY_OF[letter] || letter).join("");
