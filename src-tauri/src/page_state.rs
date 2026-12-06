//! What you change inside a page Bridge shows (a score typed in, a choice made) is kept on this Mac, per page.
//!
//! Bridge's panel shows pages in a sandbox where the browser's own storage is blocked, so a page that saved there
//! lost every edit on reload (for example, grades typed into a calculator page). Bridge now gives each page a stand-in
//! `localStorage` that keeps its keys in `<workspace folder>/page-state/<page file name>.json`. A chat run gets a
//! copy at `.bridge/page-state/` in its working folder, so the AI can read what you entered, and what it changes
//! there comes back after the run.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

type State = BTreeMap<String, String>;
const LIMIT: usize = 2 * 1024 * 1024;

/// Pages being shown: token → (workspace, page file name). Only these can be saved to.
fn pages() -> &'static Mutex<BTreeMap<String, (String, String)>> {
    static PAGES: OnceLock<Mutex<BTreeMap<String, (String, String)>>> = OnceLock::new();
    PAGES.get_or_init(Default::default)
}

fn safe_name(path: &str) -> Option<String> {
    let name = Path::new(path).file_name()?.to_str()?.to_string();
    (!name.is_empty() && name.len() <= 120 && !name.starts_with('.') && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ' '))).then_some(name)
}

fn store_dir(workspace: &str) -> Result<PathBuf, String> {
    let store = thoughtweb::Store::open(thoughtweb::root().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(store.workspace_folder(workspace).map_err(|e| e.to_string())?.join("page-state"))
}

fn read(file: &Path) -> State { std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default() }

/// The script that goes first in a page's head: a `localStorage` seeded with the page's saved keys, which sends
/// each change to Bridge (the panel passes it on). With no token, edits last until the page reloads.
fn shim(token: Option<&str>, state: &State) -> String {
    let data = serde_json::to_string(state).unwrap_or_else(|_| "{}".into()).replace("</", "<\\/");
    let token = serde_json::to_string(&token).unwrap_or_else(|_| "null".into());
    format!(r#"<script>(function(){{var s={data},T={token},t=null;
function send(){{t=null;if(T)try{{parent.postMessage({{bridgePageState:s,token:T}},'*')}}catch(e){{}}}}
function later(){{if(!t)t=setTimeout(send,200)}}
var api={{getItem:function(k){{k=String(k);return Object.prototype.hasOwnProperty.call(s,k)?s[k]:null}},
setItem:function(k,v){{s[String(k)]=String(v);later()}},removeItem:function(k){{delete s[String(k)];later()}},
clear:function(){{s={{}};later()}},key:function(i){{var k=Object.keys(s);return i<k.length?k[i]:null}}}};
var store=typeof Proxy==='function'?new Proxy(api,{{get:function(o,p){{if(p==='length')return Object.keys(s).length;if(p in o)return o[p];return typeof p==='string'?o.getItem(p):undefined}},
set:function(o,p,v){{o.setItem(p,v);return true}},deleteProperty:function(o,p){{o.removeItem(p);return true}},has:function(o,p){{return p in o||Object.prototype.hasOwnProperty.call(s,p)}},
ownKeys:function(){{return Object.keys(s)}},getOwnPropertyDescriptor:function(o,p){{return Object.prototype.hasOwnProperty.call(s,p)?{{value:s[p],enumerable:true,configurable:true}}:undefined}}}}):api;
try{{Object.defineProperty(window,'localStorage',{{value:store,configurable:true}})}}catch(e){{}}
addEventListener('pagehide',function(){{if(t){{clearTimeout(t);send()}}}});}})();</script>"#)
}

/// The page with the stand-in storage put before its own scripts. `page` is (workspace, file path) for a page
/// whose edits are kept; `token` names it when it sends them.
pub(crate) fn with_storage(html: Vec<u8>, page: Option<(&str, &str)>, token: &str) -> Vec<u8> {
    let kept = page.and_then(|(workspace, path)| Some((workspace.to_string(), safe_name(path)?)));
    let state = kept.as_ref().and_then(|(w, n)| store_dir(w).ok().map(|d| read(&d.join(format!("{n}.json"))))).unwrap_or_default();
    if let Some(kept) = kept.clone() {
        let mut map = pages().lock().unwrap();
        if map.len() > 64 { if let Some(first) = map.keys().next().cloned() { map.remove(&first); } }
        map.insert(token.to_string(), kept);
    }
    let script = shim(kept.is_some().then_some(token), &state);
    let text = String::from_utf8_lossy(&html).into_owned();
    let lower = text.to_ascii_lowercase();
    // Right after <head ...>, else after <html ...>, else first: before any script of the page's own.
    let at = ["<head", "<html"].iter().find_map(|tag| lower.find(tag).and_then(|i| lower[i..].find('>').map(|j| i + j + 1))).unwrap_or(0);
    let at = if lower[..at].contains("<script") { 0 } else { at };
    let mut out = String::with_capacity(text.len() + script.len());
    out.push_str(&text[..at]);
    out.push_str(&script);
    out.push_str(&text[at..]);
    out.into_bytes()
}

/// Saves a shown page's storage, as its stand-in sent it.
#[tauri::command]
pub fn save_page_state(token: String, state: State) -> Result<(), String> {
    let (workspace, name) = pages().lock().unwrap().get(&token).cloned().ok_or("This page isn't one Bridge is showing.")?;
    let text = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
    if text.len() > LIMIT { return Err("This page saved more than 2 MB, so its edits weren't kept.".into()) }
    let dir = store_dir(&workspace)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    std::fs::write(dir.join(format!("{name}.json")), text).map_err(|e| e.to_string())
}

/// Before a chat run: every page's saved edits, copied to `.bridge/page-state/` in the run's folder and kept out of
/// Git. Returns what was copied, to see afterwards what the AI changed.
pub(crate) fn into_run(workspace: &str, tree: &Path, git_dir: &Path) -> BTreeMap<String, String> {
    let mut copied = BTreeMap::new();
    let Ok(dir) = store_dir(workspace) else { return copied };
    let Ok(entries) = std::fs::read_dir(&dir) else { return copied };
    let target = tree.join(".bridge/page-state");
    for entry in entries.flatten().take(64) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
        if !name.ends_with(".json") || text.len() > LIMIT { continue }
        if std::fs::create_dir_all(&target).is_err() || std::fs::write(target.join(&name), &text).is_err() { continue }
        copied.insert(name, text);
    }
    if !copied.is_empty() {
        let exclude = git_dir.join("info/exclude");
        let current = std::fs::read_to_string(&exclude).unwrap_or_default();
        if !current.lines().any(|l| l.trim() == ".bridge/page-state/") {
            let _ = std::fs::create_dir_all(git_dir.join("info"));
            let _ = std::fs::write(&exclude, format!("{current}{}.bridge/page-state/\n", if current.is_empty() || current.ends_with('\n') { "" } else { "\n" }));
        }
    }
    copied
}

/// After a chat run: saved edits the AI changed (to match new data in a page, say) are kept; malformed ones aren't.
pub(crate) fn from_run(workspace: &str, tree: &Path, before: &BTreeMap<String, String>) {
    let Ok(dir) = store_dir(workspace) else { return };
    let Ok(entries) = std::fs::read_dir(tree.join(".bridge/page-state")) else { return };
    for entry in entries.flatten().take(64) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
        if !name.ends_with(".json") || safe_name(&name).is_none() || before.get(&name) == Some(&text) || text.len() > LIMIT { continue }
        if serde_json::from_str::<State>(&text).is_err() { continue }
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join(&name), text);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_stand_in_goes_before_the_pages_own_scripts() {
        let page = b"<!doctype html><html><head><title>x</title><script>localStorage.setItem('a','1')</script></head></html>".to_vec();
        let out = String::from_utf8(super::with_storage(page, None, "t")).unwrap();
        let shim = out.find("defineProperty(window,'localStorage'").unwrap();
        assert!(shim < out.find("localStorage.setItem('a','1')").unwrap() && out.starts_with("<!doctype html><html><head><script>"));
        let bare = String::from_utf8(super::with_storage(b"<script>go()</script>".to_vec(), None, "t")).unwrap();
        assert!(bare.starts_with("<script>(function()"));
    }

    #[test]
    fn saved_keys_cannot_close_the_script() {
        let mut state = super::State::new();
        state.insert("note".into(), "</script><b>".into());
        assert!(!super::shim(Some("t"), &state).contains("</script><b>"));
    }

    #[test]
    fn only_plain_page_names() {
        assert_eq!(super::safe_name(".bridge/visuals/course-outlook.html").as_deref(), Some("course-outlook.html"));
        assert!(super::safe_name("../x/.env").is_none() && super::safe_name("a/b$c.html").is_none());
    }
}
