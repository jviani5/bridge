//! Inspects and prepares a project folder so Bridge can track its versions with Git.
use crate::agents::git;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Serialize, Debug, PartialEq)]
pub struct ProjectGit {
    /// The folder exists and is a directory.
    pub exists: bool,
    /// The folder is inside a Git repository.
    pub repository: bool,
    /// The current commit as `branch@short-sha`, or empty before the first commit.
    pub head: String,
}

pub fn inspect(path: &Path) -> ProjectGit {
    if !path.is_absolute() || !path.is_dir() {
        return ProjectGit { exists: false, repository: false, head: String::new() };
    }
    let repository = git(path, &["rev-parse", "--is-inside-work-tree"]).is_ok();
    let head = match (git(path, &["rev-parse", "--short", "HEAD"]), git(path, &["rev-parse", "--abbrev-ref", "HEAD"])) {
        (Ok(sha), Ok(branch)) => format!("{branch}@{sha}"),
        _ => String::new(),
    };
    ProjectGit { exists: true, repository, head }
}

/// Biggest file Bridge commits: GitHub backups refuse anything over this (see `check_github_upload`).
const FILE_LIMIT: u64 = 5 * 1024 * 1024;

/// Files over 5 MB, and folders too big to back up (a tool's whole install, a cache), stay on this Mac: before Bridge
/// commits, they go in Git's local ignore list (.git/info/exclude, which is never committed or pushed). One of them in
/// a commit would block every backup after it. For example, a 1 GB tool install committed with a project.
/// A folder bigger than this in all is a tool's install, a cache or a data dump, not something to back up.
const FOLDER_LIMIT: u64 = 200 * 1024 * 1024;
/// Folders tools fill and rebuild on their own: never worth backing up, whatever their size.
const GENERATED: [&str; 13] = ["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".nuxt", ".gradle", ".tox", ".parcel-cache", ".turbo"];
fn generated(path: &str) -> bool { path.trim_end_matches('/').rsplit('/').next().is_some_and(|name| GENERATED.contains(&name)) }

pub(crate) fn keep_bulky_local(dir: &Path) {
    // Walking stops here: past this many files a folder is far too big to be anything but generated.
    const DIR_FILES: usize = 50_000;
    let Ok(status) = git(dir, &["status", "--porcelain", "-z", "--untracked-files=normal"]) else { return };
    let mut skip: Vec<String> = Vec::new();
    for path in status.split('\0').filter_map(|entry| entry.strip_prefix("?? ")) {
        let full = dir.join(path);
        if path.ends_with('/') && generated(path) { skip.push(path.to_string()) } else if path.ends_with('/') {
            let (mut files, mut bytes, mut big, mut inner) = (0usize, 0u64, Vec::new(), Vec::new());
            let mut stack = vec![full];
            'walk: while let Some(folder) = stack.pop() {
                for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                    let Ok(meta) = entry.metadata() else { continue };
                    if meta.is_dir() {
                        // node_modules inside a new folder: that one stays local, the rest is looked at.
                        if generated(&entry.file_name().to_string_lossy()) { inner.push(entry.path()) } else { stack.push(entry.path()) }
                        continue
                    }
                    files += 1;
                    bytes += meta.len();
                    if meta.len() > FILE_LIMIT { big.push(entry.path()) }
                    if files > DIR_FILES || bytes > FOLDER_LIMIT { break 'walk }
                }
            }
            if files > DIR_FILES || bytes > FOLDER_LIMIT { skip.push(path.to_string()) }
            else {
                skip.extend(big.iter().filter_map(|b| b.strip_prefix(dir).ok()).map(|p| p.to_string_lossy().into_owned()));
                skip.extend(inner.iter().filter_map(|b| b.strip_prefix(dir).ok()).map(|p| format!("{}/", p.to_string_lossy())));
            }
        } else if std::fs::metadata(&full).is_ok_and(|m| m.len() > FILE_LIMIT) {
            skip.push(path.to_string())
        }
    }
    stay_local(dir, &skip);
}

/// Adds paths (relative to the project's top folder) to Git's local ignore list, .git/info/exclude.
fn stay_local(dir: &Path, skip: &[String]) {
    if skip.is_empty() { return }
    let Ok(exclude) = git(dir, &["rev-parse", "--git-path", "info/exclude"]) else { return };
    let exclude = dir.join(exclude.trim());
    let mut text = std::fs::read_to_string(&exclude).unwrap_or_default();
    if !text.contains("# Bridge: too big to back up") { text.push_str("\n# Bridge: too big to back up, so kept on this Mac only\n") }
    for path in skip {
        let path = path.trim_end_matches('/');
        // Anchored to the project's top folder, with glob characters escaped so the pattern means just this path.
        let line = format!("/{}", path.chars().map(|c| if "*?[\\".contains(c) { format!("\\{c}") } else { c.to_string() }).collect::<String>());
        if !text.lines().any(|l| l == line) { text.push_str(&line); text.push('\n'); }
    }
    if let Some(parent) = exclude.parent() { let _ = std::fs::create_dir_all(parent); }
    let _ = std::fs::write(&exclude, text);
}

/// Takes files over 5 MB out of commits that were never uploaded (`base..HEAD`, or all of history when `base` is
/// None), so they stop blocking every backup after them. The files stay on disk and in the local ignore list; the
/// commits become one, keeping their messages. Commits already on GitHub are never touched, and a range with merges is
/// left as it is. Returns the paths taken out. Covers what `keep_bulky_local` can't: a big file an AI or the person
/// committed themselves, and a tracked file that grew past the limit.
pub(crate) fn drop_bulky_from(dir: &Path, base: Option<&str>) -> Vec<String> {
    let range: Vec<String> = match base { Some(base) => vec!["HEAD".into(), "--not".into(), base.into()], None => vec!["HEAD".into()] };
    let args = |first: &[&str]| first.iter().map(|s| s.to_string()).chain(range.iter().cloned()).collect::<Vec<_>>();
    let run = |a: Vec<String>| git(dir, &a.iter().map(String::as_str).collect::<Vec<_>>());
    if !run(args(&["rev-list", "--merges"])).unwrap_or_default().trim().is_empty() { return vec![] }
    // Something in the range already on GitHub (an AI pushed it itself): rewriting would split the history.
    let count = |extra: &[&str]| run({ let mut a = args(&["rev-list", "--count"]); a.extend(extra.iter().map(|s| s.to_string())); a }).ok().and_then(|n| n.trim().parse::<usize>().ok());
    if count(&[]) != count(&["--remotes=origin"]) { return vec![] }
    // Every file version the range added, with its size.
    let objects = run(args(&["rev-list", "--objects", "--no-object-names"])).unwrap_or_default();
    let named = run(args(&["rev-list", "--objects"])).unwrap_or_default();
    let mut check = match std::process::Command::new("git").arg("-C").arg(dir).args(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"])
        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn() { Ok(c) => c, Err(_) => return vec![] };
    let input = objects;
    let mut stdin = check.stdin.take();
    let writer = std::thread::spawn(move || { if let Some(s) = stdin.as_mut() { let _ = std::io::Write::write_all(s, input.as_bytes()); } });
    let Ok(out) = check.wait_with_output() else { return vec![] };
    let _ = writer.join();
    let big: std::collections::HashSet<String> = String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| {
        let mut f = l.split(' ');
        let (sha, kind, size) = (f.next()?, f.next()?, f.next()?.parse::<u64>().ok()?);
        (kind == "blob" && size > FILE_LIMIT).then(|| sha.to_string())
    }).collect();
    let mut paths: Vec<String> = named.lines().filter_map(|l| l.split_once(' ')).filter(|(sha, _)| big.contains(*sha)).map(|(_, p)| p.to_string()).collect();
    // Whole folders the range added that are too big in all (a tool's install) or generated (node_modules): the
    // shallowest such folder goes, with everything in it.
    let mut folders: std::collections::BTreeMap<String, u64> = std::collections::BTreeMap::new();
    for line in git(dir, &["ls-tree", "-r", "-l", "-z", "HEAD"]).unwrap_or_default().split('\0') {
        let Some((meta, path)) = line.split_once('\t') else { continue };
        let size = meta.split_whitespace().nth(3).and_then(|n| n.parse::<u64>().ok()).unwrap_or(0);
        let mut at = 0;
        while let Some(i) = path[at..].find('/') { at += i + 1; *folders.entry(path[..at].to_string()).or_default() += size; }
    }
    let mut dropped_folders: Vec<String> = Vec::new();
    for (folder, bytes) in &folders {
        if dropped_folders.iter().any(|d| folder.starts_with(d.as_str())) || !(*bytes > FOLDER_LIMIT || generated(folder)) { continue }
        // Only a folder that is new in the range: one already on GitHub stays as it is.
        let existed = base.is_some_and(|base| git(dir, &["cat-file", "-e", &format!("{base}:{}", folder.trim_end_matches('/'))]).is_ok());
        if !existed { dropped_folders.push(folder.clone()) }
    }
    paths.retain(|p| !dropped_folders.iter().any(|d| p.starts_with(d.as_str())));
    paths.extend(dropped_folders);
    paths.sort(); paths.dedup();
    if paths.is_empty() { return vec![] }
    let messages = run({ let mut a = args(&["log", "--reverse", "--format=%B"]); a.insert(1, "--no-merges".into()); a }).unwrap_or_default();
    let subjects = run(args(&["log", "--reverse", "--format=%s"])).unwrap_or_default();
    let message = if subjects.lines().count() <= 1 { messages.trim().to_string() } else {
        format!("{}\n\n{}", subjects.lines().last().unwrap_or("Work kept together"), subjects.lines().map(|s| format!("- {s}")).collect::<Vec<_>>().join("\n")) };
    let message = if message.is_empty() { "Work from this Mac".to_string() } else { message };
    stay_local(dir, &paths);
    let reset = match base { Some(base) => git(dir, &["reset", "-q", "--soft", base]), None => git(dir, &["update-ref", "-d", "HEAD"]) };
    if reset.is_err() { return vec![] }
    let mut rm = vec!["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--"];
    rm.extend(paths.iter().map(String::as_str));
    let _ = git(dir, &rm);
    let commit = ["commit", "-q", "--no-verify", "--allow-empty", "-m", message.as_str()];
    let _ = git(dir, &commit).or_else(|_| { let mut named = vec!["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost"]; named.extend(commit); git(dir, &named) });
    paths
}

/// After `drop_bulky_from` rewrote `old` into the current HEAD: chat drafts that were exactly at `old` (no work of
/// their own yet) move to the new commit too, so they don't keep the big files and can join this work again. Their
/// working folders are Bridge's own copies; one with uncommitted changes is left as it is.
pub(crate) fn follow_rewrite(dir: &Path, old: &str) {
    let Ok(new) = git(dir, &["rev-parse", "HEAD"]) else { return };
    let new = new.trim();
    if old.is_empty() || old == new { return }
    let folders: Vec<(String, String)> = git(dir, &["worktree", "list", "--porcelain"]).unwrap_or_default().split("\n\n")
        .filter_map(|block| { let path = block.lines().find_map(|l| l.strip_prefix("worktree "))?; let branch = block.lines().find_map(|l| l.strip_prefix("branch refs/heads/"))?; Some((branch.to_string(), path.to_string())) }).collect();
    for branch in git(dir, &["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/draft/"]).unwrap_or_default().lines() {
        let Some((name, at)) = branch.split_once(' ') else { continue };
        if at != old { continue }
        match folders.iter().find(|(b, _)| b == name) {
            Some((_, folder)) => { if git(Path::new(folder), &["status", "--porcelain"]).is_ok_and(|s| s.trim().is_empty()) { let _ = git(Path::new(folder), &["reset", "-q", "--keep", new]); } }
            None => { let _ = git(dir, &["branch", "-f", name, new]); }
        }
    }
}

/// The commit just before the oldest one not on GitHub yet, or None when nothing of this branch is there.
pub(crate) fn last_uploaded(dir: &Path) -> Option<String> {
    let oldest = git(dir, &["rev-list", "--reverse", "HEAD", "--not", "--remotes=origin"]).ok()?.lines().next()?.trim().to_string();
    git(dir, &["rev-parse", "--verify", "--quiet", &format!("{oldest}^")]).ok().map(|s| s.trim().to_string())
}

/// Starts a repository if needed and commits the folder as it is, so it becomes the first version.
pub fn baseline(path: &Path) -> Result<ProjectGit, String> {
    let state = inspect(path);
    if !state.exists {
        return Err("Choose a folder that exists on this Mac.".into());
    }
    if !state.repository {
        git(path, &["init", "-q", "-b", "main"])?;
    }
    if state.head.is_empty() || !git(path, &["status", "--porcelain"])?.is_empty() {
        keep_bulky_local(path);
        git(path, &["add", "-A"])?;
        let commit = ["commit", "-q", "--allow-empty", "-m", "Baseline for Bridge"];
        git(path, &commit).or_else(|_| {
            let mut named = vec!["-c", "user.name=Bridge", "-c", "user.email=bridge@localhost"];
            named.extend(commit);
            git(path, &named)
        })?;
    }
    Ok(inspect(path))
}

/// Where new projects go unless you choose otherwise: ~/Projects.
pub fn default_parent() -> PathBuf {
    dirs::home_dir().unwrap_or_default().join("Projects")
}

/// A folder name from a project name: "Study Planner" → "study-planner".
pub fn folder_name(name: &str) -> String {
    let slug: String = name.trim().to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let slug = slug.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    if slug.is_empty() { "project".into() } else { slug }
}

/// Makes a brand-new project folder with a README that says what it's for.
pub fn create_folder(parent: &Path, name: &str, about: &str) -> Result<PathBuf, String> {
    if !parent.is_absolute() {
        return Err("Choose where to put the project.".into());
    }
    let dir = parent.join(folder_name(name));
    if dir.exists() && std::fs::read_dir(&dir).map_err(|e| e.to_string())?.next().is_some() {
        return Err(format!("{} already exists. Choose another name or location, or use that folder as an existing project.", dir.display()));
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let about = about.trim();
    let readme = format!("# {}\n\n{}\n", name.trim(), if about.is_empty() { "A new project. Describe what it should do here." } else { about });
    std::fs::write(dir.join("README.md"), readme).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// The Personal Website sample's own code: a small static site in three commits that match the sample's versions,
/// plus the measured results as a CSV, so asking for a chart or a look at the homepage works like in a real project.
fn sample_site(dir: &Path) -> Result<(), String> {
    let commit = |message: &str| -> Result<(), String> {
        let run = |args: &[&str]| crate::agents::git(dir, args).map(|_| ());
        run(&["add", "-A"])?;
        run(&["-c", "user.name=Bridge sample", "-c", "user.email=sample@bridge.local", "commit", "-q", "-m", message])
    };
    let write = |path: &str, text: &str| -> Result<(), String> {
        let file = dir.join(path);
        if let Some(parent) = file.parent() { std::fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
        std::fs::write(file, text).map_err(|e| e.to_string())
    };
    crate::agents::git(dir, &["init", "-q", "-b", "main"])?;
    write("README.md", "# Personal Website\n\nA made-up portfolio site, Bridge's sample project. Open `index.html` in a browser.\n\n`data/results.csv` has the Lighthouse performance score and page weight measured for each version.\n")?;
    write("styles.css", r#":root { --bg: #fbfaf7; --text: #1d1d1f; --muted: #6b6b70; --card: #ffffff; --line: #e7e5df; --accent: #5b5bd6; }
@media (prefers-color-scheme: dark) { :root { --bg: #111113; --text: #f2f2f3; --muted: #a0a0a8; --card: #1a1a1d; --line: #2a2a2f; --accent: #9d9dff; } }
* { box-sizing: border-box; }
body { margin: 0; font: 17px/1.6 -apple-system, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); }
main { max-width: 760px; margin: 0 auto; padding: 72px 24px; }
h1 { font-size: 40px; line-height: 1.1; margin: 0 0 12px; letter-spacing: -.02em; }
.intro { color: var(--muted); font-size: 19px; margin: 0 0 40px; }
.projects { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 16px; }
.card { display: block; padding: 18px; border: 1px solid var(--line); border-radius: 14px; background: var(--card); color: inherit; text-decoration: none; }
.card b { display: block; margin-bottom: 4px; }
.card span { color: var(--muted); font-size: 15px; }
.card .shot { height: 110px; border-radius: 9px; margin-bottom: 12px; background: linear-gradient(135deg, #c7d2fe, #fbcfe8); }
footer { margin-top: 48px; color: var(--muted); }
a { color: var(--accent); }
"#)?;
    let page = |cards: &str, extra: &str| format!(r#"<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Morgan Lee</title><link rel="stylesheet" href="styles.css"></head>
<body><main>
<h1>Morgan Lee</h1>
<p class="intro">I build small tools that make studying and planning easier.</p>
<section class="projects">
{cards}
</section>
{extra}
<footer>Get in touch: <a href="mailto:morgan@example.com">morgan@example.com</a></footer>
</main></body>
</html>
"#);
    let card = |href: &str, title: &str, about: &str| format!(r#"  <a class="card" href="{href}"><div class="shot" role="img" aria-label="Screenshot of {title}"></div><b>{title}</b><span>{about}</span></a>"#);
    let cards = [card("#", "Study planner", "Turns a list of exams into a day-by-day plan."), card("#", "Recipe scaler", "Scales a recipe and converts units."), card("#", "Trail log", "Keeps notes from weekend hikes.")].join("\n");
    write("index.html", &page(&cards, ""))?;
    write("data/results.csv", "version,date,lighthouse_performance,page_weight_mb\nOne-page portfolio,2026-11-12,71,1.8\n")?;
    commit("One-page portfolio")?;
    let cards = [card("projects/study-planner.html", "Study planner", "Turns a list of exams into a day-by-day plan."), card("projects/recipe-scaler.html", "Recipe scaler", "Scales a recipe and converts units."), card("projects/trail-log.html", "Trail log", "Keeps notes from weekend hikes.")].join("\n");
    write("index.html", &page(&cards, r#"<p><a href="blog/">Writing</a> · notes on what I build and why.</p>"#))?;
    for (slug, title, about) in [("study-planner", "Study planner", "A command-line tool that reads exam dates and writes a study plan with rest days and review sessions."), ("recipe-scaler", "Recipe scaler", "Scales a recipe to any number of servings and converts between cups and grams."), ("trail-log", "Trail log", "A small app for notes and photos from weekend hikes.")] {
        write(&format!("projects/{slug}.html"), &format!("<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>{title}</title><link rel=\"stylesheet\" href=\"../styles.css\"></head>\n<body><main><p><a href=\"../index.html\">← Morgan Lee</a></p><h1>{title}</h1><p class=\"intro\">{about}</p></main></body></html>\n"))?;
    }
    write("blog/2026-11-18-why-a-portfolio.md", "# Why a portfolio\n\nA place to show what I've built, and what I learned building it.\n")?;
    write("data/results.csv", "version,date,lighthouse_performance,page_weight_mb\nOne-page portfolio,2026-11-12,71,1.8\nProject pages and a blog,2026-11-18,72,1.9\n")?;
    commit("Project pages and a blog")?;
    write("index.html", &page(&cards.replace(r#"<div class="shot""#, r#"<div class="shot" data-format="webp" loading="lazy""#), r#"<p><a href="blog/">Writing</a> · notes on what I build and why.</p>"#))?;
    write("data/results.csv", "version,date,lighthouse_performance,page_weight_mb\nOne-page portfolio,2026-11-12,71,1.8\nProject pages and a blog,2026-11-18,72,1.9\n\"Smaller, faster images\",2026-11-24,96,0.6\n")?;
    commit("Smaller, faster images")?;
    Ok(())
}

/// Creates the sample's folder next to your projects (personal-website, or a free variant of the name) and returns it.
#[tauri::command]
pub async fn sample_project_folder() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let parent = default_parent();
        std::fs::create_dir_all(&parent).map_err(|e| e.to_string())?;
        let dir = (0..50).map(|n| parent.join(if n == 0 { "personal-website".to_string() } else { format!("personal-website-{}", n + 1) }))
            .find(|d| !d.exists()).ok_or("Couldn't find a free folder name for the sample.")?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        sample_site(&dir)?;
        Ok(dir.display().to_string())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn project_default_parent() -> String {
    default_parent().display().to_string()
}

#[tauri::command]
pub async fn project_create_folder(parent: String, name: String, about: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || create_folder(Path::new(&parent), &name, &about).map(|d| d.display().to_string()))
        .await.map_err(|e| e.to_string())?
}

// Both run git, so they stay off the main thread.
#[tauri::command]
pub async fn project_git(path: String) -> ProjectGit {
    tauri::async_runtime::spawn_blocking(move || inspect(Path::new(&path))).await
        .unwrap_or(ProjectGit { exists: false, repository: false, head: String::new() })
}

#[tauri::command]
pub async fn project_baseline(path: String) -> Result<ProjectGit, String> {
    tauri::async_runtime::spawn_blocking(move || baseline(Path::new(&path))).await.map_err(|e| e.to_string())?
}

/// One file a range of commits touched: `A` added, `M` changed, `D` removed, `R` renamed.
#[derive(Serialize, Debug, PartialEq)]
pub struct Change { pub status: String, pub path: String }

/// The files changed between two commits, for a chapter's "what changed" line.
pub fn changes(path: &Path, from: &str, to: &str) -> Result<Vec<Change>, String> {
    let commit = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '^');
    if !commit(from) || !commit(to) { return Err("Not a commit".into()) }
    let out = git(path, &["diff", "--name-status", "--no-renames", from, to])?;
    Ok(out.lines().filter_map(|line| {
        let (status, file) = line.split_once('\t')?;
        Some(Change { status: status.chars().next()?.to_string(), path: file.to_string() })
    }).collect())
}

#[tauri::command]
pub async fn project_changes(path: String, from: String, to: String) -> Result<Vec<Change>, String> {
    tauri::async_runtime::spawn_blocking(move || changes(Path::new(&path), &from, &to)).await.map_err(|e| e.to_string())?
}

/// The code a range changed, as a unified diff (Bridge's own .bridge folder left out), cut at 400 KB.
pub fn diff(path: &Path, from: &str, to: &str) -> Result<String, String> {
    let commit = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '^');
    if !commit(from) || !commit(to) { return Err("Not a commit".into()) }
    let mut out = git(path, &["diff", "--no-renames", "--no-color", "-U3", from, to, "--", ".", ":(exclude).bridge"])?;
    if out.len() > 400_000 {
        let mut end = 400_000;
        while !out.is_char_boundary(end) { end -= 1 }
        out.truncate(end);
        out.push_str("\n… (diff cut short; it's over 400 KB)\n");
    }
    Ok(out)
}

#[tauri::command]
pub async fn project_diff(path: String, from: String, to: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || diff(Path::new(&path), &from, &to)).await.map_err(|e| e.to_string())?
}

/// The project's GitHub repository as "owner/name" and its web address, when its origin is on GitHub.
pub fn github_remote(path: &Path) -> Option<(String, String)> {
    let url = git(path, &["remote", "get-url", "origin"]).ok()?;
    let rest = url.trim().strip_prefix("https://github.com/").or_else(|| url.trim().strip_prefix("git@github.com:"))?;
    let name = rest.trim_end_matches('/').trim_end_matches(".git").to_string();
    if name.split('/').count() != 2 || name.chars().any(|c| !(c.is_ascii_alphanumeric() || "-_./".contains(c))) { return None }
    Some((name.clone(), format!("https://github.com/{name}")))
}

#[derive(Serialize)]
pub struct Remote { pub name: String, pub url: String }

#[tauri::command]
pub async fn project_remote(path: String) -> Option<Remote> {
    tauri::async_runtime::spawn_blocking(move || github_remote(Path::new(&path)).map(|(name, url)| Remote { name, url })).await.ok().flatten()
}

/// A project's long-term history, docs/history/timeline.json, as the repository has it: GitHub's copy of the
/// default branch when there is one (fetched at most every 10 minutes), else the local branch. The working folder
/// isn't touched, so the history is the same one Claude Code and Codex sessions read from the repo.
pub fn history(path: &Path) -> Option<(serde_json::Value, String)> {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static FETCHED: Mutex<Vec<(PathBuf, Instant)>> = Mutex::new(Vec::new());
    let file = "docs/history/timeline.json";
    if crate::agents::has_github_remote(path) {
        let due = { let list = FETCHED.lock().unwrap(); !list.iter().any(|(p, at)| p == path && at.elapsed() < Duration::from_secs(600)) };
        if due && crate::agents::fetch_from_github(path).is_ok() {
            let mut list = FETCHED.lock().unwrap();
            list.retain(|(p, _)| p != path);
            list.push((path.to_path_buf(), Instant::now()));
        }
    }
    let refs = ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master", "HEAD"];
    refs.iter().find_map(|r| {
        let text = git(path, &["show", &format!("{r}:{file}")]).ok()?;
        if text.len() > 2_000_000 { return None }
        let value: serde_json::Value = serde_json::from_str(&text).ok()?;
        value.get("timeline")?.as_array()?;
        Some((value, r.trim_start_matches("refs/remotes/").to_string()))
    })
}

#[derive(Serialize)]
pub struct History { pub doc: serde_json::Value, pub source: String }

#[tauri::command]
pub async fn project_history(path: String) -> Option<History> {
    tauri::async_runtime::spawn_blocking(move || history(Path::new(&path)).map(|(doc, source)| History { doc, source })).await.ok().flatten()
}

#[cfg(test)]
mod sample_tests {
    #[test]
    fn the_sample_site_has_three_versions_and_its_results() {
        let dir = tempfile::tempdir().unwrap();
        super::sample_site(dir.path()).unwrap();
        let log = crate::agents::git(dir.path(), &["log", "--format=%s"]).unwrap();
        assert_eq!(log.lines().collect::<Vec<_>>(), ["Smaller, faster images", "Project pages and a blog", "One-page portfolio"]);
        assert_eq!(std::fs::read_to_string(dir.path().join("data/results.csv")).unwrap().lines().count(), 4);
        assert!(dir.path().join("projects/study-planner.html").exists());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_a_plain_folder_its_first_version() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("index.html"), "<h1>hi</h1>").unwrap();
        let before = inspect(dir.path());
        assert!(before.exists && !before.repository && before.head.is_empty());
        let after = baseline(dir.path()).unwrap();
        assert!(after.repository && after.head.starts_with("main@"), "{after:?}");
        assert!(git(dir.path(), &["status", "--porcelain"]).unwrap().is_empty());
        // Running again on a clean repository leaves it as it is.
        assert_eq!(baseline(dir.path()).unwrap().head, after.head);
        assert!(!inspect(Path::new("relative/path")).exists);
    }

    #[test]
    fn creates_a_brand_new_project_folder() {
        let parent = tempfile::tempdir().unwrap();
        let dir = create_folder(parent.path(), "Study Planner!", "Plans study sessions.").unwrap();
        assert!(dir.ends_with("study-planner"));
        assert_eq!(std::fs::read_to_string(dir.join("README.md")).unwrap(), "# Study Planner!\n\nPlans study sessions.\n");
        assert!(create_folder(parent.path(), "Study Planner", "").is_err(), "won't overwrite a folder with files");
        assert_eq!(folder_name("  My  App 2 "), "my-app-2");
    }

    #[test]
    fn keeps_big_files_and_tool_installs_out_of_commits() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("notes.md"), "x").unwrap();
        std::fs::write(dir.path().join("results [big].json"), vec![b'x'; 6 * 1024 * 1024]).unwrap();
        std::fs::create_dir_all(dir.path().join("tool/lib")).unwrap();
        // A sparse file: 300 MB on paper, so the folder is too big in all, without writing it out.
        std::fs::File::create(dir.path().join("tool/lib/install.dat")).unwrap().set_len(300 * 1024 * 1024).unwrap();
        for i in 0..20 { std::fs::write(dir.path().join(format!("tool/lib/{i}.txt")), "x").unwrap(); }
        std::fs::create_dir_all(dir.path().join("web/node_modules/pkg")).unwrap();
        std::fs::write(dir.path().join("web/node_modules/pkg/index.js"), "x").unwrap();
        std::fs::write(dir.path().join("web/app.js"), "x").unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/app.py"), "print(1)").unwrap();
        std::fs::write(dir.path().join("src/model.bin"), vec![b'x'; 6 * 1024 * 1024]).unwrap();
        baseline(dir.path()).unwrap();
        let files = git(dir.path(), &["ls-files"]).unwrap();
        assert!(files.contains("notes.md") && files.contains("src/app.py"), "{files}");
        assert!(!files.contains("results") && !files.contains("tool/") && !files.contains("model.bin") && !files.contains("node_modules"), "{files}");
        assert!(files.contains("web/app.js"), "{files}");
        assert!(dir.path().join("tool/lib/1.txt").exists() && dir.path().join("src/model.bin").exists(), "nothing is deleted");
        let status = git(dir.path(), &["status", "--porcelain"]).unwrap();
        assert!(status.is_empty(), "the skipped files don't show as changes forever: {status}");
    }

    #[test]
    fn takes_big_files_out_of_commits_not_yet_uploaded() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        std::fs::write(d.join("a.txt"), "a").unwrap();
        baseline(d).unwrap();
        let first = git(d, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        // Committed by hand, so the commit-time check never saw them: one new, one tracked file grown past the limit.
        std::fs::write(d.join("a.txt"), vec![b'x'; 6 * 1024 * 1024]).unwrap();
        std::fs::create_dir_all(d.join("cache")).unwrap();
        std::fs::write(d.join("cache/db.bin"), vec![b'y'; 6 * 1024 * 1024]).unwrap();
        std::fs::write(d.join("b.txt"), "b").unwrap();
        let named = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
        git(d, &[&named[..], &["add", "-A"][..]].concat()).unwrap();
        git(d, &[&named[..], &["commit", "-q", "-m", "Big work"][..]].concat()).unwrap();
        std::fs::write(d.join("c.txt"), "c").unwrap();
        git(d, &[&named[..], &["add", "-A"][..]].concat()).unwrap();
        git(d, &[&named[..], &["commit", "-q", "-m", "More work"][..]].concat()).unwrap();
        let dropped = drop_bulky_from(d, Some(&first));
        assert_eq!(dropped, vec!["a.txt".to_string(), "cache/db.bin".to_string()]);
        let files = git(d, &["ls-files"]).unwrap();
        assert!(files.contains("b.txt") && files.contains("c.txt") && !files.contains("db.bin") && !files.contains("a.txt"), "{files}");
        assert_eq!(git(d, &["rev-parse", "HEAD^"]).unwrap().trim(), first, "the uploaded part of history is untouched");
        assert!(git(d, &["log", "-1", "--format=%B"]).unwrap().contains("- Big work"));
        assert!(git(d, &["status", "--porcelain"]).unwrap().is_empty());
        assert_eq!(std::fs::metadata(d.join("cache/db.bin")).unwrap().len(), 6 * 1024 * 1024, "the file stays on disk");
        assert!(drop_bulky_from(d, Some(&first)).is_empty(), "nothing left to take out");
        // A whole history that was never uploaded (a new repository's first commit).
        let fresh = tempfile::tempdir().unwrap();
        let f = fresh.path();
        git(f, &["init", "-q", "-b", "main"]).unwrap();
        std::fs::write(f.join("big.bin"), vec![b'z'; 6 * 1024 * 1024]).unwrap();
        std::fs::write(f.join("ok.txt"), "ok").unwrap();
        std::fs::create_dir_all(f.join("app/node_modules/x")).unwrap();
        std::fs::write(f.join("app/node_modules/x/i.js"), "x").unwrap();
        git(f, &[&named[..], &["add", "-A"][..]].concat()).unwrap();
        git(f, &[&named[..], &["commit", "-q", "-m", "Baseline"][..]].concat()).unwrap();
        let old = git(f, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        git(f, &["branch", "draft/abc"]).unwrap();
        assert_eq!(drop_bulky_from(f, None), vec!["app/node_modules/".to_string(), "big.bin".to_string()]);
        follow_rewrite(f, &old);
        assert_eq!(git(f, &["rev-parse", "draft/abc"]).unwrap(), git(f, &["rev-parse", "HEAD"]).unwrap(), "a draft with no work of its own follows");
        assert_eq!(git(f, &["ls-files"]).unwrap().trim(), "ok.txt");
    }

    #[test]
    fn lists_what_a_range_of_commits_changed() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "one").unwrap();
        baseline(dir.path()).unwrap();
        let from = git(dir.path(), &["rev-parse", "HEAD"]).unwrap();
        std::fs::write(dir.path().join("a.txt"), "two").unwrap();
        std::fs::write(dir.path().join("b.txt"), "new").unwrap();
        git(dir.path(), &["add", "-A"]).unwrap();
        git(dir.path(), &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "change"]).unwrap();
        let to = git(dir.path(), &["rev-parse", "HEAD"]).unwrap();
        let list = changes(dir.path(), from.trim(), to.trim()).unwrap();
        assert_eq!(list, vec![Change { status: "M".into(), path: "a.txt".into() }, Change { status: "A".into(), path: "b.txt".into() }]);
        assert!(changes(dir.path(), "HEAD; rm", to.trim()).is_err());
    }

    #[test]
    fn reads_a_github_origin() {
        let dir = tempfile::tempdir().unwrap();
        baseline(dir.path()).unwrap();
        assert!(github_remote(dir.path()).is_none());
        git(dir.path(), &["remote", "add", "origin", "https://github.com/someone/thing.git"]).unwrap();
        assert_eq!(github_remote(dir.path()), Some(("someone/thing".into(), "https://github.com/someone/thing".into())));
    }

    #[test]
    fn reads_the_history_timeline_from_the_repository() {
        let dir = tempfile::tempdir().unwrap();
        baseline(dir.path()).unwrap();
        assert!(history(dir.path()).is_none());
        std::fs::create_dir_all(dir.path().join("docs/history")).unwrap();
        std::fs::write(dir.path().join("docs/history/timeline.json"), r#"{"timeline": [{"id": "a", "name": "First", "start": "2026-07", "status": "archived"}]}"#).unwrap();
        assert!(history(dir.path()).is_none(), "only what's committed counts");
        git(dir.path(), &["add", "-A"]).unwrap();
        git(dir.path(), &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "history"]).unwrap();
        let (doc, source) = history(dir.path()).unwrap();
        assert_eq!(doc["timeline"][0]["name"], "First");
        assert_eq!(source, "HEAD");
    }
}
