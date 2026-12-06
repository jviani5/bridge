//! Work done outside Bridge, in Claude Code, Codex or by hand in the project folder, brought back in.
//!
//! Each project gets a secrets file (`.bridge/secrets.env`, never committed) and a short note in AGENTS.md
//! (CLAUDE.md points to it) telling every AI to keep secrets there; everything else is backed up automatically.
//! When Bridge comes back to the front it checks the project folder for changes, unpushed commits and new
//! Claude Code / Codex conversations there, and offers to update: commit and push the work, bring it into
//! Bridge's shared chat line, and import the conversations so they're sorted into components.
use crate::agents::{check_github_upload, data_allowed, git, github_credentials, has_github_remote, looks_private, looks_secret};
use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const SECRETS: &str = ".bridge/secrets.env";
const START: &str = "<!-- bridge:start -->";
const END: &str = "<!-- bridge:end -->";
const NOTE: &str = "## Working with Bridge\n\n\
- Keep every secret (API keys, tokens, passwords) in `.bridge/secrets.env` and read it from there. That file is never committed or pushed.\n\
- Everything else in this project is backed up to GitHub automatically, so never put a secret anywhere else, and don't print secrets in replies or logs.\n";

/// The secrets file, its .gitignore line, and the note for the AIs. Returns the tracked files it changed.
pub fn ensure_conventions(dir: &Path) -> Result<Vec<String>, String> {
    let mut changed = Vec::new();
    let ignore = dir.join(".gitignore");
    let text = std::fs::read_to_string(&ignore).unwrap_or_default();
    if !text.lines().any(|line| line.trim() == SECRETS) {
        let sep = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
        std::fs::write(&ignore, format!("{text}{sep}\n# Bridge: secrets stay on this Mac\n{SECRETS}\n")).map_err(|e| e.to_string())?;
        changed.push(".gitignore".to_string());
    }
    let secrets = dir.join(SECRETS);
    if !secrets.exists() {
        std::fs::create_dir_all(dir.join(".bridge")).map_err(|e| e.to_string())?;
        std::fs::write(&secrets, "# Secrets for this project, one NAME=value per line.\n# Bridge never commits or pushes this file.\n").map_err(|e| e.to_string())?;
    }
    let agents = dir.join("AGENTS.md");
    let text = std::fs::read_to_string(&agents).unwrap_or_default();
    let block = format!("{START}\n{NOTE}{END}");
    let next = match (text.find(START), text.find(END)) {
        (Some(a), Some(b)) if b > a => format!("{}{block}{}", &text[..a], &text[b + END.len()..]),
        _ if text.is_empty() => format!("{block}\n"),
        _ => format!("{}\n\n{block}\n", text.trim_end()),
    };
    if next != text {
        std::fs::write(&agents, next).map_err(|e| e.to_string())?;
        changed.push("AGENTS.md".to_string());
    }
    let claude = dir.join("CLAUDE.md");
    let text = std::fs::read_to_string(&claude).unwrap_or_default();
    if !text.contains("@AGENTS.md") && !text.contains(START) {
        let next = if text.is_empty() { "@AGENTS.md\n".to_string() } else { format!("{}\n\n@AGENTS.md\n", text.trim_end()) };
        std::fs::write(&claude, next).map_err(|e| e.to_string())?;
        changed.push("CLAUDE.md".to_string());
    }
    Ok(changed)
}

#[derive(Serialize, Clone, Debug)]
pub struct OutsideTurn { source: String, at: String, prompt: String, reply: String }
#[derive(Serialize)]
pub struct OutsideState { files: Vec<String>, commits: usize, branch: String, turns: Vec<OutsideTurn>, since: String, private: bool }

/// When Bridge last took in outside work for this folder (kept in the repository's local Git config).
fn since(dir: &Path) -> DateTime<Utc> {
    git(dir, &["config", "--get", "bridge.synced"]).ok().and_then(|s| DateTime::parse_from_rfc3339(s.trim()).ok()).map(|d| d.with_timezone(&Utc))
        .unwrap_or_else(|| Utc::now() - chrono::Duration::days(3))
}
fn parse(at: &str) -> Option<DateTime<Utc>> { DateTime::parse_from_rfc3339(at).ok().map(|d| d.with_timezone(&Utc)) }
fn modified_after(path: &Path, when: DateTime<Utc>) -> bool {
    path.metadata().and_then(|m| m.modified()).map(|t| DateTime::<Utc>::from(t) > when).unwrap_or(false)
}
fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter(|p| matches!(p["type"].as_str(), Some("text" | "input_text" | "output_text")))
            .filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}
/// Instructions, tool output and system notes that CLIs log as "user" messages aren't the person's prompts.
fn is_prompt(text: &str) -> bool {
    let t = text.trim();
    !t.is_empty() && !t.starts_with('<') && !t.starts_with("Caveat:") && !t.contains("<command-name>")
        && !t.starts_with("# AGENTS.md instructions") && !t.contains("<environment_context>")
}
/// Secrets pasted into a prompt (NAME=value for keys, tokens and passwords, and well-known token shapes) are
/// replaced before a conversation comes into Bridge, so they never reach its chats, notes or search.
pub(crate) fn hide_secrets(text: &str) -> String {
    const NAMES: [&str; 7] = ["KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "PWD", "CREDENTIAL"];
    const SHAPES: [(&str, usize); 7] = [("sk-", 20), ("ghp_", 20), ("github_pat_", 20), ("xoxb-", 10), ("xoxp-", 10), ("AKIA", 16), ("AIza", 30)];
    let token = |c: char| c.is_ascii_alphanumeric() || "-_./+=:".contains(c);
    let mut out = String::new();
    let mut rest = text;
    while !rest.is_empty() {
        let start = rest.find(|c: char| token(c)).unwrap_or(rest.len());
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let end = rest.find(|c: char| !token(c)).unwrap_or(rest.len());
        // Sentence punctuation after a value isn't part of it.
        let word = rest[..end].trim_end_matches(['.', ':', ',']);
        let tail = &rest[word.len()..end];
        rest = &rest[end..];
        let named = word.split_once(['=', ':']).filter(|(name, value)| {
            let upper = name.to_ascii_uppercase();
            !value.is_empty() && name.len() >= 3 && NAMES.iter().any(|n| upper.ends_with(n) || upper.contains(&format!("{n}_")))
        });
        if let Some((name, _)) = named { out.push_str(name); out.push_str(&word[name.len()..name.len() + 1]); out.push_str("[secret]") }
        else if SHAPES.iter().any(|(prefix, min)| word.starts_with(prefix) && word.len() >= prefix.len() + min) { out.push_str("[secret]") }
        else { out.push_str(word) }
        out.push_str(tail);
    }
    out
}
fn hide_turn_secrets(mut turns: Vec<OutsideTurn>) -> Vec<OutsideTurn> {
    for t in &mut turns { t.prompt = hide_secrets(&t.prompt); t.reply = hide_secrets(&t.reply) }
    turns
}

fn push_turn(turns: &mut Vec<OutsideTurn>, source: &str, at: &str, prompt: String) {
    turns.push(OutsideTurn { source: source.into(), at: at.into(), prompt: prompt.chars().take(4000).collect(), reply: String::new() });
}

/// Claude Code keeps each folder's conversations in ~/.claude/projects/<folder with every non-alphanumeric as '-'>.
fn claude_turns(dir: &Path, after: DateTime<Utc>) -> Vec<OutsideTurn> {
    let slug: String = dir.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let folder = dirs::home_dir().unwrap_or_default().join(".claude/projects").join(slug);
    let mut turns = Vec::new();
    let Ok(entries) = std::fs::read_dir(&folder) else { return turns };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") || !modified_after(&path, after) { continue }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let mut mine = Vec::new();
        for line in text.lines() {
            let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
            let at = event["timestamp"].as_str().unwrap_or("");
            match event["type"].as_str() {
                Some("user") if event["message"]["role"] == "user" => {
                    let prompt = text_of(&event["message"]["content"]);
                    if is_prompt(&prompt) && parse(at).is_some_and(|t| t > after) { push_turn(&mut mine, "Claude Code", at, prompt) }
                }
                Some("assistant") => if let Some(turn) = mine.last_mut() {
                    let reply = text_of(&event["message"]["content"]);
                    if !reply.trim().is_empty() { turn.reply = reply.chars().take(6000).collect() }
                },
                _ => {}
            }
        }
        turns.extend(mine);
    }
    turns
}

/// Codex keeps conversations in ~/.codex/sessions/YYYY/MM/DD/*.jsonl; the first line names the folder it ran in.
fn codex_turns(dir: &Path, after: DateTime<Utc>) -> Vec<OutsideTurn> {
    let root = dirs::home_dir().unwrap_or_default().join(".codex/sessions");
    let mut files: Vec<PathBuf> = Vec::new();
    let mut stack = vec![root];
    while let Some(folder) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() { stack.push(path) } else if path.extension().and_then(|e| e.to_str()) == Some("jsonl") && modified_after(&path, after) { files.push(path) }
        }
    }
    let target = dir.to_string_lossy().to_string();
    let mut turns = Vec::new();
    for path in files {
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let mut lines = text.lines();
        let Some(first) = lines.next().and_then(|l| serde_json::from_str::<Value>(l).ok()) else { continue };
        if first["payload"]["cwd"].as_str() != Some(target.as_str()) { continue }
        let mut mine = Vec::new();
        for line in lines {
            let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
            let payload = &event["payload"];
            if event["type"] != "response_item" || payload["type"] != "message" { continue }
            let at = event["timestamp"].as_str().unwrap_or("");
            let body = text_of(&payload["content"]);
            match payload["role"].as_str() {
                Some("user") if is_prompt(&body) && parse(at).is_some_and(|t| t > after) => push_turn(&mut mine, "Codex", at, body),
                Some("assistant") => if let Some(turn) = mine.last_mut() { if !body.trim().is_empty() { turn.reply = body.chars().take(6000).collect() } },
                _ => {}
            }
        }
        turns.extend(mine);
    }
    turns
}

/// A code-only project's conversations stay out of Bridge's memory files (see `code_only_project`).
fn conversations_allowed(dir: &Path) -> bool {
    !crate::agents::code_only_project(dir)
}

/// Files Update would commit: never secrets, and data files only where they may be pushed.
fn changed_files(dir: &Path) -> Vec<String> {
    let data_ok = data_allowed(dir);
    git(dir, &["status", "--porcelain", "-uall"]).unwrap_or_default().lines()
        // The helper trims the output, so the first line may have lost the space in " M": skip the status by words.
        .filter_map(|l| l.trim_start().split_once(' ').map(|(_, p)| p.trim_start().trim_matches('"').to_string()))
        .map(|p| p.rsplit(" -> ").next().unwrap_or(&p).to_string())
        .filter(|p| !looks_secret(p) && (data_ok || !looks_private(p))).collect()
}
fn unpushed(dir: &Path) -> usize {
    // A project that isn't on GitHub has nothing waiting to go there.
    if !has_github_remote(dir) { return 0 }
    // Commits the upload rules keep on this Mac (a secret, a data file) can't go either: asking at every launch to
    // bring them in would only fail the same way again. A file over 5 MB is different: bringing the work in takes it
    // out of the commits (`drop_bulky_from`), so that still counts.
    if crate::agents::check_github_upload(dir, "HEAD").is_err_and(|e| !e.contains("over 5 MB")) { return 0 }
    git(dir, &["rev-list", "--count", "HEAD", "--not", "--remotes=origin"]).ok().and_then(|n| n.trim().parse().ok()).unwrap_or(0)
}

/// The commit message for Bridge's own setup (the secrets file line and the note for the AIs).
pub const SETUP_MESSAGE: &str = "Set up Bridge: secrets file and note for AI tools";

/// Joins the outside commit into a chat's draft branch, so the chat's next prompt starts from that work.
fn join_draft(dir: &Path, shared: &str, commit: &str, notes: &mut Vec<String>) -> bool {
    let mut merged = false;
    let draft = format!("refs/heads/{shared}");
    // Where the draft is checked out, if anywhere: Bridge keeps each chat's draft in a folder of its own.
    let list = git(&dir, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    let checked_out = list.split("\n\n").find(|block| block.lines().any(|l| l == format!("branch {draft}")))
        .and_then(|block| block.lines().find_map(|l| l.strip_prefix("worktree ")).map(std::path::PathBuf::from));
    if let Ok(tip) = git(&dir, &["rev-parse", "--verify", &draft]) {
        let tip = tip.trim().to_string();
        let ancestor = |a: &str, b: &str| git(&dir, &["merge-base", "--is-ancestor", a, b]).is_ok();
        if ancestor(commit, &tip) { merged = true }
        else if let Some(tree) = checked_out {
            // Bridge's own chat folder, with nothing uncommitted in it: merge there, so the chat sees the work.
            let own = tree.to_string_lossy().contains("ThoughtWeb Worktrees");
            if !own || !git(&tree, &["status", "--porcelain"]).unwrap_or_default().trim().is_empty() {
                notes.push("Bridge's chat has changes of its own in progress, so the work joins it next time.".into())
            } else if git(&tree, &["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost", "merge", "--no-edit", "-m", "Bring in work from outside Bridge", commit]).is_ok() {
                merged = true
            } else {
                let _ = git(&tree, &["merge", "--abort"]);
                notes.push("Bridge's chat and the outside work changed the same lines; ask the AI to combine them.".into())
            }
        }
        else if ancestor(&tip, commit) { merged = git(&dir, &["update-ref", &draft, commit, &tip]).is_ok() }
        else if let Ok(tree) = git(&dir, &["merge-tree", "--write-tree", &tip, commit]) {
            let tree = tree.lines().next().unwrap_or("").trim().to_string();
            let made = git(&dir, &["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost", "commit-tree", &tree, "-p", &tip, "-p", commit, "-m", "Bring in work from outside Bridge"]);
            if let Ok(made) = made { merged = git(&dir, &["update-ref", &draft, made.trim(), &tip]).is_ok() }
        } else {
            notes.push("Bridge's chat and the outside work changed the same lines; ask the AI to combine them.".into())
        }
    }
    merged
}

/// What changed in the project folder since Bridge last looked: files, commits not on GitHub, outside conversations.
#[tauri::command]
pub async fn outside_state(workspace: String, project: String) -> Result<OutsideState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        if !dir.join(".git").exists() { return Err("Not a Git folder.".into()) }
        let after = since(&dir);
        crate::project::keep_bulky_local(&dir);
        let allowed = conversations_allowed(&dir);
        let mut turns = if allowed { hide_turn_secrets([claude_turns(&dir, after), codex_turns(&dir, after)].concat()) } else { vec![] };
        turns.sort_by(|a, b| a.at.cmp(&b.at));
        Ok(OutsideState {
            files: changed_files(&dir), commits: unpushed(&dir), turns, since: after.to_rfc3339(), private: !allowed,
            branch: git(&dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap_or_default().trim().to_string(),
        })
    }).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Updated { commit: String, pushed: bool, merged: bool, note: String, turns: Vec<OutsideTurn>, draft_tip: Option<String> }

/// Takes outside work into Bridge: secrets file and AI note in place, everything committed (secrets never),
/// pushed to GitHub, and brought into the shared chat branch when one is given.
#[tauri::command]
pub async fn update_from_outside(workspace: String, project: String, shared: Option<String>) -> Result<Updated, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let after = since(&dir);
        let mut notes = Vec::new();
        ensure_conventions(&dir)?;
        // Commit what changed, leaving out anything that looks like a secret.
        crate::project::keep_bulky_local(&dir);
        let files = changed_files(&dir);
        if !files.is_empty() {
            git(&dir, &["add", "-A"])?;
            // Secrets are never committed; data files (CSV, outputs…) only where they may also be pushed.
            let data_ok = data_allowed(&dir);
            for f in git(&dir, &["diff", "--cached", "--name-only"]).unwrap_or_default().lines() {
                if looks_secret(f) || (!data_ok && looks_private(f)) { let _ = git(&dir, &["reset", "-q", "--", f]); }
            }
            if git(&dir, &["diff", "--cached", "--quiet"]).is_ok() { notes.push("Only data or secret files changed, so nothing was committed.".into()) } else {
            // Bridge's own setup gets a message of its own, so it isn't mistaken for project work (and doesn't rewrite the overview).
            let own = files.iter().all(|f| [".gitignore", "AGENTS.md", "CLAUDE.md"].contains(&f.as_str()));
            let message = if own { SETUP_MESSAGE.to_string() } else {
                format!("Work from outside Bridge: {}", files.iter().take(3).map(|f| f.rsplit('/').next().unwrap_or(f)).collect::<Vec<_>>().join(", ")) };
            git(&dir, &["commit", "-q", "-m", &message])
                .or_else(|_| git(&dir, &["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost", "commit", "-q", "-m", &message]))?;
            }
        }
        // Files over 5 MB and bulky folders in commits not on GitHub yet (committed outside Bridge, or before this
        // check existed) would block this backup and every one after it: they leave the commits and stay on this Mac.
        // Never when GitHub may already have this history: with no uploaded commit known here, only an empty repository.
        if has_github_remote(&dir) {
            let base = crate::project::last_uploaded(&dir);
            let empty_remote = || {
                let mut args = github_credentials();
                args.extend(["ls-remote".into(), "--heads".into(), "origin".into()]);
                git(&dir, &args.iter().map(String::as_str).collect::<Vec<_>>()).is_ok_and(|heads| heads.trim().is_empty())
            };
            if base.is_some() || empty_remote() {
                let before = git(&dir, &["rev-parse", "HEAD"]).unwrap_or_default().trim().to_string();
                let dropped = crate::project::drop_bulky_from(&dir, base.as_deref());
                if !dropped.is_empty() { crate::project::follow_rewrite(&dir, &before); }
                if !dropped.is_empty() { notes.push(format!("Too big to back up, so kept on this Mac only: {}.",
                    dropped.iter().take(3).map(|p| p.trim_end_matches('/')).collect::<Vec<_>>().join(", "))) }
            }
        }
        let mut commit = git(&dir, &["rev-parse", "HEAD"])?.trim().to_string();
        let branch = git(&dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap_or_default().trim().to_string();
        // Push the folder's branch, under the same rules as every other backup.
        let mut pushed = false;
        // A branch with GitHub workflows could deploy when pushed; that stays a step the person takes.
        let workflows = !git(&dir, &["ls-tree", "--name-only", &commit, ".github/workflows/"]).unwrap_or_default().trim().is_empty();
        if workflows { notes.push(format!("{branch} has GitHub workflows, so Bridge didn't push it; push it yourself when you're ready.")) }
        // Bridge's chats put their work in main on GitHub, so GitHub's copy may be ahead of this folder: bring it in
        // first (a merge here, in the folder, with its own work committed), so the push adds to it.
        let mut behind_conflict = false;
        if has_github_remote(&dir) && !branch.is_empty() && !workflows {
            let mut fetch = github_credentials();
            fetch.extend(["fetch".into(), "-q".into(), "origin".into(), format!("refs/heads/{branch}:refs/remotes/origin/{branch}")]);
            let _ = git(&dir, &fetch.iter().map(String::as_str).collect::<Vec<_>>());
            let theirs = format!("refs/remotes/origin/{branch}");
            let ahead = git(&dir, &["rev-parse", "--verify", "--quiet", &theirs]).is_ok()
                && git(&dir, &["merge-base", "--is-ancestor", &theirs, &commit]).is_err();
            if ahead {
                if git(&dir, &["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost", "merge", "--no-edit", "-q", "-m", &format!("Bring in {branch} from GitHub"), &theirs]).is_ok() {
                    commit = git(&dir, &["rev-parse", "HEAD"])?.trim().to_string();
                } else {
                    let _ = git(&dir, &["merge", "--abort"]);
                    behind_conflict = true;
                    notes.push(format!("GitHub's {branch} has changes from Bridge's chats that conflict with this work, so it wasn't pushed; ask the AI to combine them."));
                }
            }
        }
        if has_github_remote(&dir) && !branch.is_empty() && !workflows && !behind_conflict {
            match check_github_upload(&dir, &commit) {
                Ok(()) => {
                    let mut args = github_credentials();
                    args.extend(["push".into(), "-q".into(), "origin".into(), format!("{commit}:refs/heads/{branch}")]);
                    match git(&dir, &args.iter().map(String::as_str).collect::<Vec<_>>()) {
                        Ok(_) => { pushed = true; let _ = git(&dir, &["update-ref", &format!("refs/remotes/origin/{branch}"), &commit]); }
                        Err(e) => notes.push(format!("Not pushed yet: {e}")),
                    }
                }
                Err(e) => notes.push(e),
            }
        }
        // Bring it into Bridge's shared chat line, so the next prompt starts from this work.
        let shared = shared.filter(|b| b.starts_with("draft/") && b.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-')));
        let merged = shared.as_deref().is_some_and(|shared| join_draft(&dir, shared, &commit, &mut notes));
        // Where the chat's line now ends, so Bridge shows the chat working from it.
        let draft_tip = shared.filter(|_| merged).and_then(|b| git(&dir, &["rev-parse", "--verify", &format!("refs/heads/{b}")]).ok()).map(|t| t.trim().to_string());
        let mut turns = if conversations_allowed(&dir) { hide_turn_secrets([claude_turns(&dir, after), codex_turns(&dir, after)].concat()) } else { vec![] };
        turns.sort_by(|a, b| a.at.cmp(&b.at));
        let _ = git(&dir, &["config", "bridge.synced", &Utc::now().to_rfc3339()]);
        Ok(Updated { commit, pushed, merged, note: notes.join(" "), turns, draft_tip })
    }).await.map_err(|e| e.to_string())?
}

/// Marks outside work as seen without taking it in ("Not now" keeps it; this is for after an update elsewhere).
#[tauri::command]
pub async fn ensure_project_conventions(workspace: String, project: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || ensure_conventions(&crate::publish::project_dir(&workspace, &project)?))
        .await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn outside_work_joins_the_chat_checked_out_in_bridges_folder() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("project");
        let git = |dir: &std::path::Path, args: &[&str]| crate::agents::git(dir, args).unwrap();
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["config", "user.email", "t@example.com"]); git(&repo, &["config", "user.name", "T"]);
        std::fs::write(repo.join("planner.py"), "a\n").unwrap();
        std::fs::write(repo.join("notes.md"), "n\n").unwrap();
        git(&repo, &["add", "-A"]); git(&repo, &["commit", "-qm", "base"]);
        // The chat's draft, checked out in a folder Bridge keeps, with a change of its own.
        let tree = root.path().join("ThoughtWeb Worktrees").join("draft-1");
        git(&repo, &["worktree", "add", "-q", "-b", "draft/1", tree.to_str().unwrap()]);
        std::fs::write(tree.join("notes.md"), "chat\n").unwrap();
        git(&tree, &["commit", "-qam", "chat"]);
        // Work done outside Bridge, on main.
        std::fs::write(repo.join("planner.py"), "b\n").unwrap();
        git(&repo, &["commit", "-qam", "outside"]);
        let commit = git(&repo, &["rev-parse", "HEAD"]);
        let mut notes = vec![];
        assert!(super::join_draft(&repo, "draft/1", &commit, &mut notes), "{notes:?}");
        assert_eq!(std::fs::read_to_string(tree.join("planner.py")).unwrap(), "b\n");
        assert_eq!(std::fs::read_to_string(tree.join("notes.md")).unwrap(), "chat\n");
        // And the first file in git status keeps its whole name.
        std::fs::write(repo.join("planner.py"), "c\n").unwrap();
        assert_eq!(super::changed_files(&repo), ["planner.py"]);
    }

    #[test]
    fn hides_secrets_pasted_into_prompts() {
        assert_eq!(super::hide_secrets("Here is the test key: CALENDAR_API_KEY=test-cal-1234. Store it."), "Here is the test key: CALENDAR_API_KEY=[secret]. Store it.");
        assert_eq!(super::hide_secrets("use sk-abcdefghijklmnopqrstuvwx and api_token: x"), "use [secret] and api_token: x");
        assert_eq!(super::hide_secrets("Study hours=26; KEYBOARD layout, key=value pairs"), "Study hours=26; KEYBOARD layout, key=[secret] pairs");
    }

    #[test]
    fn sets_up_the_secrets_file_and_the_note_once() {
        let dir = tempfile::tempdir().unwrap();
        crate::agents::git(dir.path(), &["init", "-q"]).unwrap();
        std::fs::write(dir.path().join("AGENTS.md"), "# Project rules\n").unwrap();
        let first = super::ensure_conventions(dir.path()).unwrap();
        assert_eq!(first, [".gitignore", "AGENTS.md", "CLAUDE.md"]);
        assert!(std::fs::read_to_string(dir.path().join("AGENTS.md")).unwrap().starts_with("# Project rules"));
        assert!(super::ensure_conventions(dir.path()).unwrap().is_empty(), "running again changes nothing");
        // The secrets file exists but Git ignores it.
        assert!(dir.path().join(super::SECRETS).exists());
        let status = crate::agents::git(dir.path(), &["status", "--porcelain", "-uall"]).unwrap();
        assert!(!status.contains("secrets.env"), "{status}");
    }

    #[test]
    fn keeps_prompts_and_drops_cli_noise() {
        assert!(super::is_prompt("add more time for computer science"));
        assert!(!super::is_prompt("<environment_context>cwd</environment_context>"));
        assert!(!super::is_prompt("# AGENTS.md instructions for /x"));
        assert!(!super::is_prompt("Caveat: the messages below were generated"));
    }
}
