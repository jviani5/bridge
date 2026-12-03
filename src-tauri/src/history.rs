//! Writes a project's long-term history back to its repository: one entry in docs/history/timeline.json, committed
//! straight to main (or, when main has workflows that may deploy, on its own branch as a pull request), because the
//! repository is the source of truth.
use crate::agents::{backup, fetch_from_github, git, release, worktree, worktrees_root};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

pub const FILE: &str = "docs/history/timeline.json";
const STATUSES: [&str; 6] = ["current", "kept", "superseded", "rejected", "archived", "info"];

/// Checks an entry before it goes into the timeline: a slug id, a name, a date, a known status, plain text fields.
pub fn check(entry: &Value) -> Result<(), String> {
    let text = |k: &str| entry.get(k).and_then(Value::as_str).unwrap_or("");
    let id = text("id");
    if id.is_empty() || id.len() > 80 || !id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.') {
        return Err("The history entry needs a short id of lowercase letters, digits, dots and dashes.".into());
    }
    if text("name").trim().is_empty() || text("name").len() > 140 { return Err("Give the entry a name of at most 140 characters.".into()) }
    let date = |d: &str| d.len() >= 7 && d.len() <= 10 && d.chars().all(|c| c.is_ascii_digit() || c == '-');
    if !date(text("start")) { return Err("The start date should look like 2026-11-30.".into()) }
    if !text("end").is_empty() && !date(text("end")) { return Err("The end date should look like 2026-11-30.".into()) }
    if !STATUSES.contains(&text("status")) { return Err(format!("Status must be one of: {}.", STATUSES.join(", "))) }
    if entry.get("result").is_some_and(|r| !(r.is_object() || r.is_null())) { return Err("The result must be a set of named values.".into()) }
    Ok(())
}

/// Adds or replaces an entry by id. A new current entry turns the previous current one into superseded.
pub fn apply(doc: &mut Value, entry: Value, today: &str) -> Result<(), String> {
    check(&entry)?;
    let timeline = doc.get_mut("timeline").and_then(Value::as_array_mut).ok_or("The history file has no timeline.")?;
    let id = entry["id"].as_str().unwrap_or_default().to_string();
    if entry["status"] == "current" {
        for era in timeline.iter_mut().filter(|e| e["status"] == "current" && e["id"] != json!(id)) {
            era["status"] = json!("superseded");
            if era.get("end").and_then(Value::as_str).unwrap_or("").is_empty() { era["end"] = json!(today) }
        }
    }
    match timeline.iter_mut().find(|e| e["id"] == json!(id)) {
        Some(existing) => *existing = entry,
        None => timeline.push(entry),
    }
    doc["updated"] = json!(today);
    Ok(())
}

#[derive(Serialize, Debug)]
pub struct Proposal { pub branch: String, pub url: Option<String>, pub note: String, pub merged: bool }

/// Commits the entry on a fresh branch from GitHub's latest, pushes it, and opens a pull request to review.
pub fn propose(project: &Path, root: &Path, entry: Value, today: &str, stamp: &str, from: &str) -> Result<Proposal, String> {
    check(&entry)?;
    fetch_from_github(project).map_err(|_| "This project isn't connected to GitHub, so there's nowhere to propose the history change.")?;
    let default = git(project, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).ok()
        .map(|r| r.trim_start_matches("origin/").to_string()).unwrap_or_else(|| "main".into());
    let base = git(project, &["rev-parse", &format!("refs/remotes/origin/{default}")])?;
    let id = entry["id"].as_str().unwrap_or_default().to_string();
    let branch = format!("bridge/history-{id}-{stamp}");
    let tree = worktree(project, root, &branch, Some(&base))?;
    let result = (|| {
        let path = tree.join(FILE);
        let mut doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).map_err(|_| format!("{FILE} isn't in the repository yet."))?)
            .map_err(|e| format!("{FILE} isn't valid JSON: {e}"))?;
        apply(&mut doc, entry.clone(), today)?;
        std::fs::write(&path, serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())? + "\n").map_err(|e| e.to_string())?;
        let name = entry["name"].as_str().unwrap_or(&id);
        git(&tree, &["add", FILE])?;
        let message = format!("History: {name}\n\nProposed by Bridge from the chat group \"{from}\".");
        git(&tree, &["commit", "-q", "-m", &message])
            .or_else(|_| git(&tree, &["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost", "commit", "-q", "-m", &message]))?;
        // Straight into main, like a chat's work, unless main has workflows that may deploy.
        if !crate::publish::main_deploys(project, &default) {
            let tip = git(&tree, &["rev-parse", "HEAD"])?.trim().to_string();
            if let Ok(crate::publish::Promotion::Complete { message }) = crate::publish::promote(project, &tip, &format!("History: {name}")) {
                return Ok(Proposal { branch: default.clone(), url: None, note: message, merged: true })
            }
        }
        if !backup(&tree, &branch)? { return Err("This project isn't connected to GitHub.".to_string()) }
        let url = open_pull_request(project, &branch, &default, name, &entry, from);
        let note = if url.is_some() { String::new() } else { format!("Pushed {branch}; open a pull request on GitHub to review it.") };
        Ok(Proposal { branch: branch.clone(), url, note, merged: false })
    })();
    let _ = release(&tree);
    result
}

fn open_pull_request(project: &Path, branch: &str, base: &str, name: &str, entry: &Value, from: &str) -> Option<String> {
    let gh = ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].into_iter().find(|p| Path::new(p).exists())?;
    let repo = crate::project::github_remote(project)?.0;
    let body = format!("Bridge proposes this entry for `{FILE}`, from the chat group \"{from}\". Merge it to add it to the project history; Bridge reads it from the default branch.\n\n```json\n{}\n```\n",
        serde_json::to_string_pretty(entry).unwrap_or_default());
    let out = Command::new(gh).args(["pr", "create", "--repo", &repo, "--head", branch, "--base", base, "--title", &format!("History: {name}"), "--body", &body])
        .current_dir(project).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    out.status.success().then(|| text.lines().rev().find(|l| l.starts_with("https://")).map(str::to_string)).flatten()
}

#[tauri::command]
pub async fn history_propose(workspace: String, project: String, entry: Value, from: String) -> Result<Proposal, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = thoughtweb::root().map_err(|e| e.to_string())?;
        let store = thoughtweb::Store::open(data).map_err(|e| e.to_string())?;
        let graph = store.load(&workspace).map_err(|e| e.to_string())?;
        let linked = graph.projects.iter().find(|p| p.id == project).ok_or("Link the project to this workspace first.")?;
        let folder = store.workspace_folder(&workspace).map_err(|e| e.to_string())?;
        let dir = thoughtweb::paths::local_path(&folder, linked);
        let now = chrono::Local::now();
        propose(&dir, &worktrees_root(&workspace)?, entry, &now.format("%Y-%m-%d").to_string(), &now.format("%Y%m%d%H%M%S").to_string(), &from.chars().take(120).collect::<String>())
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc() -> Value { json!({ "updated": "2026-11-29", "timeline": [
        { "id": "old", "name": "Old", "start": "2026-11", "status": "current" },
        { "id": "find", "name": "Finding", "start": "2026-11-29", "status": "info" },
    ] }) }

    #[test]
    fn a_new_current_entry_replaces_the_old_current_one() {
        let mut d = doc();
        apply(&mut d, json!({ "id": "new-2026-11-30", "name": "New", "start": "2026-11-30", "status": "current", "summary": "x", "result": { "trades": 5 } }), "2026-11-30").unwrap();
        assert_eq!(d["timeline"][0]["status"], "superseded");
        assert_eq!(d["timeline"][0]["end"], "2026-11-30");
        assert_eq!(d["timeline"][2]["id"], "new-2026-11-30");
        assert_eq!(d["updated"], "2026-11-30");
        // The same id again replaces it instead of adding a second one.
        apply(&mut d, json!({ "id": "new-2026-11-30", "name": "New, renamed", "start": "2026-11-30", "status": "kept" }), "2026-11-30").unwrap();
        assert_eq!(d["timeline"].as_array().unwrap().len(), 3);
        assert_eq!(d["timeline"][2]["name"], "New, renamed");
    }

    #[test]
    fn rejects_bad_entries() {
        let mut d = doc();
        for bad in [json!({ "id": "Bad Id", "name": "x", "start": "2026-11-30", "status": "kept" }),
                    json!({ "id": "a", "name": "", "start": "2026-11-30", "status": "kept" }),
                    json!({ "id": "a", "name": "x", "start": "soon", "status": "kept" }),
                    json!({ "id": "a", "name": "x", "start": "2026-11-30", "status": "great" }),
                    json!({ "id": "a", "name": "x", "start": "2026-11-30", "status": "kept", "result": 5 })] {
            assert!(apply(&mut d, bad, "2026-11-30").is_err());
        }
        assert_eq!(d["timeline"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn proposes_on_a_branch_from_the_remote() {
        let dir = tempfile::tempdir().unwrap();
        let (remote, project, trees) = (dir.path().join("remote.git"), dir.path().join("project"), dir.path().join("trees"));
        git(dir.path(), &["init", "-q", "--bare", &remote.to_string_lossy()]).unwrap();
        std::fs::create_dir_all(project.join("docs/history")).unwrap();
        std::fs::write(project.join(FILE), serde_json::to_string_pretty(&doc()).unwrap()).unwrap();
        crate::project::baseline(&project).unwrap();
        git(&project, &["remote", "add", "origin", &remote.to_string_lossy()]).unwrap();
        git(&project, &["push", "-q", "origin", "HEAD:refs/heads/main"]).unwrap();
        // A plain path isn't GitHub, so the proposal stops before touching anything.
        let entry = json!({ "id": "n", "name": "N", "start": "2026-11-30", "status": "info" });
        assert!(propose(&project, &trees, entry, "2026-11-30", "1", "group").unwrap_err().contains("GitHub"));
        assert_eq!(git(&project, &["branch", "--list", "bridge/*"]).unwrap(), "");
    }

    #[test]
    fn proposes_the_entry_on_a_pushed_branch() {
        let dir = tempfile::tempdir().unwrap();
        let (remote, project, trees) = (dir.path().join("remote.git"), dir.path().join("project"), dir.path().join("trees"));
        git(dir.path(), &["init", "-q", "--bare", "-b", "main", &remote.to_string_lossy()]).unwrap();
        std::fs::create_dir_all(project.join("docs/history")).unwrap();
        std::fs::write(project.join(FILE), serde_json::to_string_pretty(&doc()).unwrap()).unwrap();
        crate::project::baseline(&project).unwrap();
        // A "GitHub" address that Git quietly sends to the local bare repository.
        let fake = "https://github.com/someone/bot.git";
        git(&project, &["remote", "add", "origin", fake]).unwrap();
        git(&project, &["config", &format!("url.{}.insteadOf", remote.to_string_lossy()), fake]).unwrap();
        git(&project, &["push", "-q", "origin", "HEAD:refs/heads/main"]).unwrap();
        git(&project, &["remote", "set-head", "origin", "main"]).ok();
        let entry = json!({ "id": "side-rule-2026-11-30", "name": "Side rule", "start": "2026-11-30", "status": "current", "summary": "s", "result": { "trades": 39 } });
        // No workflows on main: the entry goes straight in.
        let p = propose(&project, &trees, entry, "2026-11-30", "1", "Find side rule").unwrap();
        assert!(p.merged, "{p:?}");
        let main: Value = serde_json::from_str(&git(&remote, &["show", &format!("main:{FILE}")]).unwrap()).unwrap();
        assert_eq!(main["timeline"][2]["name"], "Side rule");
        assert_eq!(main["timeline"][0]["status"], "superseded");
        // A main with workflows (which may deploy) gets a branch and a pull request instead.
        git(&project, &["fetch", "-q", "origin", "main:refs/remotes/origin/main"]).unwrap();
        git(&project, &["merge", "-q", "--ff-only", "refs/remotes/origin/main"]).unwrap();
        std::fs::create_dir_all(project.join(".github/workflows")).unwrap();
        std::fs::write(project.join(".github/workflows/deploy.yml"), "on: push\n").unwrap();
        git(&project, &["add", "-A"]).unwrap();
        git(&project, &["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "deploy"]).unwrap();
        git(&project, &["push", "-q", "origin", "HEAD:refs/heads/main"]).unwrap();
        let before = git(&remote, &["rev-parse", "main"]).unwrap();
        let entry = json!({ "id": "other-2026-11-30", "name": "Other", "start": "2026-11-30", "status": "info" });
        let p = propose(&project, &trees, entry, "2026-11-30", "2", "Other").unwrap();
        assert!(!p.merged);
        assert_eq!(p.branch, "bridge/history-other-2026-11-30-2");
        assert!(p.url.is_none(), "no pull request without a real GitHub repository");
        let pushed: Value = serde_json::from_str(&git(&remote, &["show", &format!("{}:{FILE}", p.branch)]).unwrap()).unwrap();
        assert_eq!(pushed["timeline"][3]["name"], "Other");
        assert_eq!(git(&remote, &["rev-parse", "main"]).unwrap(), before, "main untouched");
        assert!(!trees.join(p.branch.replace('/', "-")).exists());
    }
}
