//! Where a chat's code is (only on this Mac, on GitHub as a draft branch, or in the main branch), and the two
//! steps the user can take from the chat: push the draft, or add it to main. Both run only when clicked.
//! OI Levels stays local. Files that look like data need the user's explicit OK, by name, before they go up.
use crate::agents::{git, github_credentials, has_github_remote, looks_private, protected_github_project};
use serde::Serialize;
use std::path::{Path, PathBuf};
use thoughtweb::Store;

pub(crate) fn project_dir(workspace: &str, project: &str) -> Result<PathBuf, String> {
    let store = Store::open(thoughtweb::root().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let graph = store.load(workspace).map_err(|e| e.to_string())?;
    let linked = graph.projects.iter().find(|p| p.id == project).ok_or("Link the project to this workspace first.")?;
    let folder = store.workspace_folder(workspace).map_err(|e| e.to_string())?;
    Ok(thoughtweb::paths::local_path(&folder, linked))
}
fn check_branch(branch: &str) -> Result<(), String> {
    if branch.starts_with("draft/") && branch.len() < 80 && branch.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_')) { Ok(()) }
    else { Err("Only chat branches can be pushed from here.".into()) }
}
fn main_branch(dir: &Path) -> String {
    git(dir, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).ok()
        .map(|r| r.trim().trim_start_matches("origin/").to_string()).filter(|r| !r.is_empty()).unwrap_or_else(|| "main".into())
}
fn ancestor(dir: &Path, commit: &str, of: &str) -> bool { git(dir, &["merge-base", "--is-ancestor", commit, of]).is_ok() }
fn with_github(dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut all = github_credentials();
    all.extend(args.iter().map(|a| a.to_string()));
    git(dir, &all.iter().map(String::as_str).collect::<Vec<_>>())
}
/// Files the draft would send that the data guard flags: data-like names, or over 5 MB.
fn flagged(dir: &Path, branch: &str) -> Vec<String> {
    let files = git(dir, &["log", "--name-only", "--format=", branch, "--not", "--remotes=origin"]).unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    for file in files.lines().filter(|l| !l.is_empty()) {
        if out.iter().any(|f| f == file) { continue }
        let big = git(dir, &["cat-file", "-s", &format!("{branch}:{file}")]).ok().and_then(|s| s.trim().parse::<u64>().ok()).is_some_and(|s| s > 5 * 1024 * 1024);
        if looks_private(file) || big { out.push(file.to_string()) }
    }
    out
}

#[derive(Serialize)]
pub struct DraftState { remote: bool, protected: bool, exists: bool, pushed: bool, merged: bool, flagged: Vec<String>, main: String }

#[tauri::command]
pub async fn draft_state(workspace: String, project: String, branch: String, commit: Option<String>) -> Result<DraftState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        check_branch(&branch)?;
        let dir = project_dir(&workspace, &project)?;
        let origin = git(&dir, &["config", "--get", "remote.origin.url"]).unwrap_or_default();
        let main = main_branch(&dir);
        let exists = git(&dir, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_ok();
        let at = commit.filter(|c| c.len() >= 7 && c.chars().all(|ch| ch.is_ascii_hexdigit())).unwrap_or_else(|| branch.clone());
        Ok(DraftState {
            remote: has_github_remote(&dir), protected: protected_github_project(&origin), exists,
            pushed: ancestor(&dir, &at, &format!("refs/remotes/origin/{branch}")) || ancestor(&dir, &at, &format!("refs/remotes/origin/{main}")),
            merged: ancestor(&dir, &at, &format!("refs/remotes/origin/{main}")),
            flagged: if exists { flagged(&dir, &branch) } else { vec![] }, main,
        })
    }).await.map_err(|e| e.to_string())?
}

fn push(dir: &Path, branch: &str, allowed: &[String]) -> Result<(), String> {
    let origin = git(dir, &["config", "--get", "remote.origin.url"])?;
    if protected_github_project(&origin) { return Err("OI Levels stays on this Mac; Bridge doesn't push it.".into()) }
    if !has_github_remote(dir) { return Err("This project has no GitHub repository linked.".into()) }
    let blocked: Vec<String> = flagged(dir, branch).into_iter().filter(|f| !allowed.contains(f)).collect();
    if !blocked.is_empty() { return Err(format!("Not pushed: {} look like data. Confirm them to push.", blocked.join(", "))) }
    with_github(dir, &["push", "-q", "origin", &format!("refs/heads/{branch}:refs/heads/{branch}")]).map_err(|e| format!("The push failed: {e}"))?;
    let _ = git(dir, &["update-ref", &format!("refs/remotes/origin/{branch}"), &format!("refs/heads/{branch}")]);
    Ok(())
}

#[tauri::command]
pub async fn push_draft(workspace: String, project: String, branch: String, allowed: Vec<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        check_branch(&branch)?;
        let dir = project_dir(&workspace, &project)?;
        push(&dir, &branch, &allowed)?;
        Ok(format!("Pushed to GitHub as {branch}."))
    }).await.map_err(|e| e.to_string())?
}

/// Adds the chat's work to the main branch on GitHub: a fast-forward when main hasn't moved, otherwise a merge
/// commit made without touching the project folder. Conflicts stop it with nothing changed.
#[tauri::command]
pub async fn merge_draft(workspace: String, project: String, branch: String, allowed: Vec<String>, label: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        check_branch(&branch)?;
        let dir = project_dir(&workspace, &project)?;
        push(&dir, &branch, &allowed)?;
        let main = main_branch(&dir);
        with_github(&dir, &["fetch", "-q", "origin", &format!("refs/heads/{main}:refs/remotes/origin/{main}")]).map_err(|e| format!("Couldn't read GitHub's {main}: {e}"))?;
        let remote_main = format!("refs/remotes/origin/{main}");
        let local = format!("refs/heads/{branch}");
        if ancestor(&dir, &local, &remote_main) { return Ok(format!("This work is already in {main}.")) }
        let target = if ancestor(&dir, &remote_main, &local) {
            git(&dir, &["rev-parse", &local])?.trim().to_string()
        } else {
            let tree = git(&dir, &["merge-tree", "--write-tree", &remote_main, &local])
                .map_err(|_| format!("This work conflicts with newer changes in {main}. Ask the AI to merge {main} into the chat first."))?;
            let tree = tree.lines().next().unwrap_or("").trim().to_string();
            let label: String = label.chars().take(80).collect();
            git(&dir, &["commit-tree", &tree, "-p", &remote_main, "-p", &local, "-m", &format!("Add to {main}: {label}")])?.trim().to_string()
        };
        with_github(&dir, &["push", "-q", "origin", &format!("{target}:refs/heads/{main}")]).map_err(|e| format!("The push to {main} failed: {e}"))?;
        let _ = git(&dir, &["update-ref", &remote_main, &target]);
        Ok(format!("Added to {main} on GitHub. Pull in your project folder to get it there too."))
    }).await.map_err(|e| e.to_string())?
}
