//! Connecting a project to GitHub from the "Not on GitHub" badge: whether the GitHub CLI is there and signed in,
//! then either link a repository that already exists or create a new one. Nothing is created without a click,
//! and the first push goes through the same upload rules as every other backup (no secrets, data only where allowed).
use crate::agents::{check_github_upload, git, github_credentials};
use serde::Serialize;
use std::{path::Path, process::Command};

fn gh() -> Option<&'static str> { ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"].into_iter().find(|p| Path::new(p).exists()) }
fn valid_repo(name: &str) -> bool {
    let parts: Vec<&str> = name.split('/').collect();
    parts.len() == 2 && parts.iter().all(|p| !p.is_empty() && p.len() <= 100 && p.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)))
}
/// "owner/name" from what someone pastes: the name itself, or a github.com web or clone address.
fn repo_name(input: &str) -> Option<String> {
    let t = input.trim().trim_end_matches('/').trim_end_matches(".git");
    let t = t.strip_prefix("https://github.com/").or_else(|| t.strip_prefix("http://github.com/")).or_else(|| t.strip_prefix("git@github.com:")).or_else(|| t.strip_prefix("github.com/")).unwrap_or(t);
    let name = t.split('/').take(2).collect::<Vec<_>>().join("/");
    valid_repo(&name).then_some(name)
}

#[derive(Serialize)]
pub struct GitHubState { cli: bool, user: Option<String>, remote: Option<String>, suggested: String }

#[tauri::command]
pub async fn github_state(workspace: String, project: String) -> Result<GitHubState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let user = gh().and_then(|gh| Command::new(gh).args(["api", "user", "--jq", ".login"]).output().ok())
            .filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|u| !u.is_empty());
        let base = dir.file_name().map(|n| n.to_string_lossy().to_lowercase().replace(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'), "-")).unwrap_or_default();
        // Suggest a name you don't already use: "personal-website" is often taken by the real one.
        let taken = |name: &str| match (gh(), &user) {
            (Some(gh), Some(user)) => Command::new(gh).args(["repo", "view", &format!("{user}/{name}"), "--json", "name"]).output().is_ok_and(|o| o.status.success()),
            _ => false,
        };
        let suggested = (1..20).map(|n| if n == 1 { base.clone() } else { format!("{base}-{n}") }).find(|name| !taken(name)).unwrap_or(base);
        Ok(GitHubState { cli: gh().is_some(), user, remote: crate::project::github_remote(&dir).map(|(name, _)| name), suggested })
    }).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct GitHubAccount { cli: bool, user: Option<String> }

/// Whether the GitHub CLI is installed and signed in, for Bridge's setup check at launch.
#[tauri::command]
pub async fn github_account() -> GitHubAccount {
    tauri::async_runtime::spawn_blocking(|| {
        let user = gh().and_then(|gh| Command::new(gh).args(["api", "user", "--jq", ".login"]).output().ok())
            .filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|u| !u.is_empty());
        GitHubAccount { cli: gh().is_some(), user }
    }).await.unwrap_or(GitHubAccount { cli: false, user: None })
}

/// Opens Terminal with the GitHub CLI's own sign-in, which handles the browser login and stores the token.
#[tauri::command]
pub fn github_sign_in() -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let gh = gh().ok_or("Install the GitHub CLI first.")?;
    // A .command file opens in Terminal by itself, without asking for permission to control Terminal.
    let file = std::env::temp_dir().join("bridge-github-sign-in.command");
    std::fs::write(&file, format!("#!/bin/zsh\n{gh} auth login --web --git-protocol https && echo && echo 'Signed in. You can close this window and go back to Bridge.'\n")).map_err(|e| e.to_string())?;
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    Command::new("/usr/bin/open").arg(&file).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Links an existing repository as the project's GitHub copy, after checking it exists and you can reach it.
#[tauri::command]
pub async fn github_connect(workspace: String, project: String, repository: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let name = repo_name(&repository).ok_or("Use the form owner/name, or paste the repository's GitHub address.")?;
        let gh = gh().ok_or("Install the GitHub CLI first.")?;
        let seen = Command::new(gh).args(["repo", "view", &name, "--json", "name"]).output().map_err(|e| e.to_string())?;
        if !seen.status.success() { return Err(format!("GitHub doesn't show {name} for your account. Check the name, or create it instead.")) }
        attach(&dir, &name)?;
        Ok(name)
    }).await.map_err(|e| e.to_string())?
}

/// Creates a new repository (private unless you choose public) and backs up the project's current code to it.
#[tauri::command]
pub async fn github_create(workspace: String, project: String, name: String, public: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let gh = gh().ok_or("Install the GitHub CLI first.")?;
        let short = name.trim();
        if short.is_empty() || short.len() > 100 || !short.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c)) {
            return Err("Use letters, numbers, dashes or dots for the name.".into())
        }
        let made = Command::new(gh).args(["repo", "create", short, if public { "--public" } else { "--private" }, "--description", "Backed up by Bridge"])
            .output().map_err(|e| e.to_string())?;
        if !made.status.success() { return Err(format!("GitHub didn't create it: {}", String::from_utf8_lossy(&made.stderr).trim())) }
        let url = String::from_utf8_lossy(&made.stdout).trim().to_string();
        let full = repo_name(&url).ok_or("GitHub created it but didn't say where.")?;
        attach(&dir, &full)?;
        Ok(full)
    }).await.map_err(|e| e.to_string())?
}

/// Sets origin and pushes the current branch, if the upload rules allow it; otherwise the link stays and Bridge says why.
fn attach(dir: &Path, name: &str) -> Result<(), String> {
    attach_url(dir, &format!("https://github.com/{name}.git"), name)
}

/// The repository must be empty or share this project's history: Bridge never mixes two unrelated projects
/// (and puts its work into main afterwards). If it would, the project's remote is left exactly as it was.
fn attach_url(dir: &Path, url: &str, name: &str) -> Result<(), String> {
    // A folder linked without Git yet: start its repository with the folder as it is, as a new project's first version.
    if git(dir, &["rev-parse", "--git-dir"]).is_err() { crate::project::baseline(dir)?; }
    let before = git(dir, &["remote", "get-url", "origin"]).ok();
    if before.is_some() { git(dir, &["remote", "set-url", "origin", url])?; } else { git(dir, &["remote", "add", "origin", url])?; }
    let restore = || { let _ = match &before { Some(old) => git(dir, &["remote", "set-url", "origin", old.trim()]), None => git(dir, &["remote", "remove", "origin"]) }; };
    let mut list = github_credentials();
    list.extend(["ls-remote".into(), "--heads".into(), "origin".into()]);
    let heads = match git(dir, &list.iter().map(String::as_str).collect::<Vec<_>>()) { Ok(h) => h, Err(e) => { restore(); return Err(format!("Couldn't reach {name}: {e}")) } };
    if let (Some(first), Ok(head)) = (heads.lines().next(), git(dir, &["rev-parse", "--verify", "HEAD"])) {
        let remote_branch = first.split_whitespace().nth(1).unwrap_or("refs/heads/main").to_string();
        let mut fetch = github_credentials();
        fetch.extend(["fetch".into(), "-q".into(), "origin".into(), remote_branch.clone()]);
        let related = git(dir, &fetch.iter().map(String::as_str).collect::<Vec<_>>()).is_ok()
            && git(dir, &["merge-base", head.trim(), "FETCH_HEAD"]).is_ok();
        if !related {
            restore();
            return Err(format!("{name} already has different work in it, so Bridge didn't connect it: it won't mix two projects. Create a new repository, or connect one that's empty or holds this project."))
        }
    }
    let Ok(head) = git(dir, &["rev-parse", "--verify", "HEAD"]) else { return Ok(()) };
    let branch = git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap_or_else(|_| "main".into());
    check_github_upload(dir, head.trim()).map_err(|e| format!("Connected to {name}, but nothing was pushed yet: {e}"))?;
    let mut args = github_credentials();
    args.extend(["push".into(), "-q".into(), "-u".into(), "origin".into(), format!("HEAD:refs/heads/{}", branch.trim())]);
    git(dir, &args.iter().map(String::as_str).collect::<Vec<_>>()).map(|_| ()).map_err(|e| format!("Connected to {name}, but the first push failed: {e}"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn never_connects_a_repository_with_unrelated_work() {
        let root = tempfile::tempdir().unwrap();
        let git = |dir: &std::path::Path, args: &[&str]| crate::agents::git(dir, args).unwrap();
        let make = |name: &str| {
            let dir = root.path().join(name);
            std::fs::create_dir(&dir).unwrap();
            git(&dir, &["init", "-q", "-b", "main"]);
            git(&dir, &["config", "user.email", "t@example.com"]); git(&dir, &["config", "user.name", "T"]);
            std::fs::write(dir.join("README.md"), name).unwrap();
            git(&dir, &["add", "-A"]); git(&dir, &["commit", "-qm", name]);
            dir
        };
        let real = make("real-site");
        let bare = root.path().join("real-site.git");
        git(root.path(), &["clone", "-q", "--bare", real.to_str().unwrap(), bare.to_str().unwrap()]);
        let sample = make("sample");
        let url = format!("file://{}", bare.display());
        let error = super::attach_url(&sample, &url, "morgan/personal-website").unwrap_err();
        assert!(error.contains("already has different work"), "{error}");
        assert!(crate::agents::git(&sample, &["remote", "get-url", "origin"]).is_err(), "the remote is left as it was");
        assert_eq!(git(&bare, &["rev-parse", "main"]), git(&real, &["rev-parse", "HEAD"]), "nothing was pushed");
        // A folder that isn't a Git repository yet gets one first, then connects.
        let plain = root.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        std::fs::write(plain.join("notes.md"), "x").unwrap();
        let fresh = root.path().join("fresh.git");
        git(root.path(), &["init", "-q", "--bare", fresh.to_str().unwrap()]);
        let _ = super::attach_url(&plain, &format!("file://{}", fresh.display()), "morgan/plain");
        assert!(crate::agents::git(&plain, &["rev-parse", "HEAD"]).is_ok(), "the folder became a repository with a first version");
        assert_eq!(git(&plain, &["remote", "get-url", "origin"]), format!("file://{}", fresh.display()));
        // An empty repository is fine.
        let empty = root.path().join("empty.git");
        git(root.path(), &["init", "-q", "--bare", empty.to_str().unwrap()]);
        super::attach_url(&sample, &format!("file://{}", empty.display()), "morgan/new").unwrap();
        assert_eq!(git(&empty, &["rev-parse", "main"]), git(&sample, &["rev-parse", "HEAD"]));
    }

    #[test]
    fn reads_repository_names_people_paste() {
        for input in ["morgan/planner", "https://github.com/morgan/planner", "https://github.com/morgan/planner.git", "git@github.com:morgan/planner.git", "github.com/morgan/planner/tree/main"] {
            assert_eq!(super::repo_name(input).as_deref(), Some("morgan/planner"), "{input}");
        }
        assert!(super::repo_name("planner").is_none() && super::repo_name("a/b c").is_none());
    }
}
