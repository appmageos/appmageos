//! Spell check in the Browser's text fields (B-SPELL in the Browser's docs/usage.md). WebKit underlines
//! the words. Its suggestions come only as items of its own menu, without their text, and the
//! Browser draws its own menu; so they are asked here from the same library and dictionaries
//! (enchant with hunspell, which WebKitGTK uses itself).
use std::ffi::{c_char, c_int, CStr, CString};
use std::ptr::NonNull;

#[repr(C)]
struct Broker {
    _opaque: [u8; 0],
}
#[repr(C)]
struct Dict {
    _opaque: [u8; 0],
}

#[link(name = "enchant-2")]
unsafe extern "C" {
    fn enchant_broker_init() -> *mut Broker;
    fn enchant_broker_request_dict(broker: *mut Broker, tag: *const c_char) -> *mut Dict;
    fn enchant_dict_check(dict: *mut Dict, word: *const c_char, len: isize) -> c_int;
    fn enchant_dict_suggest(dict: *mut Dict, word: *const c_char, len: isize, count: *mut usize) -> *mut *mut c_char;
    fn enchant_dict_free_string_list(dict: *mut Dict, list: *mut *mut c_char);
    fn enchant_dict_add(dict: *mut Dict, word: *const c_char, len: isize);
}

const MOST_GUESSES: usize = 5;
const LONGEST_WORD: usize = 64;

/// The dictionaries of the system's language. A word is right when one of them knows it: American and
/// British English (en_AU has the British forms), and English in Spanish text. A language without a
/// dictionary has no spell check: an English one would underline every word of it.
pub fn dictionaries(language: &str) -> &'static [&'static str] {
    match language.split(['-', '_', '.']).next().unwrap_or("") {
        "en" => &["en_US", "en_AU"],
        "es" => &["es", "en_US", "en_AU"],
        _ => &[],
    }
}

pub fn apply(context: &webkit6::WebContext, language: &str, wanted: bool) {
    let languages = dictionaries(language);
    let on = wanted && !languages.is_empty();
    if on {
        context.set_spell_checking_languages(languages);
    }
    context.set_spell_checking_enabled(on);
}

fn word(text: &str) -> Option<CString> {
    let plain = !text.is_empty() && text.chars().count() <= LONGEST_WORD && !text.chars().any(|c| c.is_whitespace() || c.is_control());
    plain.then(|| CString::new(text).ok()).flatten()
}

/// Opened once, on the first right-click in a text field; both live as long as the process.
fn open(language: &str) -> Vec<NonNull<Dict>> {
    thread_local! {
        static BROKER: Option<NonNull<Broker>> = NonNull::new(unsafe { enchant_broker_init() });
    }
    BROKER.with(|broker| {
        let Some(broker) = broker else { return Vec::new() };
        // A second request for a dictionary gives the one that is open.
        dictionaries(language).iter().filter_map(|tag| {
            let tag = CString::new(*tag).ok()?;
            NonNull::new(unsafe { enchant_broker_request_dict(broker.as_ptr(), tag.as_ptr()) })
        }).collect()
    })
}

/// The suggestions for a word that no dictionary knows; nothing for a word that is right.
pub fn guesses(language: &str, text: &str) -> Option<Vec<String>> {
    let word = word(text)?;
    let dicts = open(language);
    // 0: known. Below 0: the dictionary could not say, so the word is not called wrong.
    if dicts.is_empty() || dicts.iter().any(|dict| unsafe { enchant_dict_check(dict.as_ptr(), word.as_ptr(), -1) } <= 0) {
        return None;
    }
    let mut all: Vec<String> = Vec::new();
    for dict in dicts {
        let mut count = 0usize;
        unsafe {
            let list = enchant_dict_suggest(dict.as_ptr(), word.as_ptr(), -1, &mut count);
            if list.is_null() {
                continue;
            }
            for index in 0..count {
                let guess = CStr::from_ptr(*list.add(index)).to_string_lossy().into_owned();
                if all.len() < MOST_GUESSES && !all.contains(&guess) {
                    all.push(guess);
                }
            }
            enchant_dict_free_string_list(dict.as_ptr(), list);
        }
    }
    Some(all)
}

/// Keeps the word in the person's own list, which WebKit reads too.
pub fn learn(language: &str, text: &str) -> bool {
    let (Some(word), Some(dict)) = (word(text), open(language).into_iter().next()) else { return false };
    unsafe { enchant_dict_add(dict.as_ptr(), word.as_ptr(), -1) };
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_language_without_a_dictionary_has_no_spell_check() {
        assert_eq!(dictionaries("en-GB"), ["en_US", "en_AU"]);
        assert_eq!(dictionaries("es_MX.UTF-8")[0], "es");
        for language in ["ar", "ta", "hi", ""] {
            assert!(dictionaries(language).is_empty());
            assert_eq!(guesses(language, "wrnog"), None);
        }
    }

    #[test]
    fn only_a_single_word_reaches_the_dictionary() {
        assert!(word("naïve").is_some() && word("don't").is_some());
        assert!(word("").is_none() && word("two words").is_none() && word("a\0b").is_none() && word(&"a".repeat(65)).is_none());
    }
}
