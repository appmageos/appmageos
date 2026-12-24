//! How a page reaches the shell.
//!
//! WebKit offers a script message handler to every frame that runs in the handler's script world, and
//! says neither which frame nor which origin a message came from. So no handler is registered in the
//! page's own world. Each one lives in the shell's private world (`WORLD`), where only the shell's own
//! scripts run, together with a small relay. The relay is started in the top frame only, and only
//! while the document is one of the origins the view was made for. It passes on what the page's own
//! `window.webkit.messageHandlers.<name>.postMessage()` says; that object is made by a second script
//! under the same two conditions. A widget, a preview, a mail body or a page of another site has
//! neither, and calls nothing.
//!
//! `register` and `register_with_reply` are the only ways to add a handler
//! (scripts/check-shell-bridge.mjs). Who may use an action of the `desktop` channel is decided in
//! bridge_policy.rs.

use webkit6::{UserContentInjectedFrames, UserContentManager, UserScript, UserScriptInjectionTime};

/// The private script world. Pages cannot name it, enter it or see what is in it.
pub const WORLD: &str = "appmage-shell";

/// The origins of a view that shows the system's own pages.
pub fn system_origins() -> Vec<String> {
    crate::tab_policy::SYSTEM_ORIGINS.iter().map(|origin| origin.to_string()).collect()
}

/// Both halves start with this: the top frame of a document of the view's own origins, or nothing.
fn guard(origins: &[String]) -> String {
    format!("if (window !== window.top || !{}.includes(location.origin)) return;", crate::page_text::js(origins))
}

/// Private world: page event -> native handler, and the answer back where there is one.
fn relay_script(name: &str, origins: &[String], replies: bool) -> String {
    let name_json = crate::page_text::js(name);
    let send = if replies {
        "const { id, body } = JSON.parse(event.detail);
    const answer = (result) => window.dispatchEvent(new CustomEvent(`appmage-native-reply:${name}`, { detail: JSON.stringify({ id, ...result }) }));
    handler.postMessage(body).then((value) => answer({ value }), (error) => answer({ error: String(error?.message || error) }));"
    } else {
        "handler.postMessage(event.detail);"
    };
    format!(
        "(() => {{
  {guard}
  const name = {name_json};
  const handler = window.webkit?.messageHandlers?.[name];
  if (!handler) return;
  window.addEventListener(`appmage-native:${{name}}`, (event) => {{
    if (typeof event.detail !== 'string') return;
    {send}
  }});
}})();",
        guard = guard(origins)
    )
}

/// Page world: the `window.webkit.messageHandlers.<name>` that the clients call.
fn page_script(name: &str, origins: &[String], replies: bool) -> String {
    let name_json = crate::page_text::js(name);
    let post = if replies {
        "const waiting = new Map();
  let next = 1;
  window.addEventListener(`appmage-native-reply:${name}`, (event) => {
    const { id, value, error } = JSON.parse(event.detail);
    const entry = waiting.get(id);
    waiting.delete(id);
    if (error !== undefined) entry?.reject(new Error(error)); else entry?.resolve(value);
  });
  const postMessage = (body) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    send(JSON.stringify({ id, body: text(body) }));
  });"
    } else {
        "const postMessage = (body) => send(text(body));"
    };
    format!(
        "(() => {{
  {guard}
  const name = {name_json};
  const text = (body) => typeof body === 'string' ? body : JSON.stringify(body);
  const send = (detail) => {{ window.dispatchEvent(new CustomEvent(`appmage-native:${{name}}`, {{ detail }})); }};
  {post}
  if (!window.webkit) Object.defineProperty(window, 'webkit', {{ value: {{ messageHandlers: {{}} }} }});
  Object.defineProperty(window.webkit.messageHandlers, name, {{ value: Object.freeze({{ postMessage }}), enumerable: true }});
}})();",
        guard = guard(origins)
    )
}

fn add_scripts(content_manager: &UserContentManager, name: &str, origins: &[String], replies: bool) {
    let (frames, start) = (UserContentInjectedFrames::TopFrame, UserScriptInjectionTime::Start);
    content_manager.add_script(&UserScript::for_world(&relay_script(name, origins, replies), frames, start, WORLD, &[], &[]));
    content_manager.add_script(&UserScript::new(&page_script(name, origins, replies), frames, start, &[], &[]));
}

/// Adds the channel `name` for the top document of `origins`; `on_message` gets the text it sends.
pub fn register(content_manager: &UserContentManager, name: &str, origins: &[String], on_message: impl Fn(&str) + 'static) {
    content_manager.register_script_message_handler(name, Some(WORLD));
    content_manager.connect_script_message_received(Some(name), move |_, value| on_message(&value.to_string()));
    add_scripts(content_manager, name, origins, false);
}

/// The same for a channel whose `postMessage()` gives a promise of the text `on_message` answers.
pub fn register_with_reply<F>(content_manager: &UserContentManager, name: &str, origins: &[String], on_message: impl Fn(&str) -> F + 'static)
where
    F: std::future::Future<Output = String> + 'static,
{
    content_manager.register_script_message_handler_with_reply(name, WORLD);
    content_manager.connect_script_message_with_reply_received(Some(name), move |_, value, reply| {
        let Some(context) = value.context() else {
            reply.return_error_message("the page is gone");
            return true;
        };
        let (answer, reply) = (on_message(&value.to_string()), reply.clone());
        gtk4::glib::spawn_future_local(async move {
            reply.return_value(&webkit6::javascriptcore::Value::new_string(&context, Some(&answer.await)));
        });
        true
    });
    add_scripts(content_manager, name, origins, true);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_halves_start_only_in_the_top_document_of_the_views_own_origins() {
        let guard = r#"if (window !== window.top || !["http://localhost:7070","http://127.0.0.1:7070"].includes(location.origin)) return;"#;
        for replies in [false, true] {
            for script in [relay_script("desktop", &system_origins(), replies), page_script("desktop", &system_origins(), replies)] {
                let body = script.strip_prefix("(() => {\n  ").expect("one function");
                assert!(body.starts_with(guard), "the check comes before anything else: {script}");
            }
        }
        let app = relay_script("appmageWindow", &["http://abc.app.localhost:7070".to_string()], false);
        assert!(app.contains(r#"!["http://abc.app.localhost:7070"].includes(location.origin)"#) && !app.contains("localhost:7070\",\"http://127"), "an app's window serves the app's origin only");
    }

    /// WebKit reads a missing world as the page's own, where every frame finds the handler.
    #[test]
    fn no_handler_is_registered_in_the_pages_own_world() {
        for (name, text) in crate::bridge_policy::shell_sources() {
            for (at, found) in text.match_indices("register_script_message_handler") {
                let call: String = text[at + found.len()..].chars().take(120).collect();
                assert!(!call.contains("None") && !call.contains("null()"), "{name}: {found}{call}");
            }
        }
    }
}
