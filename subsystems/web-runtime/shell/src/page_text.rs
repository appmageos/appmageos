//! Values that go into a page the shell writes. A script gets a value as JSON (`js`), markup gets it
//! escaped (`html`), a style gets a colour or a filter and nothing else (`style_value`). Text is never
//! put between quotes by hand; scripts/check-shell-bridge.mjs holds that for every script and page
//! made with `format!`.

use serde::Serialize;

/// `value` as a script expression, also inside a `<script>` element.
pub fn js<T: Serialize + ?Sized>(value: &T) -> String {
    let json = serde_json::to_string(value).unwrap_or_else(|_| "null".to_string());
    let mut out = String::with_capacity(json.len());
    for c in json.chars() {
        // These only occur inside JSON's strings, so the escape reads back as the same character.
        if matches!(c, '<' | '>' | '&' | '\u{2028}' | '\u{2029}') {
            out.push_str(&format!("\\u{:04x}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// `value` as text between tags or inside a quoted attribute.
pub fn html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// `value` when it can only be the value of one style property: a colour, a gradient, a filter
/// (`rgba(24, 24, 24, .9)`, `color-mix(in srgb, #fff 20%, black)`, `blur(20px)`). Nothing that ends the
/// declaration, opens a string or a comment, or names an address.
pub fn style_value(value: &str) -> Option<&str> {
    let value = value.trim();
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, ' ' | '#' | '(' | ')' | ',' | '.' | '%' | '/' | '-' | '+');
    if value.is_empty() || value.len() > 200 || !value.chars().all(plain) || value.to_ascii_lowercase().contains("url(") {
        return None;
    }
    let mut open = 0i32;
    for c in value.chars() {
        open += match c { '(' => 1, ')' => -1, _ => 0 };
        if open < 0 {
            return None;
        }
    }
    (open == 0).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_script_value_reads_back_as_itself_and_cannot_end_its_script() {
        let text = "a\"b\\c\n</script><!-- & \u{2028} é";
        let out = js(text);
        assert_eq!(serde_json::from_str::<String>(&out).unwrap(), text);
        assert!(!out.contains('<') && !out.contains('>') && !out.contains('\u{2028}'));
        assert_eq!(js(&serde_json::json!({ "x": [1, true, null] })), "{\"x\":[1,true,null]}");
        assert_eq!(js(&true), "true");
    }

    #[test]
    fn a_style_value_is_one_value() {
        for good in ["#e64612", "rgba(24, 24, 24, 0.90)", "blur(20px)", "color-mix(in srgb, #fff 20%, black)", "rgb(0 0 0 / 50%)", " Canvas "] {
            assert_eq!(style_value(good), Some(good.trim()), "{good}");
        }
        for bad in ["", "red; color: blue", "red } body { color: red", "</style><b>", "url(x)", "URL(x)", "rgba(1,2", "red)", "\"x\"", "/* */", "a\\b", "red\ncolor", &"a".repeat(201)] {
            assert_eq!(style_value(bad), None, "{bad}");
        }
    }
}
