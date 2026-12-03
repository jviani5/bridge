//! Draft backup status and explicit promotion of a checkpoint to the main branch.
use crate::agents::{git, github_credentials, has_github_remote, check_github_upload};
use serde::Serialize;
use std::{path::{Path, PathBuf}, process::Command};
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
pub(crate) fn main_branch(dir: &Path) -> String {
    git(dir, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).ok()
        .map(|r| r.trim().trim_start_matches("origin/").to_string()).filter(|r| !r.is_empty()).unwrap_or_else(|| "main".into())
}
fn ancestor(dir: &Path, commit: &str, of: &str) -> bool { git(dir, &["merge-base", "--is-ancestor", commit, of]).is_ok() }
fn with_github(dir: &Path, args: &[&str]) -> Result<String, String> {
    let mut all = github_credentials();
    all.extend(args.iter().map(|a| a.to_string()));
    git(dir, &all.iter().map(String::as_str).collect::<Vec<_>>())
}
#[derive(Serialize)]
pub struct DraftState { remote: bool, exists: bool, pushed: bool, merged: bool, main: String }

#[tauri::command]
pub async fn draft_state(workspace: String, project: String, branch: String, commit: Option<String>) -> Result<DraftState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        check_branch(&branch)?;
        let dir = project_dir(&workspace, &project)?;
        let main = main_branch(&dir);
        let exists = git(&dir, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_ok();
        let at = commit.filter(|c| c.len() >= 7 && c.chars().all(|ch| ch.is_ascii_hexdigit())).unwrap_or_else(|| branch.clone());
        Ok(DraftState {
            remote: has_github_remote(&dir), exists,
            pushed: ancestor(&dir, &at, &format!("refs/remotes/origin/{branch}")) || ancestor(&dir, &at, &format!("refs/remotes/origin/{main}")),
            merged: ancestor(&dir, &at, &format!("refs/remotes/origin/{main}")),
            main,
        })
    }).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Promotion {
    Complete { message: String },
    Conflict { main: String, files: Vec<String> },
}

/// Puts a commit into the main branch on GitHub without touching the project folder: a fast-forward when main
/// hasn't moved, otherwise a merge commit. Conflicts stop it with nothing changed.
pub(crate) fn promote(dir: &Path, local: &str, label: &str) -> Result<Promotion, String> {
    let dir = dir.to_path_buf();
    let local = local.to_string();
    check_github_upload(&dir, &local)?;
    let main = main_branch(&dir);
    with_github(&dir, &["fetch", "-q", "origin", &format!("refs/heads/{main}:refs/remotes/origin/{main}")]).map_err(|e| format!("Couldn't read GitHub's {main}: {e}"))?;
    let remote_main = format!("refs/remotes/origin/{main}");
    if ancestor(&dir, &local, &remote_main) { return Ok(Promotion::Complete { message: format!("This work is already in {main}.") }) }
    let target = if ancestor(&dir, &remote_main, &local) {
        git(&dir, &["rev-parse", &local])?.trim().to_string()
    } else {
        let merge = Command::new("git").arg("-C").arg(&dir)
            .args(["merge-tree", "--write-tree", "--name-only", "-z", &remote_main, &local])
            .output().map_err(|e| format!("Could not check for conflicts: {e}"))?;
        let output = String::from_utf8_lossy(&merge.stdout);
        let mut fields = output.split('\0');
        let tree = fields.next().unwrap_or_default();
        if merge.status.code() == Some(1) && !tree.is_empty() {
            let files = fields.take_while(|field| !field.is_empty()).map(str::to_owned).collect();
            return Ok(Promotion::Conflict { main, files });
        }
        if !merge.status.success() || tree.is_empty() {
            return Err(format!("Could not merge with {main}: {}", String::from_utf8_lossy(&merge.stderr).trim()));
        }
        let label: String = label.chars().take(80).collect();
        git(&dir, &["commit-tree", &tree, "-p", &remote_main, "-p", &local, "-m", &format!("Add to {main}: {label}")])?.trim().to_string()
    };
    with_github(&dir, &["push", "-q", "origin", &format!("{target}:refs/heads/{main}")]).map_err(|e| format!("The push to {main} failed: {e}"))?;
    let _ = git(&dir, &["update-ref", &remote_main, &target]);
    Ok(Promotion::Complete { message: format!("Added to {main} on GitHub.") })
}

/// After a chat's work is backed up: put it in main too, then bring the project folder's main up to date when it's
/// checked out there with nothing uncommitted. Only a main with GitHub workflows asks first, since a push there may
/// deploy. Code-only projects go in too: `check_github_upload` still keeps their data off GitHub. Conflicts leave main
/// as it was; the chat offers it by hand.
/// Whether main may take work without asking: not when it has GitHub workflows, since a push there may deploy.
pub(crate) fn main_deploys(dir: &Path, main: &str) -> bool {
    !git(dir, &["ls-tree", "--name-only", &format!("refs/remotes/origin/{main}"), ".github/workflows/"]).unwrap_or_default().trim().is_empty()
}

pub(crate) fn auto_main(dir: &Path, tip: &str, label: &str) -> Result<String, String> {
    let main = main_branch(dir);
    with_github(dir, &["fetch", "-q", "origin", &format!("refs/heads/{main}:refs/remotes/origin/{main}")])?;
    let remote_main = format!("refs/remotes/origin/{main}");
    if main_deploys(dir, &main) { return Ok("asks first: main has GitHub workflows".into()) }
    let outcome = match promote(dir, tip, label)? {
        Promotion::Conflict { .. } => return Ok("conflict".into()),
        Promotion::Complete { message } => message,
    };
    let _ = update_local_main(dir, &main);
    Ok(outcome)
}

/// A project that isn't on GitHub: a chat's work goes straight into the local main when it builds on it, so the
/// project folder shows every change. A main that moved on is left for the chat to offer.
pub(crate) fn local_main(dir: &Path, tip: &str) -> Result<(), String> {
    let main = main_branch(dir);
    let main_ref = format!("refs/heads/{main}");
    if !ancestor(dir, &main_ref, tip) { return Err("Main has moved on".into()) }
    let list = git(dir, &["worktree", "list", "--porcelain"])?;
    let checked_out = list.split("\n\n").find(|entry| entry.lines().any(|l| l == format!("branch {main_ref}")));
    match checked_out.and_then(|entry| entry.lines().find_map(|l| l.strip_prefix("worktree "))) {
        Some(folder) => {
            let folder = Path::new(folder);
            if !git(folder, &["status", "--porcelain", "--untracked-files=no"])?.trim().is_empty() { return Err("Uncommitted work".into()) }
            git(folder, &["merge", "--ff-only", "-q", tip]).map(|_| ())
        }
        None => git(dir, &["update-ref", &main_ref, tip]).map(|_| ()),
    }
}

/// The project folder's own checkout of main follows GitHub's when it can do so without touching anyone's work.
fn update_local_main(dir: &Path, main: &str) -> Result<(), String> {
    let list = git(dir, &["worktree", "list", "--porcelain"])?;
    let first = list.split("\n\n").next().unwrap_or("");
    let folder = first.lines().find_map(|l| l.strip_prefix("worktree ")).ok_or("No project folder")?;
    if !first.lines().any(|l| l == format!("branch refs/heads/{main}")) { return Err("Main isn't checked out".into()) }
    let folder = Path::new(folder);
    if !git(folder, &["status", "--porcelain", "--untracked-files=no"])?.trim().is_empty() { return Err("Uncommitted work".into()) }
    git(folder, &["merge", "--ff-only", "-q", &format!("refs/remotes/origin/{main}")]).map(|_| ())
}

/// Adds the chat's work to the main branch on GitHub: a fast-forward when main hasn't moved, otherwise a merge
/// commit made without touching the project folder. Conflicts stop it with nothing changed.
#[tauri::command]
pub async fn merge_draft(workspace: String, project: String, branch: String, commit: String, label: String) -> Result<Promotion, String> {
    tauri::async_runtime::spawn_blocking(move || {
        check_branch(&branch)?;
        let dir = project_dir(&workspace, &project)?;
        if commit.len() < 7 || commit.len() > 64 || !commit.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("Choose a saved checkpoint.".into());
        }
        let draft_ref = format!("refs/heads/{branch}");
        let local = git(&dir, &["rev-parse", "--verify", &format!("{commit}^{{commit}}")])?;
        if !ancestor(&dir, &local, &draft_ref) {
            return Err("That checkpoint does not belong to this chat.".into());
        }
        promote(&dir, &local, &label)
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod auto_main_tests {
    use crate::agents::git;
    use std::path::Path;

    fn repo_with_origin(root: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
        let origin = root.join("origin.git");
        let dir = root.join("project");
        git(root, &["init", "-q", "--bare", "-b", "main", origin.to_str().unwrap()]).unwrap();
        git(root, &["clone", "-q", origin.to_str().unwrap(), dir.to_str().unwrap()]).unwrap();
        git(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git(&dir, &["config", "user.name", "T"]).unwrap();
        std::fs::write(dir.join("planner.py"), "a\n").unwrap();
        git(&dir, &["add", "-A"]).unwrap();
        git(&dir, &["commit", "-qm", "base"]).unwrap();
        git(&dir, &["push", "-q", "origin", "main"]).unwrap();
        git(&dir, &["remote", "set-head", "origin", "main"]).unwrap();
        (dir, origin)
    }

    #[test]
    fn a_chats_work_goes_into_main_and_the_folder_follows() {
        let root = tempfile::tempdir().unwrap();
        let (dir, origin) = repo_with_origin(root.path());
        let tree = root.path().join("draft");
        git(&dir, &["worktree", "add", "-q", "-b", "draft/1", tree.to_str().unwrap()]).unwrap();
        std::fs::write(tree.join("planner.py"), "b\n").unwrap();
        git(&tree, &["commit", "-qam", "Say tomorrow"]).unwrap();
        let tip = git(&tree, &["rev-parse", "HEAD"]).unwrap();
        let outcome = super::auto_main(&tree, &tip, "Say tomorrow").unwrap();
        assert!(outcome.contains("Added to main"), "{outcome}");
        assert_eq!(git(&origin, &["rev-parse", "main"]).unwrap(), tip, "GitHub's main has the work");
        assert_eq!(std::fs::read_to_string(dir.join("planner.py")).unwrap(), "b\n", "the project folder followed");
    }

    #[test]
    fn a_code_only_projects_work_goes_into_main_too() {
        let root = tempfile::tempdir().unwrap();
        let (dir, origin) = repo_with_origin(root.path());
        git(&dir, &["config", "bridge.codeOnly", "true"]).unwrap();
        git(&dir, &["checkout", "-q", "-b", "draft/1"]).unwrap();
        std::fs::write(dir.join("planner.py"), "b\n").unwrap();
        git(&dir, &["commit", "-qam", "change"]).unwrap();
        let tip = git(&dir, &["rev-parse", "HEAD"]).unwrap();
        assert!(super::auto_main(&dir, &tip, "change").unwrap().contains("Added to main"));
        assert_eq!(git(&origin, &["rev-parse", "main"]).unwrap(), tip);
    }

    #[test]
    fn a_main_with_workflows_asks_first() {
        let root = tempfile::tempdir().unwrap();
        let (dir, origin) = repo_with_origin(root.path());
        std::fs::create_dir_all(dir.join(".github/workflows")).unwrap();
        std::fs::write(dir.join(".github/workflows/deploy.yml"), "on: push\n").unwrap();
        git(&dir, &["add", "-A"]).unwrap();
        git(&dir, &["commit", "-qm", "deploy"]).unwrap();
        git(&dir, &["push", "-q", "origin", "main"]).unwrap();
        let before = git(&origin, &["rev-parse", "main"]).unwrap();
        git(&dir, &["checkout", "-q", "-b", "draft/1"]).unwrap();
        std::fs::write(dir.join("planner.py"), "b\n").unwrap();
        git(&dir, &["commit", "-qam", "change"]).unwrap();
        let tip = git(&dir, &["rev-parse", "HEAD"]).unwrap();
        assert!(super::auto_main(&dir, &tip, "change").unwrap().starts_with("asks first"));
        assert_eq!(git(&origin, &["rev-parse", "main"]).unwrap(), before, "main untouched");
    }
    #[test]
    fn without_github_the_folders_main_still_gets_the_work() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("project");
        std::fs::create_dir(&dir).unwrap();
        git(&dir, &["init", "-q", "-b", "main"]).unwrap();
        git(&dir, &["config", "user.email", "t@example.com"]).unwrap();
        git(&dir, &["config", "user.name", "T"]).unwrap();
        std::fs::write(dir.join("styles.css"), "a\n").unwrap();
        git(&dir, &["add", "-A"]).unwrap();
        git(&dir, &["commit", "-qm", "base"]).unwrap();
        let tree = root.path().join("draft");
        git(&dir, &["worktree", "add", "-q", "-b", "draft/1", tree.to_str().unwrap()]).unwrap();
        std::fs::write(tree.join("styles.css"), "b\n").unwrap();
        git(&tree, &["commit", "-qam", "Use Georgia for the headings"]).unwrap();
        let tip = git(&tree, &["rev-parse", "HEAD"]).unwrap();
        super::local_main(&tree, tip.trim()).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("styles.css")).unwrap(), "b\n", "the project folder shows the change");
        // Work in the folder isn't touched: an uncommitted edit stops it.
        std::fs::write(tree.join("styles.css"), "c\n").unwrap();
        git(&tree, &["commit", "-qam", "next"]).unwrap();
        std::fs::write(dir.join("styles.css"), "mine\n").unwrap();
        let tip = git(&tree, &["rev-parse", "HEAD"]).unwrap();
        assert!(super::local_main(&tree, tip.trim()).is_err());
        assert_eq!(std::fs::read_to_string(dir.join("styles.css")).unwrap(), "mine\n");
    }
}
