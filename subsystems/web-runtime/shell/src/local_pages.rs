//! Pages opened from a file: they load nothing from the web by themselves (B-SEC-5).
//!
//! A page on this computer may have been written by anyone: a person, a program, the Assistant, a
//! download. A content filter, attached to every tab before its first load, blocks each web request
//! made while a `file:` page is shown; the page asks and the person allows it for that file, in this
//! window. Links the person follows open as usual. The filter names the page by its address, so there
//! is nothing to switch on or off as a tab moves between pages.

use gtk4::glib;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, HashMap};
use webkit6::prelude::*;

/// Finds what a file's page wants from the web and names the hosts once, from the Browser's own
/// script world. A page with a script of its own from a file may ask for anything, so it counts too.
pub const REMOTE_CONTENT_SCRIPT: &str = r##"if (location.protocol === "file:") {
    const hosts = new Set();
    let told = false, linked = false;
    const note = (value) => {
        for (const found of String(value || "").matchAll(/\b(?:https?|wss?):\/\/([^\s\/"'`<>()\\?#,;]+)/giu)) {
            if (!/^(?:www\.)?w3\.org$/iu.test(found[1])) hosts.add(found[1].slice(0, 80));
        }
    };
    const tell = () => {
        if (told || (!hosts.size && !linked)) return;
        told = true;
        window.webkit.messageHandlers.web_content.postMessage(JSON.stringify([...hosts].slice(0, 5)));
    };
    const look = () => {
        for (const el of document.querySelectorAll("[src], [srcset], [poster], object[data], link[href], image")) {
            if (el.matches("link") && !/stylesheet|icon|preload|modulepreload|manifest/iu.test(el.rel)) continue;
            for (const name of ["src", "srcset", "poster", "data"]) note(el.getAttribute(name));
            if (el.matches("link, image")) note(el.getAttribute("href"));
            if (el.matches("script[src]")) linked = true;
        }
        for (const el of document.querySelectorAll("style, script:not([src])")) note(el.textContent);
        for (const el of document.querySelectorAll("[style]")) note(el.getAttribute("style"));
        tell();
    };
    addEventListener("error", (event) => { if (event.target?.getAttribute) { note(event.target.src || event.target.href); tell(); } }, true);
    look();
    addEventListener("load", look);
}"##;

/// The page's own address, without its query and fragment.
pub fn page_of(uri: &str) -> &str {
    uri.split(['?', '#']).next().unwrap_or_default()
}

pub fn is_local(uri: &str) -> bool {
    uri.trim_start().get(..5).is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:"))
}

fn is_web(uri: &str) -> bool {
    uri.split(':').next().is_some_and(|scheme| ["http", "https", "ws", "wss"].iter().any(|web| scheme.trim().eq_ignore_ascii_case(web)))
}

/// The filter's rules: block the web for `file:` pages, except the ones the person allowed.
pub fn rules<'a>(allowed: impl IntoIterator<Item = &'a str>) -> String {
    let block = |scheme: &str| serde_json::json!({
        "trigger": { "url-filter": scheme, "if-top-url": ["^file:"], "top-url-filter-is-case-sensitive": true },
        "action": { "type": "block" }
    });
    let mut rules = vec![block("^https?:"), block("^wss?:")];
    let pages: Vec<String> = allowed.into_iter().flat_map(|page| {
        let exact: String = page.chars().flat_map(|c| {
            r"\^$.*+?()[]{}|/".contains(c).then_some('\\').into_iter().chain(std::iter::once(c))
        }).collect();
        [format!("^{exact}$"), format!("^{exact}[?#]")]
    }).collect();
    if !pages.is_empty() {
        rules.push(serde_json::json!({
            "trigger": { "url-filter": ".*", "if-top-url": pages, "top-url-filter-is-case-sensitive": true },
            "action": { "type": "ignore-previous-rules" }
        }));
    }
    serde_json::Value::Array(rules).to_string()
}

/// Whether a navigation away from a `file:` page is the page's own doing: no click, no redirect of a
/// load that was let through, no address the Browser opened, no history entry.
pub fn leaves_by_itself(source: &str, target: &str, gesture: bool, redirect: bool, history: bool, chosen: Option<&str>) -> bool {
    let opened = || chosen.is_some_and(|address| matches!((url::Url::parse(address), url::Url::parse(target)), (Ok(a), Ok(b)) if a == b));
    is_local(source) && is_web(target) && !gesture && !redirect && !history && !opened()
}

/// One window's `file:` pages.
#[derive(Default)]
pub struct LocalPages {
    filter: RefCell<Option<webkit6::UserContentFilter>>,
    failed: Cell<bool>,
    allowed: RefCell<BTreeSet<String>>,
    /// Loads of files that came before the filter was ready.
    waiting: RefCell<Vec<webkit6::PolicyDecision>>,
    /// Questions shown: request id -> (tab, page).
    asked: RefCell<HashMap<String, (String, String)>>,
    /// The address the Browser opened last (open_in_tab).
    pub chosen: RefCell<Option<String>>,
}

impl LocalPages {
    /// Compiles the filter for what is allowed now; `done` puts it on the window's tabs (`apply`).
    pub fn compile(&self, done: impl FnOnce(Result<webkit6::UserContentFilter, glib::Error>) + 'static) {
        let folder = glib::user_runtime_dir().join("appmage-page-filters");
        let store = webkit6::UserContentFilterStore::new(&folder.to_string_lossy());
        let rules = rules(self.allowed.borrow().iter().map(String::as_str));
        let id = format!("local-pages-{}", uuid::Uuid::new_v4());
        store.save(&id, &glib::Bytes::from_owned(rules.into_bytes()), None::<&gtk4::gio::Cancellable>, done);
    }

    /// The compiled filter replaces the last one on every tab; loads that waited for it go on.
    pub fn apply(&self, compiled: Result<webkit6::UserContentFilter, glib::Error>, tabs: &[webkit6::UserContentManager]) {
        let waiting = self.waiting.take();
        match compiled {
            Ok(filter) => {
                let last = self.filter.replace(Some(filter.clone()));
                for tab in tabs {
                    tab.add_filter(&filter);
                    if let Some(last) = &last { tab.remove_filter(last); }
                }
                waiting.iter().for_each(|decision| decision.use_());
            }
            Err(error) => {
                eprintln!("[Browser] the filter for pages from files was not made: {error}");
                self.failed.set(self.filter.borrow().is_none());
                waiting.iter().for_each(|decision| decision.ignore());
            }
        }
    }

    pub fn attach(&self, tab: &webkit6::UserContentManager) {
        if let Some(filter) = self.filter.borrow().as_ref() { tab.add_filter(filter); }
    }

    /// Holds a file's load until the filter is there. True: the decision is taken care of.
    pub fn hold(&self, target: &str, decision: &webkit6::PolicyDecision) -> bool {
        if !is_local(target) || self.filter.borrow().is_some() { return false; }
        if self.failed.get() { decision.ignore(); } else { self.waiting.borrow_mut().push(decision.clone()); }
        true
    }

    pub fn is_allowed(&self, uri: &str) -> bool {
        self.allowed.borrow().contains(page_of(uri))
    }

    /// A new question for this tab's page, or None when it is answered or already shown.
    pub fn ask(&self, tab: &str, uri: &str) -> Option<String> {
        if !is_local(uri) || self.is_allowed(uri) { return None; }
        let question = (tab.to_string(), page_of(uri).to_string());
        let mut asked = self.asked.borrow_mut();
        if asked.values().any(|open| *open == question) { return None; }
        let id = format!("local_{}", uuid::Uuid::new_v4());
        asked.insert(id.clone(), question);
        Some(id)
    }

    /// The person's answer. Some(tab, page) when the page may now load from the web.
    pub fn answer(&self, id: &str, allow: bool) -> Option<(String, String)> {
        let (tab, page) = self.asked.borrow_mut().remove(id)?;
        if !allow { return None; }
        self.allowed.borrow_mut().insert(page.clone());
        Some((tab, page))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_files_page_leaves_for_the_web_only_when_the_person_or_the_browser_does_it() {
        let (file, web) = ("file:///home/u/report.html", "https://example.org/?q=1");
        assert!(leaves_by_itself(file, web, false, false, false, None));
        assert!(leaves_by_itself("FILE:///home/u/report.html", "HTTPS://example.org/", false, false, false, Some("https://other.example/")));
        assert!(!leaves_by_itself(file, web, true, false, false, None), "a click");
        assert!(!leaves_by_itself(file, web, false, true, false, None), "a redirect");
        assert!(!leaves_by_itself(file, web, false, false, true, None), "Back");
        assert!(!leaves_by_itself(file, web, false, false, false, Some("https://example.org/?q=1")), "typed");
        assert!(!leaves_by_itself("https://example.org/", web, false, false, false, None), "not a file");
        assert!(!leaves_by_itself(file, "file:///home/u/b.html", false, false, false, None));
    }

    #[test]
    fn the_filter_names_the_web_and_exactly_the_allowed_pages() {
        let all: serde_json::Value = serde_json::from_str(&rules([])).unwrap();
        assert_eq!(all.as_array().unwrap().len(), 2, "nothing allowed, no exception");
        let one: serde_json::Value = serde_json::from_str(&rules(["file:///home/u/a.b (1).html"])).unwrap();
        assert_eq!(one[2]["action"]["type"], "ignore-previous-rules");
        assert_eq!(one[2]["trigger"]["if-top-url"][0], r"^file:\/\/\/home\/u\/a\.b \(1\)\.html$");
        assert_eq!(one[2]["trigger"]["if-top-url"][1], r"^file:\/\/\/home\/u\/a\.b \(1\)\.html[?#]");
        for rule in &all.as_array().unwrap()[..] {
            assert!(!rule["trigger"]["url-filter"].as_str().unwrap().contains('|'), "WebKit's filter has no alternatives");
        }
    }

    #[test]
    fn a_page_is_asked_about_once_and_allowed_by_its_own_answer_only() {
        let pages = LocalPages::default();
        let id = pages.ask("t1", "file:///home/u/a.html?x#y").unwrap();
        assert!(pages.ask("t1", "file:///home/u/a.html").is_none(), "already shown");
        assert!(pages.ask("t1", "https://example.org/").is_none());
        assert!(pages.answer("other", true).is_none());
        assert!(pages.answer(&id, false).is_none() && !pages.is_allowed("file:///home/u/a.html"));
        let id = pages.ask("t1", "file:///home/u/a.html").unwrap();
        assert_eq!(pages.answer(&id, true).unwrap(), ("t1".into(), "file:///home/u/a.html".into()));
        assert!(pages.is_allowed("file:///home/u/a.html#part") && !pages.is_allowed("file:///home/u/b.html"));
    }

    /// The parts of browser.rs only a live WebKit can run.
    #[test]
    fn every_tab_has_the_filter_and_asks_before_a_load() {
        let source = include_str!("browser.rs");
        let tab = source.split_once("\nfn create_content_tab(").unwrap().1.split_once("\nthread_local! {").unwrap().0;
        assert!(tab.find("local_pages.attach(&content_cm)").expect("each tab gets the filter") < tab.find("WebView::builder()").unwrap());
        let policy = tab.split_once("content_wv.connect_decide_policy(").unwrap().1.split_once("content_wv.connect_local(\"create\"").unwrap().0;
        assert!(policy.find("local_pages.hold(").unwrap() < policy.find("decide_response(").unwrap());
        assert!(policy.find("leaves_by_itself(").unwrap() < policy.find("decide_response(").unwrap());
    }
}
