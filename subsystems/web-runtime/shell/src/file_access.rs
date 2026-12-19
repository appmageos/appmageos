use crate::disk_queue::DiskQueue;
use gtk4::gio;
use gtk4::glib;
use gtk4::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use uuid::Uuid;
use webkit6::prelude::*;
use webkit6::{
    javascriptcore, URISchemeResponse, UserContentInjectedFrames, UserContentManager,
    UserScript, UserScriptInjectionTime, WebContext, WebView,
};

const SCHEME: &str = "appmage-fs";
const MAX_LIST_ENTRIES: usize = 1000;
const MAX_CONTROL_READ: usize = 1024 * 1024;

#[derive(Clone, Debug)]
struct ResourceGrant {
    owner_view: usize,
    path: PathBuf,
    file: Option<Arc<File>>,
    readable: bool,
    writable: bool,
    directory: bool,
}

#[derive(Clone, Debug)]
pub struct FileAccessPolicy {
    roots: Vec<PathBuf>,
    writable: bool,
    /// Set when the app view is gone: an `open` still under way must not leave a grant behind.
    closed: Arc<AtomicBool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ResourceDescriptor {
    handle: String,
    display_name: String,
    kind: &'static str,
    size: u64,
    readable: bool,
    writable: bool,
    resource_url: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirectoryEntry {
    name: String,
    kind: &'static str,
    size: u64,
    hidden: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BridgeRequest {
    action: String,
    path: Option<String>,
    handle: Option<String>,
    writable: Option<bool>,
    offset: Option<u64>,
    length: Option<usize>,
    data: Option<String>,
}

static RESOURCES: OnceLock<Mutex<HashMap<String, ResourceGrant>>> = OnceLock::new();
// Contexts the appmage-fs scheme is registered on: the default one and the external apps' one
// (external_app.rs), each once.
static REGISTERED_CONTEXTS: OnceLock<Mutex<Vec<usize>>> = OnceLock::new();

fn resources() -> &'static Mutex<HashMap<String, ResourceGrant>> {
    RESOURCES.get_or_init(|| Mutex::new(HashMap::new()))
}

impl FileAccessPolicy {
    pub fn for_app(app_id: &str) -> Self {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
        let (roots, writable) = match app_id {
            "org.appmage.Files" | "org.appmage.FileManager" => (vec![PathBuf::from("/")], true),
            "org.appmage.TextEditor" | "org.appmage.Photos" | "org.appmage.Draw" => (vec![home], true),
            _ => (Vec::new(), false),
        };
        Self { roots, writable, closed: Arc::default() }
    }

    #[cfg(test)]
    fn scoped(_app_id: &str, roots: Vec<PathBuf>, writable: bool) -> Self {
        Self { roots, writable, closed: Arc::default() }
    }

    fn authorize(&self, requested: &Path, write: bool) -> Result<PathBuf, String> {
        if self.roots.is_empty() {
            return Err("filesystem capability is not granted".into());
        }
        if write && !self.writable {
            return Err("write capability is not granted".into());
        }
        let canonical = requested.canonicalize().map_err(|_| "resource does not exist")?;
        let allowed = self.roots.iter().any(|root| {
            root.canonicalize().map(|root| canonical.starts_with(root)).unwrap_or(false)
        });
        if !allowed {
            return Err("resource is outside the granted roots".into());
        }
        Ok(canonical)
    }

    fn open(&self, owner_view: usize, path: &str, writable: bool) -> Result<ResourceDescriptor, String> {
        let canonical = self.authorize(Path::new(path), writable)?;
        let metadata = fs::metadata(&canonical).map_err(|error| error.to_string())?;
        let file = if metadata.is_file() {
            Some(Arc::new(
                OpenOptions::new()
                    .read(true)
                    .write(writable && self.writable)
                    .open(&canonical)
                    .map_err(|error| error.to_string())?,
            ))
        } else {
            None
        };
        let handle = Uuid::new_v4().to_string();
        let grant = ResourceGrant {
            owner_view,
            path: canonical.clone(),
            file,
            readable: true,
            writable: writable && self.writable,
            directory: metadata.is_dir(),
        };
        let mut registry = resources().lock().map_err(|_| "resource registry unavailable")?;
        if self.closed.load(Ordering::SeqCst) {
            return Err("the app view is closed".into());
        }
        registry.insert(handle.clone(), grant);
        drop(registry);
        Ok(ResourceDescriptor {
            handle: handle.clone(),
            display_name: canonical.file_name().and_then(|name| name.to_str()).unwrap_or("/").to_string(),
            kind: if metadata.is_dir() { "directory" } else { "file" },
            size: metadata.len(),
            readable: true,
            writable: writable && self.writable,
            resource_url: format!("{SCHEME}://resource/{handle}"),
        })
    }
}

fn owned_grant(owner_view: usize, handle: &str) -> Result<ResourceGrant, String> {
    let registry = resources().lock().map_err(|_| "resource registry unavailable")?;
    let grant = registry.get(handle).cloned().ok_or("unknown resource handle")?;
    if grant.owner_view != owner_view {
        return Err("resource handle belongs to a different app view".into());
    }
    Ok(grant)
}

fn list_directory(owner_view: usize, handle: &str) -> Result<Vec<DirectoryEntry>, String> {
    let grant = owned_grant(owner_view, handle)?;
    if !grant.directory || !grant.readable {
        return Err("resource is not a readable directory".into());
    }
    let mut result = Vec::new();
    for entry in fs::read_dir(grant.path).map_err(|error| error.to_string())?.take(MAX_LIST_ENTRIES) {
        let entry = entry.map_err(|error| error.to_string())?;
        let metadata = entry.metadata().map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        result.push(DirectoryEntry {
            hidden: name.starts_with('.'),
            name,
            kind: if metadata.is_dir() { "directory" } else if metadata.is_file() { "file" } else { "other" },
            size: metadata.len(),
        });
    }
    result.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
    Ok(result)
}

fn read_control(owner_view: usize, handle: &str, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    let grant = owned_grant(owner_view, handle)?;
    if grant.directory || !grant.readable {
        return Err("resource is not a readable file".into());
    }
    let length = length.min(MAX_CONTROL_READ);
    let mut file = grant.file.ok_or("resource descriptor is unavailable")?
        .try_clone().map_err(|error| error.to_string())?;
    file.seek(SeekFrom::Start(offset)).map_err(|error| error.to_string())?;
    let mut data = vec![0; length];
    let count = file.read(&mut data).map_err(|error| error.to_string())?;
    data.truncate(count);
    Ok(data)
}

fn atomic_write(grant: ResourceGrant, handle: &str, data: &[u8]) -> Result<(), String> {
    let owner_view = grant.owner_view;
    if grant.directory || !grant.writable {
        return Err("resource is not writable".into());
    }
    let parent = grant.path.parent().ok_or("resource has no parent")?;
    let original_permissions = fs::metadata(&grant.path).map_err(|error| error.to_string())?.permissions();
    let temp = parent.join(format!(".appmage-write-{}.tmp", Uuid::new_v4()));
    let result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new().create_new(true).write(true).open(&temp).map_err(|error| error.to_string())?;
        file.set_permissions(original_permissions).map_err(|error| error.to_string())?;
        file.write_all(data).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
        fs::rename(&temp, &grant.path).map_err(|error| error.to_string())?;
        let replacement = OpenOptions::new().read(true).write(true).open(&grant.path)
            .map_err(|error| error.to_string())?;
        let mut registry = resources().lock().map_err(|_| "resource registry unavailable".to_string())?;
        if let Some(current) = registry.get_mut(handle).filter(|current| current.owner_view == owner_view) {
            current.file = Some(Arc::new(replacement));
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn response(value: Result<Value, String>) -> String {
    match value {
        Ok(result) => json!({ "ok": true, "result": result }).to_string(),
        Err(error) => json!({ "ok": false, "error": { "code": "FS_ERROR", "message": error } }).to_string(),
    }
}

/// `kept`: the grant a write had when the page asked for it. It counts once the view is closed, so
/// closing a window right after Save does not lose the save.
fn handle_request(policy: &FileAccessPolicy, owner_view: usize, request: BridgeRequest, kept: Option<ResourceGrant>) -> String {
    response(match request.action.as_str() {
        "open" => policy
            .open(owner_view, request.path.as_deref().unwrap_or_default(), request.writable.unwrap_or(false))
            .and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string())),
        "list" => list_directory(owner_view, request.handle.as_deref().unwrap_or_default())
            .and_then(|value| serde_json::to_value(value).map_err(|error| error.to_string())),
        "readRange" => read_control(
            owner_view,
            request.handle.as_deref().unwrap_or_default(),
            request.offset.unwrap_or(0),
            request.length.unwrap_or(64 * 1024),
        ).map(|data| json!({ "bytes": data })),
        "writeAtomic" => {
            let handle = request.handle.as_deref().unwrap_or_default();
            owned_grant(owner_view, handle)
                .or_else(|error| kept.filter(|_| policy.closed.load(Ordering::SeqCst)).ok_or(error))
                .and_then(|grant| atomic_write(grant, handle, request.data.as_deref().unwrap_or_default().as_bytes()))
                .map(|_| json!({ "committed": true }))
        }
        "release" => {
            let handle = request.handle.as_deref().unwrap_or_default();
            match owned_grant(owner_view, handle) {
                Ok(_) => {
                    match resources().lock() {
                        Ok(mut registry) => {
                            registry.remove(handle);
                            Ok(json!({ "released": true }))
                        }
                        Err(_) => Err("resource registry unavailable".into()),
                    }
                }
                Err(error) => Err(error),
            }
        }
        _ => Err("unknown filesystem action".into()),
    })
}

/// The requests of one app view, done one after the other away from the main thread.
struct Requests {
    policy: FileAccessPolicy,
    owner_view: usize,
    disk: DiskQueue,
}

impl Requests {
    fn new(policy: FileAccessPolicy, owner_view: usize) -> Self {
        Self { policy, owner_view, disk: DiskQueue::new("file-access") }
    }

    fn answer(&self, raw: &str) -> impl Future<Output = String> + use<> {
        let (policy, owner_view) = (self.policy.clone(), self.owner_view);
        let request = serde_json::from_str::<BridgeRequest>(raw);
        let kept = request.as_ref().ok().filter(|request| request.action == "writeAtomic")
            .and_then(|request| owned_grant(owner_view, request.handle.as_deref().unwrap_or_default()).ok());
        let saves = request.as_ref().is_ok_and(|request| request.action == "writeAtomic");
        self.disk.queue(saves, move || match request {
            Ok(request) => handle_request(&policy, owner_view, request, kept),
            Err(_) => response(Err("invalid filesystem request".into())),
        })
    }
}

fn parse_stream_handle(uri: &str) -> Option<&str> {
    let value = uri.strip_prefix("appmage-fs://resource/")?.split(['?', '#']).next()?;
    (!value.is_empty() && !value.contains('/')).then_some(value)
}

fn register_stream_scheme(context: &WebContext) {
    let key = context.as_ptr() as usize;
    {
        let mut done = REGISTERED_CONTEXTS.get_or_init(|| Mutex::new(Vec::new())).lock().unwrap_or_else(|e| e.into_inner());
        if done.contains(&key) {
            return;
        }
        done.push(key);
    }
    let context = context.clone();
    (move || {
        if let Some(security) = context.security_manager() {
            security.register_uri_scheme_as_secure(SCHEME);
            security.register_uri_scheme_as_cors_enabled(SCHEME);
        }
        context.register_uri_scheme(SCHEME, |request| {
            let Some(uri) = request.uri() else { return; };
            let Some(handle) = parse_stream_handle(&uri) else { return; };
            let Some(view) = request.web_view() else { return; };
            let owner_view = view.as_ptr() as usize;
            let grant = match owned_grant(owner_view, handle) {
                Ok(grant) if grant.readable && !grant.directory => grant,
                _ => return,
            };
            let file = match grant.file.and_then(|file| file.try_clone().ok()) {
                Some(file) => file,
                None => return,
            };
            let length = file.metadata().map(|metadata| metadata.len() as i64).unwrap_or(-1);
            let stream = unsafe { gio::UnixInputStream::take_fd(file) };
            let scheme_response = URISchemeResponse::new(&stream, length);
            scheme_response.set_content_type(content_type(&grant.path));
            scheme_response.set_status(200, Some("OK"));

            let headers = soup::MessageHeaders::new(soup::MessageHeadersType::Response);
            headers.append("Access-Control-Allow-Origin", "*");
            headers.append("Access-Control-Allow-Headers", "*");
            headers.append("Access-Control-Allow-Methods", "*");
            scheme_response.set_http_headers(headers);

            request.finish_with_response(&scheme_response);
        });
    })();
}



fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|extension| extension.to_str()).unwrap_or_default().to_ascii_lowercase().as_str() {
        "txt" | "md" | "log" => "text/plain; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

pub fn install(content_manager: &UserContentManager, webview: &WebView, app_id: &str) {
    install_with(content_manager, webview, FileAccessPolicy::for_app(app_id));
}

fn install_with(content_manager: &UserContentManager, webview: &WebView, policy: FileAccessPolicy) {
    // A pool view built with its own network session may not report a context yet; the default
    // context is the one every app view uses.
    let Some(context) = webview.web_context().or_else(WebContext::default) else {
        eprintln!("[file-access] no web context; the filesystem bridge is not installed.");
        return;
    };
    register_stream_scheme(&context);
    let owner_view = webview.as_ptr() as usize;
    let closed = policy.closed.clone();
    webview.connect_destroy(move |_| {
        closed.store(true, Ordering::SeqCst);
        revoke_view(owner_view);
    });
    let requests = Requests::new(policy, owner_view);
    let script = UserScript::new(
        r#"window.AppMageFS = Object.freeze({
  async call(action, params = {}) {
    const handler = window.webkit?.messageHandlers?.appmageFS;
    if (!handler) throw new Error('Native filesystem bridge unavailable');
    const raw = await handler.postMessage(JSON.stringify({ action, ...params }));
    const response = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!response?.ok) throw new Error(response?.error?.message || 'Filesystem operation failed');
    return response.result;
  },
  open(path, options = {}) { return this.call('open', { path, writable: Boolean(options.writable) }); },
  list(handle) { return this.call('list', { handle }); },
  readRange(handle, offset = 0, length = 65536) { return this.call('readRange', { handle, offset, length }); },
  writeAtomic(handle, data) { return this.call('writeAtomic', { handle, data: String(data) }); },
  release(handle) { return this.call('release', { handle }); },
  resourceUrl(handle) { return `appmage-fs://resource/${encodeURIComponent(handle)}`; }
});"#,
        UserContentInjectedFrames::TopFrame,
        UserScriptInjectionTime::Start,
        &[],
        &[],
    );
    content_manager.add_script(&script);
    // The page's own world: WebKit reads a NULL world name as the page world, but "" as a separate
    // named world the page never sees (window.webkit.messageHandlers.appmageFS was undefined, so
    // AppMageFS threw "Native filesystem bridge unavailable" in every app). The binding only takes
    // &str, so call the C function with NULL, as register_script_message_handler(name, None) does.
    unsafe {
        use webkit6::glib::translate::ToGlibPtr;
        webkit6::ffi::webkit_user_content_manager_register_script_message_handler_with_reply(
            content_manager.to_glib_none().0,
            c"appmageFS".as_ptr(),
            std::ptr::null(),
        );
    }
    content_manager.connect_script_message_with_reply_received(Some("appmageFS"), move |_, value, reply| {
        let Some(context) = value.context() else {
            reply.return_error_message("filesystem bridge context unavailable");
            return false;
        };
        let (result, reply) = (requests.answer(&value.to_string()), reply.clone());
        glib::spawn_future_local(async move {
            reply.return_value(&javascriptcore::Value::new_string(&context, Some(&result.await)));
        });
        true
    });
}

fn revoke_view(owner_view: usize) {
    if let Ok(mut registry) = resources().lock() {
        registry.retain(|_, grant| grant.owner_view != owner_view);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::disk_queue::tests::{on_main_loop, slow_step, SLOW};

    fn fixture() -> (PathBuf, FileAccessPolicy) {
        let root = std::env::temp_dir().join(format!("appmage-fs-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("note.txt"), b"hello filesystem").unwrap();
        (root.clone(), FileAccessPolicy::scoped("org.appmage.Test", vec![root], true))
    }

    #[test]
    fn rejects_paths_outside_granted_roots() {
        let (root, policy) = fixture();
        assert!(policy.authorize(Path::new("/etc/passwd"), false).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_that_escape_granted_roots() {
        use std::os::unix::fs::symlink;
        let (root, policy) = fixture();
        symlink("/etc/passwd", root.join("escape")).unwrap();
        assert!(policy.open(6, root.join("escape").to_str().unwrap(), false).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn handles_are_bound_to_the_owning_view() {
        let (root, policy) = fixture();
        let resource = policy.open(7, root.join("note.txt").to_str().unwrap(), true).unwrap();
        assert!(owned_grant(7, &resource.handle).is_ok());
        assert!(owned_grant(8, &resource.handle).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ranged_reads_and_atomic_writes_work() {
        let (root, policy) = fixture();
        let resource = policy.open(9, root.join("note.txt").to_str().unwrap(), true).unwrap();
        assert_eq!(read_control(9, &resource.handle, 6, 10).unwrap(), b"filesystem");
        atomic_write(owned_grant(9, &resource.handle).unwrap(), &resource.handle, b"updated").unwrap();
        assert_eq!(fs::read(root.join("note.txt")).unwrap(), b"updated");
        fs::remove_dir_all(root).unwrap();
    }

    /// The requests of a view that has opened the note.
    fn opened(owner_view: usize, policy: &FileAccessPolicy, root: &Path) -> (Requests, String) {
        let requests = Requests::new(policy.clone(), owner_view);
        let resource = policy.open(owner_view, root.join("note.txt").to_str().unwrap(), true).unwrap();
        (requests, resource.handle)
    }

    #[test]
    fn a_slow_disk_does_not_stop_the_main_thread_or_change_the_order() {
        let (root, policy) = fixture();
        let (requests, handle) = opened(10, &policy, &root);
        let (answers, free) = on_main_loop(move || Box::pin(async move {
            let (go_on, step) = slow_step();
            let free = requests.disk.run(step);
            let write = requests.answer(&json!({ "action": "writeAtomic", "handle": handle, "data": "updated" }).to_string());
            let read = requests.answer(&json!({ "action": "readRange", "handle": handle }).to_string());
            let release = requests.answer(&json!({ "action": "release", "handle": handle }).to_string());
            let late = requests.answer(&json!({ "action": "writeAtomic", "handle": handle, "data": "late" }).to_string());
            let wrong = requests.answer("no json");
            let _ = go_on.send(());
            ([write.await, read.await, release.await, late.await, wrong.await], free.await)
        }));
        assert!(free, "the main thread stood still");
        let read = response(Ok(json!({ "bytes": b"updated" })));
        assert_eq!(answers, [response(Ok(json!({ "committed": true }))), read, response(Ok(json!({ "released": true }))),
            response(Err("unknown resource handle".into())), response(Err("invalid filesystem request".into()))]);
        assert_eq!(fs::read(root.join("note.txt")).unwrap(), b"updated");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn closing_the_window_keeps_a_save_and_leaves_no_grant() {
        let (root, policy) = fixture();
        let (requests, handle) = opened(11, &policy, &root);
        drop(requests.disk.run(|| std::thread::sleep(SLOW)));
        let write = requests.answer(&json!({ "action": "writeAtomic", "handle": handle, "data": "saved" }).to_string());
        let open = requests.answer(&json!({ "action": "open", "path": root.join("note.txt") }).to_string());
        policy.closed.store(true, Ordering::SeqCst);
        revoke_view(11);
        drop(requests);
        let answers = on_main_loop(move || Box::pin(async move { [write.await, open.await] }));
        assert_eq!(answers, [response(Ok(json!({ "committed": true }))), response(Err("the app view is closed".into()))]);
        assert_eq!(fs::read(root.join("note.txt")).unwrap(), b"saved");
        assert!(!resources().lock().unwrap().values().any(|grant| grant.owner_view == 11));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stream_handles_do_not_accept_extra_path_segments() {
        assert_eq!(parse_stream_handle("appmage-fs://resource/abc"), Some("abc"));
        assert_eq!(parse_stream_handle("appmage-fs://resource/abc?offset=1"), Some("abc"));
        assert_eq!(parse_stream_handle("appmage-fs://resource/abc/extra"), None);
        assert_eq!(parse_stream_handle("appmage-fs://other/abc"), None);
    }
}
