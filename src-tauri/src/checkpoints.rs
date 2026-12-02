use crate::agents::{check_github_upload, git, github_credentials, has_github_remote, looks_private};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::Path, sync::Mutex};

const HISTORY: &str = "refs/heads/bridge-history";
const REMOTE: &str = "refs/remotes/origin/bridge-history";
const NOTES: &str = "refs/notes/bridge-history";
const PENDING: &str = "refs/bridge/pending/";
static SYNC: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize, Deserialize)]
pub struct Checkpoint {
    commit: String,
    branch: String,
    at: String,
    summary: String,
    component: String,
    files: Vec<String>,
    backed_up: bool,
}

fn remote_git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut command = github_credentials();
    command.extend(args.iter().map(|arg| arg.to_string()));
    git(dir, &command.iter().map(String::as_str).collect::<Vec<_>>())
}

fn read_index(dir: &Path) -> BTreeMap<String, Checkpoint> {
    let mut items = BTreeMap::new();
    let Ok(paths) = git(dir, &["ls-tree", "-rz", "--name-only", REMOTE]) else { return items };
    for path in paths.split('\0').filter(|path| !path.is_empty()) {
        let Ok(json) = git(dir, &["show", &format!("{REMOTE}:{path}")]) else { continue };
        let Ok(mut record) = serde_json::from_str::<Checkpoint>(&json) else { continue };
        if valid_commit(&record.commit) && path.replace('/', "") == record.commit && valid_branch(&record.branch) {
            record.backed_up = true;
            items.insert(record.commit.clone(), record);
        }
    }
    items
}

fn valid_commit(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_branch(branch: &str) -> bool {
    branch != "bridge-history" && crate::agents::valid_branch(branch)
}

fn describe(dir: &Path, commit: &str, branch: &str) -> Result<Option<Checkpoint>, String> {
    let paths = git(dir, &["diff-tree", "--root", "--no-commit-id", "--name-only", "--no-renames", "-r", "-m", "-z", commit])?;
    let mut files = Vec::new();
    for path in paths.split('\0').filter(|path| !path.is_empty()) {
        if !looks_private(path) && !files.iter().any(|file| file == path) {
            files.push(path.to_string());
        }
    }
    if files.is_empty() { return Ok(None) }
    let short = files.iter().take(3).filter_map(|path| path.rsplit('/').next()).collect::<Vec<_>>();
    let summary = format!("Updated {}", short.join(", "));
    let component = files[0].split_once('/').map(|(folder, _)| folder.to_string()).unwrap_or_default();
    let at = git(dir, &["show", "-s", "--format=%cI", commit])?;
    Ok(Some(Checkpoint { commit: commit.into(), branch: branch.into(), at, summary, component, files, backed_up: false }))
}

fn sync_pending(dir: &Path, branch: &str, tip: &str) -> Result<(), String> {
    check_github_upload(dir, tip)?;
    let origin_history = remote_git(dir, &["ls-remote", "--refs", "origin", HISTORY])?;
    if origin_history.is_empty() {
        git(dir, &["update-ref", "-d", REMOTE])?;
        git(dir, &["update-ref", "-d", NOTES])?;
    } else {
        remote_git(dir, &["fetch", "-q", "origin", &format!("+{HISTORY}:{REMOTE}")])?;
        git(dir, &["update-ref", NOTES, REMOTE])?;
    }
    let draft = format!("refs/heads/{branch}");
    let commits = git(dir, &["rev-list", "--reverse", "--first-parent", tip, "--not", "--remotes=origin"])?;
    for commit in commits.lines() {
        if let Some(record) = describe(dir, commit, branch)? {
            let json = serde_json::to_string(&record).map_err(|error| error.to_string())?;
            git(dir, &["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost", "notes", "--ref=bridge-history", "add", "-f", "-m", &json, commit])?;
        }
    }
    let has_index = git(dir, &["rev-parse", "--verify", NOTES]).is_ok();
    let draft_update = format!("{tip}:{draft}");
    let index_update = format!("{NOTES}:{HISTORY}");
    let mut args = vec!["push", "--atomic", "-q", "origin", &draft_update];
    if has_index { args.push(&index_update); }
    remote_git(dir, &args)?;
    let _ = git(dir, &["update-ref", &format!("refs/remotes/origin/{branch}"), tip]);
    if has_index { git(dir, &["update-ref", REMOTE, NOTES])?; }
    // Backed up, so it goes into main too (unless the project asks first, or it conflicts).
    let label = git(dir, &["log", "-1", "--format=%s", tip]).unwrap_or_default();
    // Only chats' drafts: other branches (a proposed history entry) wait for their pull request.
    if branch.starts_with("draft/") { let _ = crate::publish::auto_main(dir, tip, label.trim()); }
    git(dir, &["update-ref", "-d", &format!("{PENDING}{branch}"), tip])?;
    Ok(())
}

pub(crate) fn backup(dir: &Path, branch: &str) -> Result<(), String> {
    if !valid_branch(branch) { return Err("Invalid checkpoint branch.".into()) }
    let _lock = SYNC.lock().map_err(|error| error.to_string())?;
    let sha = git(dir, &["rev-parse", "--verify", "HEAD"])?;
    check_github_upload(dir, &sha)?;
    git(dir, &["update-ref", &format!("{PENDING}{branch}"), &sha])?;
    sync_pending(dir, branch, &sha)
}

/// Backs up every chat branch with work that isn't on GitHub yet: earlier pushes that failed (pending marks) and any
/// branch whose newest commits never got a push attempt. Runs whenever a project's saved points are listed, and
/// for every project in the background (`sweep_all`), so nothing depends on which project is open.
fn sweep(dir: &Path) -> Result<(), String> {
        let pending = git(dir, &["for-each-ref", "--format=%(refname) %(objectname)", PENDING])?;
        let mut retried = std::collections::BTreeSet::new();
        for (name, sha) in pending.lines().filter_map(|line| line.split_once(' ')) {
            let Some(branch) = name.strip_prefix(PENDING).filter(|branch| valid_branch(branch)) else { continue };
            if valid_commit(sha) { retried.insert(branch.to_string()); let _ = sync_pending(dir, branch, sha); }
        }
        // Any chat branch with work that isn't on GitHub is backed up too, so nothing depends on an earlier push
        // having been attempted (a blocked or interrupted one left no pending mark).
        let drafts = git(dir, &["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/draft/"])?;
        for (branch, sha) in drafts.lines().filter_map(|line| line.split_once(' ')) {
            if retried.contains(branch) || !valid_branch(branch) || !valid_commit(sha) { continue }
            let unpushed = git(dir, &["rev-list", "--count", sha, "--not", "--remotes=origin"]).ok().and_then(|n| n.trim().parse::<u32>().ok()).unwrap_or(0);
            if unpushed > 0 && check_github_upload(dir, sha).is_ok() {
                let _ = git(dir, &["update-ref", &format!("{PENDING}{branch}"), sha]);
                let _ = sync_pending(dir, branch, sha);
            }
        }
    Ok(())
}

/// Every linked project in every workspace, swept for un-backed-up work. Started at launch and every 5 minutes.
pub(crate) fn sweep_all() {
    let Ok(root) = thoughtweb::root() else { return };
    let Ok(store) = thoughtweb::Store::open(root) else { return };
    let Ok(workspaces) = store.list() else { return };
    for workspace in workspaces {
        let Ok(graph) = store.load(&workspace.id) else { continue };
        let Ok(folder) = store.workspace_folder(&workspace.id) else { continue };
        for linked in &graph.projects {
            let dir = thoughtweb::paths::local_path(&folder, linked);
            if !dir.join(".git").exists() || !has_github_remote(&dir) { continue }
            let Ok(_lock) = SYNC.lock() else { return };
            let _ = sweep(&dir);
        }
    }
}

#[tauri::command]
pub async fn project_checkpoints(workspace: String, project: String) -> Result<Vec<Checkpoint>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let _lock = SYNC.lock().map_err(|error| error.to_string())?;
        if !has_github_remote(&dir) { return Ok(vec![]) }
        sweep(&dir)?;
        let _ = remote_git(&dir, &["fetch", "-q", "origin", &format!("+{HISTORY}:{REMOTE}")]);
        let mut items = read_index(&dir);
        // Older Bridge drafts can be recovered from Git when their history is already available locally.
        let refs = git(&dir, &["for-each-ref", "--format=%(refname)", "refs/remotes/origin/draft/"])?;
        for reference in refs.lines() {
            let Some(branch) = reference.strip_prefix("refs/remotes/origin/") else { continue };
            let history = git(&dir, &["log", "--first-parent", "-80", "--format=%H", reference, "--not", "refs/remotes/origin/HEAD"])
                .or_else(|_| git(&dir, &["log", "--first-parent", "-80", "--format=%H", reference, "--not", "refs/remotes/origin/main"]))
                .unwrap_or_default();
            for commit in history.lines() {
                if !valid_commit(commit) || items.contains_key(commit) { continue }
                if let Ok(Some(item)) = describe(&dir, commit, branch) {
                    items.insert(commit.to_string(), item);
                }
            }
        }
        Ok(items.into_values().collect())
    }).await.map_err(|error| error.to_string())?
}

/// Reads commit metadata from the linked checkout. External work stays in its own Git history.
#[tauri::command]
pub async fn project_checkout_history(workspace: String, project: String) -> Result<Vec<Checkpoint>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let branch = git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        let commits = git(&dir, &["log", "--first-parent", "-15", "--format=%H", "HEAD", "--"])?;
        let mut records = Vec::new();
        for commit in commits.lines().filter(|commit| valid_commit(commit)) {
            if let Some(record) = describe(&dir, commit, &branch)? {
                records.push(record);
            }
        }
        Ok(records)
    }).await.map_err(|error| error.to_string())?
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
pub struct CheckoutPush {
    repository: String,
    branch: String,
    commit: String,
    base: String,
    count: usize,
}

fn checkout_push_plan(dir: &Path) -> Result<Option<CheckoutPush>, String> {
    let url = git(dir, &["remote", "get-url", "--all", "--push", "origin"]).unwrap_or_default();
    let fetch = git(dir, &["remote", "get-url", "--all", "origin"]).unwrap_or_default();
    // Require a single, recognizable destination. Never send a remote URL with embedded credentials to the UI.
    let Some(repository) = url.strip_prefix("https://github.com/").or_else(|| url.strip_prefix("git@github.com:")).or_else(|| url.strip_prefix("ssh://git@github.com/")) else { return Ok(None) };
    let repository = repository.strip_suffix(".git").unwrap_or(repository);
    let valid_part = |part: &str| !part.is_empty() && part != "." && part != ".."
        && part.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'));
    if url != fetch || !repository.split_once('/').is_some_and(|(owner, name)| valid_part(owner) && valid_part(name))
    {
        return Ok(None);
    }
    let branch = git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap_or_default();
    if !valid_branch(&branch) { return Ok(None) }
    let commit = git(dir, &["rev-parse", "--verify", "HEAD"])?;
    let tracking = format!("refs/remotes/origin/{branch}");
    let Ok(base) = git(dir, &["rev-parse", "--verify", &tracking]) else { return Ok(None) };
    let count = git(dir, &["rev-list", "--count", &format!("{base}..{commit}")])?
        .parse::<usize>().map_err(|e| e.to_string())?;
    Ok((count > 0).then(|| CheckoutPush { repository: repository.into(), branch, commit, base, count }))
}

#[tauri::command]
pub async fn checkout_pending_push(workspace: String, project: String) -> Result<Option<CheckoutPush>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        checkout_push_plan(&crate::publish::project_dir(&workspace, &project)?)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn push_checkout(workspace: String, project: String, approved: CheckoutPush) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let _lock = SYNC.lock().map_err(|e| e.to_string())?;
        if checkout_push_plan(&dir)?.as_ref() != Some(&approved) {
            return Err("The checkout or destination changed. Review it again before pushing.".into());
        }
        check_github_upload(&dir, &approved.commit)?;
        let target = format!("{}:refs/heads/{}", approved.commit, approved.branch);
        remote_git(&dir, &["push", "--no-follow-tags", "origin", &target])?;
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fetch_checkpoint(workspace: String, project: String, branch: String, commit: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !valid_commit(&commit) || !valid_branch(&branch) { return Err("Invalid checkpoint.".into()) }
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let revision = format!("{commit}^{{commit}}");
        if git(&dir, &["rev-parse", "--verify", &revision]).is_ok() { return Ok(()) }
        if has_github_remote(&dir) {
            let _ = remote_git(&dir, &["fetch", "-q", "origin", &format!("refs/heads/{branch}")]);
            if git(&dir, &["rev-parse", "--verify", &revision]).is_ok() { return Ok(()) }
        }
        Err("That checkpoint could not be recovered from this Mac or GitHub.".into())
    }).await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn save(dir: &Path, name: &str) {
        git(dir, &["add", "-A"]).unwrap();
        git(dir, &["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", name]).unwrap();
    }

    #[test]
    fn reviews_only_committed_local_work_and_rejects_stale_approval() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        git(dir, &["init", "-q", "-b", "main"]).unwrap();
        git(dir, &["remote", "add", "origin", "https://github.com/example/fixture.git"]).unwrap();
        let file = dir.join("planner.py");
        std::fs::write(&file, "# baseline").unwrap();
        save(dir, "Baseline");
        git(dir, &["update-ref", "refs/remotes/origin/main", "HEAD"]).unwrap();
        std::fs::write(&file, "# local edit").unwrap();
        assert!(checkout_push_plan(dir).unwrap().is_none());
        save(dir, "Committed external edit");
        let plan = checkout_push_plan(dir).unwrap().unwrap();
        assert_eq!(plan.repository, "example/fixture");
        assert_eq!(plan.branch, "main");
        assert_eq!(plan.count, 1);
        check_github_upload(dir, &plan.commit).unwrap();

        std::fs::write(dir.join(".env"), "synthetic fixture").unwrap();
        save(dir, "Second commit");
        let updated = checkout_push_plan(dir).unwrap().unwrap();
        assert_ne!(plan.commit, updated.commit);
        assert!(check_github_upload(dir, &updated.commit).unwrap_err().contains("secret"));
        git(dir, &["config", "bridge.codeOnly", "true"]).unwrap();
        let same_rules = checkout_push_plan(dir).unwrap().unwrap();
        assert_eq!(same_rules.count, updated.count);
        assert!(check_github_upload(dir, &same_rules.commit).is_err());
    }

    #[test]
    fn publishes_index_with_draft_and_recovers_it_from_a_clean_repo() {
        let temp = tempfile::tempdir().unwrap();
        let remote = temp.path().join("remote.git");
        let source = temp.path().join("source");
        let fresh = temp.path().join("fresh");
        let origin = remote.to_str().unwrap();
        git(temp.path(), &["init", "-q", "--bare", "-b", "main", origin]).unwrap();
        git(temp.path(), &["init", "-q", "-b", "main", source.to_str().unwrap()]).unwrap();
        git(&source, &["remote", "add", "origin", origin]).unwrap();
        std::fs::write(source.join("README.md"), "Base").unwrap();
        save(&source, "Base");
        git(&source, &["push", "-q", "origin", "main"]).unwrap();

        git(&source, &["checkout", "-qb", "draft/test"]).unwrap();
        std::fs::write(source.join("weekly_rest.py"), "# synthetic").unwrap();
        save(&source, "Private chat text stays local to Bridge’s index");
        let commit = git(&source, &["rev-parse", "HEAD"]).unwrap();
        backup(&source, "draft/test").unwrap();
        assert!(git(&source, &["rev-parse", "--verify", "refs/bridge/pending/draft/test"]).is_err());

        git(temp.path(), &["clone", "-q", "--no-local", "--single-branch", origin, fresh.to_str().unwrap()]).unwrap();
        git(&fresh, &["fetch", "-q", "origin", &format!("{HISTORY}:{REMOTE}")]).unwrap();
        let record = read_index(&fresh).remove(&commit).unwrap();
        assert_eq!(record.summary, "Updated weekly_rest.py");
        assert_eq!(record.branch, "draft/test");
        // The chat's work also went into main, so even a clone of main alone has it.
        assert!(git(&fresh, &["cat-file", "-t", &commit]).is_ok());
        git(&fresh, &["fetch", "-q", "origin", "refs/heads/draft/test"]).unwrap();
        assert_eq!(git(&fresh, &["show", &format!("{commit}:weekly_rest.py")]).unwrap(), "# synthetic");

        let (restored, _) = crate::agents::revert_tree(
            &fresh, &temp.path().join("worktrees"), "draft/restored", None, &commit, "Restore checkpoint",
        ).unwrap();
        assert_eq!(git(&fresh, &["show", &format!("{restored}:weekly_rest.py")]).unwrap(), "# synthetic");

        std::fs::write(source.join(".env"), "synthetic").unwrap();
        save(&source, "Protected fixture");
        std::fs::remove_file(source.join(".env")).unwrap();
        save(&source, "Remove fixture");
        assert!(backup(&source, "draft/test").unwrap_err().contains("secret"));
        assert_eq!(git(&remote, &["rev-parse", "refs/heads/draft/test"]).unwrap(), commit);
    }
}
