//! The side panel: web pages open in their own browser view laid over the panel's area, and files the AI
//! mentions are read from the chat's working folder.
use std::path::{Component, Path};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl};

const LABEL: &str = "side-pane";

fn web_url(url: &str) -> Result<tauri::Url, String> {
    let parsed = tauri::Url::parse(url).map_err(|_| "Not a web address.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") { return Err("Only web pages (http or https) open in the panel.".into()) }
    Ok(parsed)
}

/// A page stays hidden while it loads (macOS can't give the view a dark background, so it would flash white),
/// then shows if the panel still wants it: not while the start screen or a dialog covers the panel.
static WANT: AtomicBool = AtomicBool::new(true);
static LOADING: AtomicU64 = AtomicU64::new(0);
static GENERATION: AtomicU64 = AtomicU64::new(0);

fn reveal(view: &tauri::Webview) {
    LOADING.store(0, Ordering::SeqCst);
    if WANT.load(Ordering::SeqCst) { let _ = view.show(); }
}

/// Shows a web page in the panel's area of the window (x, y, width, height in window points).
/// The page is a separate browser view with no access to Bridge itself.
#[tauri::command]
pub async fn pane_web_open(app: tauri::AppHandle, url: String, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let url = web_url(&url)?;
    let check = url.clone();
    if let Some(problem) = tauri::async_runtime::spawn_blocking(move || unreachable(&check)).await.map_err(|e| e.to_string())? {
        GENERATION.fetch_add(1, Ordering::SeqCst);
        if let Some(view) = app.get_webview(LABEL) { let _ = view.hide(); }
        return Err(problem)
    }
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    LOADING.store(generation, Ordering::SeqCst);
    if let Some(view) = app.get_webview(LABEL) {
        let _ = view.hide();
        view.navigate(url.clone()).map_err(|e| e.to_string())?;
        view.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
        view.set_size(LogicalSize::new(width.max(1.0), height.max(1.0))).map_err(|e| e.to_string())?;
    } else {
        let window = app.get_window("main").ok_or("The Bridge window is unavailable.")?;
        let builder = WebviewBuilder::new(LABEL, WebviewUrl::External(url.clone())).on_page_load(|view, payload| {
            // The panel's header follows the page, after links clicked inside it or Back.
            let _ = view.app_handle().emit_to("main", "pane-web-url", payload.url().to_string());
            if payload.event() == PageLoadEvent::Finished && LOADING.load(Ordering::SeqCst) != 0 { reveal(&view) }
        });
        let view = window.add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(width.max(1.0), height.max(1.0)))
            .map_err(|e| e.to_string())?;
        if LOADING.load(Ordering::SeqCst) == generation { let _ = view.hide(); }
    }
    keep_focus(&app);
    // A page that never says it finished (a stuck ad, a slow image) shows after a few seconds anyway.
    let later = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(4));
        if LOADING.load(Ordering::SeqCst) == generation { if let Some(view) = later.get_webview(LABEL) { reveal(&view) } }
    });
    Ok(())
}

/// Checks the address can be reached before the page opens, so a dead address says why instead of showing
/// WebKit's blank white error page (and doesn't end up in Back's history). Your own machine and local network are
/// checked fully ("nothing is running at localhost:3000"); other sites only for a name that doesn't exist or no
/// connection, since a proxy or VPN may reach them where a direct connection can't.
fn unreachable(url: &tauri::Url) -> Option<String> {
    use std::net::{TcpStream, ToSocketAddrs};
    let host = url.host_str()?.trim_matches(['[', ']']).to_string();
    let port = url.port_or_known_default().unwrap_or(80);
    let shown = match url.port() { Some(port) => format!("{host}:{port}"), None => host.clone() };
    let local = host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local")
        || host.parse::<std::net::IpAddr>().map(|ip| ip.is_loopback() || matches!(ip, std::net::IpAddr::V4(v4) if v4.is_private() || v4.is_link_local())).unwrap_or(false);
    match (host.as_str(), port).to_socket_addrs() {
        Err(_) => Some(format!("Couldn't find {host}. Check the address, or your internet connection.")),
        Ok(addrs) if local => {
            let addrs: Vec<_> = addrs.collect();
            if addrs.iter().any(|addr| TcpStream::connect_timeout(addr, std::time::Duration::from_secs(2)).is_ok()) { None }
            else { Some(format!("Nothing is running at {shown}. If it's your dev server, start it, then try again.")) }
        }
        Ok(_) => None,
    }
}

/// Opening a page shouldn't take the keyboard from Bridge (Esc, the message box): focus goes back to Bridge.
fn keep_focus(app: &tauri::AppHandle) {
    if let Some(main) = app.get_webview("main") { let _ = main.set_focus(); }
}

/// Moves the page with the panel when it's resized, or hides it (width 0) while something covers it.
#[tauri::command]
pub async fn pane_web_bounds(app: tauri::AppHandle, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let hidden = width < 1.0 || height < 1.0;
    WANT.store(!hidden, Ordering::SeqCst);
    let Some(view) = app.get_webview(LABEL) else { return Ok(()) };
    if hidden { return view.hide().map_err(|e| e.to_string()) }
    view.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    view.set_size(LogicalSize::new(width, height)).map_err(|e| e.to_string())?;
    if LOADING.load(Ordering::SeqCst) == 0 { view.show().map_err(|e| e.to_string())? }
    Ok(())
}

/// Reloads the page as it is now, including pages reached by clicking inside it.
#[tauri::command]
pub async fn pane_web_reload(app: tauri::AppHandle) -> Result<(), String> {
    app.get_webview(LABEL).ok_or("No page is open.")?.reload().map_err(|e| e.to_string())
}

/// A fingerprint of the web page open in the panel as its server has it now, to see when a change lands there (a
/// deploy that finishes minutes after the AI's run, a dev server that rebuilt). The server's version tags (ETag,
/// Last-Modified) when it gives them, else the page itself with its numbers left out, so a clock or a live price in
/// the page doesn't count as a new version. Only the panel's own page is fetched, never another address.
#[tauri::command]
pub async fn pane_web_fingerprint(app: tauri::AppHandle) -> Result<String, String> {
    let url = app.get_webview(LABEL).ok_or("No page is open.")?.url().map_err(|e| e.to_string())?;
    let url = web_url(url.as_str())?.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let out = std::process::Command::new("/usr/bin/curl")
            .args(["-sS", "-L", "--max-time", "10", "--max-filesize", "5000000", "-i", "-H", "Cache-Control: no-cache", &url])
            .output().map_err(|e| e.to_string())?;
        if !out.status.success() { return Err("The page didn't answer.".into()) }
        let text = String::from_utf8_lossy(&out.stdout);
        // With redirects, -i prints each response's headers: the last block is the page's own.
        let (mut headers, mut body) = ("", text.as_ref());
        while let Some((head, rest)) = body.split_once("\r\n\r\n").filter(|(h, _)| h.starts_with("HTTP/")) { headers = head; body = rest; }
        let tags: Vec<&str> = headers.lines().filter(|l| { let l = l.to_ascii_lowercase(); l.starts_with("etag:") || l.starts_with("last-modified:") }).collect();
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        if tags.is_empty() { body.chars().filter(|c| !c.is_ascii_digit()).collect::<String>().hash(&mut hasher) } else { tags.hash(&mut hasher) }
        Ok(format!("{:x}", hasher.finish()))
    }).await.map_err(|e| e.to_string())?
}

/// Goes back a page inside the panel, like a browser's back button.
#[tauri::command]
pub async fn pane_web_back(app: tauri::AppHandle) -> Result<(), String> {
    app.get_webview(LABEL).ok_or("No page is open.")?.eval("history.back()").map_err(|e| e.to_string())?;
    // Going back within one page (an #anchor) doesn't load anything, so the header asks where the page is now.
    let later = app.clone();
    std::thread::spawn(move || for wait in [300, 900] {
        std::thread::sleep(std::time::Duration::from_millis(wait));
        if let Some(url) = later.get_webview(LABEL).and_then(|view| view.url().ok()) { let _ = later.emit_to("main", "pane-web-url", url.to_string()); }
    });
    Ok(())
}

/// The page's current address, after links clicked inside it.
#[tauri::command]
pub async fn pane_web_url(app: tauri::AppHandle) -> Option<String> {
    app.get_webview(LABEL).and_then(|view| view.url().ok()).map(|url| url.to_string())
}

#[tauri::command]
pub async fn pane_web_close(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(view) = app.get_webview(LABEL) { view.close().map_err(|e| e.to_string())?; }
    Ok(())
}

/// A text file from a chat's working folder (or, once that's gone, from its branch or the project's main),
/// for showing in the panel. Paths are relative to the project; nothing outside it is read.
#[tauri::command]
pub async fn draft_file(workspace: String, draft: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_draft_file(&workspace, &draft, &path)).await.map_err(|e| e.to_string())?
}

/// A short fingerprint of a chat's page, chart or file as it is now, so the panel can see that it changed (the AI
/// edited it, work came in from outside, you edited it yourself) and show the new version without being reopened.
#[tauri::command]
pub async fn draft_stamp(workspace: String, draft: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = crate::agents::draft_visual(&workspace, &draft, &path, true)
            .or_else(|_| crate::agents::draft_visual(&workspace, &draft, &path, false))
            .or_else(|_| read_draft_file(&workspace, &draft, &path).map(String::into_bytes))?;
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        bytes.hash(&mut hasher);
        Ok(format!("{:x}", hasher.finish()))
    }).await.map_err(|e| e.to_string())?
}

fn read_draft_file(workspace: &str, draft: &str, path: &str) -> Result<String, String> {
    if workspace.is_empty() || !workspace.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') { return Err("Invalid workspace.".into()) }
    let relative = Path::new(path.trim_start_matches("./"));
    if relative.as_os_str().is_empty() || relative.is_absolute() || relative.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("Only files inside the project open here.".into());
    }
    const LIMIT: usize = 2 * 1024 * 1024;
    let text = |bytes: Vec<u8>| -> Result<String, String> {
        if bytes.len() > LIMIT { return Err("This file is over 2 MB; open it in your editor.".into()) }
        String::from_utf8(bytes).map_err(|_| "This isn't a text file.".to_string())
    };
    let data = thoughtweb::root().map_err(|e| e.to_string())?;
    let store = thoughtweb::Store::open(data).map_err(|e| e.to_string())?;
    let graph = store.load(workspace).map_err(|e| e.to_string())?;
    let folder = store.workspace_folder(workspace).map_err(|e| e.to_string())?;
    if let Ok(id) = uuid::Uuid::parse_str(draft) {
        let tree = crate::agents::worktrees_root(workspace)?.join(format!("draft-{id}"));
        if let (Ok(root), Ok(file)) = (tree.canonicalize(), tree.join(relative).canonicalize()) {
            if file.starts_with(&root) && file.is_file() { return text(std::fs::read(&file).map_err(|e| e.to_string())?) }
        }
    }
    let spec = relative.to_str().ok_or("Invalid path.")?;
    for project in &graph.projects {
        let dir = thoughtweb::paths::local_path(&folder, project);
        let out = std::process::Command::new("git").arg("-C").arg(&dir).args(["show", &format!("refs/heads/draft/{draft}:{spec}")]).output();
        if let Ok(out) = out { if out.status.success() { return text(out.stdout) } }
        // The folder itself: a file the AI just wrote, before it's committed.
        if let (Ok(root), Ok(file)) = (dir.canonicalize(), dir.join(relative).canonicalize()) {
            if file.starts_with(&root) && !file.starts_with(root.join(".git")) && file.is_file() { return text(std::fs::read(&file).map_err(|e| e.to_string())?) }
        }
        let out = std::process::Command::new("git").arg("-C").arg(&dir).args(["show", &format!("HEAD:{spec}")]).output();
        if let Ok(out) = out { if out.status.success() { return text(out.stdout) } }
    }
    Err(format!("{spec} isn't in the project."))
}
