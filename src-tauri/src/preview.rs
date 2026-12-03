//! Shows the exact version of the product a node points at.
//!
//! A node's Git reference (`branch@sha` or any commit-ish) is checked out read-only into a
//! detached worktree per commit, and a small loopback-only HTTP server serves those files so
//! the inspector can render the version in an iframe.
use crate::agents::{git, worktrees_root};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use thoughtweb::Store;

static SERVER: OnceLock<u16> = OnceLock::new();
static ROOTS: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();

fn roots() -> &'static Mutex<HashMap<String, PathBuf>> {
    ROOTS.get_or_init(Default::default)
}

#[derive(Serialize)]
pub struct Preview {
    pub url: String,
    pub commit: String,
    /// The version has an index.html to show as a page. Otherwise it's shown as code.
    pub site: bool,
    /// The version's README, for versions that aren't websites.
    pub readme: Option<String>,
    /// Tracked files in the version, for versions that aren't websites.
    pub files: Vec<String>,
    /// How the version runs and what it printed, from `.thoughtweb/run.json` and its saved outputs.
    pub run: Option<RunRecord>,
    /// Images the version saved under `.thoughtweb/output/`, as paths to append to `url`.
    pub charts: Vec<String>,
}

/// Image files a version committed under `.thoughtweb/output/`, sorted by name.
pub fn charts(dir: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir.join(".thoughtweb/output")) else { return Vec::new() };
    let mut names: Vec<String> = entries.flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| e.file_name().to_str().map(str::to_string))
        .filter(|n| matches!(n.rsplit('.').next().map(str::to_ascii_lowercase).as_deref(), Some("png" | "jpg" | "jpeg" | "svg" | "webp" | "gif")))
        .collect();
    names.sort();
    names.truncate(24);
    names.into_iter().map(|n| format!(".thoughtweb/output/{n}")).collect()
}

#[derive(Serialize, Debug, Clone)]
pub struct RunRecord {
    /// Settings and assumptions as name-value pairs, in the order the version lists them.
    pub setup: Vec<(String, String)>,
    pub runs: Vec<RunOutput>,
    /// How long each command may run, in seconds: `"limit"` in run.json, 60 by default, at most 30 minutes.
    pub limit: u64,
}

#[derive(Serialize, Debug, Clone)]
pub struct RunOutput {
    pub name: String,
    pub command: String,
    /// What the command printed when the version was built, if it was saved.
    pub output: Option<String>,
    /// `METRIC Name=value;unit;higher` lines from the saved output.
    pub metrics: Vec<thoughtweb::Metric>,
}

/// Reads `METRIC Name=value;unit;higher|lower` lines that a run printed, in order, last value per name winning.
pub fn output_metrics(text: &str) -> Vec<thoughtweb::Metric> {
    let mut out: Vec<thoughtweb::Metric> = Vec::new();
    for line in text.lines() {
        let Some(rest) = line.trim().strip_prefix("METRIC ") else { continue };
        let Ok(m) = thoughtweb::Metric::parse(rest) else { continue };
        if m.name.is_empty() || m.name.chars().count() > 60 || !m.value.is_finite() { continue }
        if let Some(o) = out.iter_mut().find(|o| o.name.eq_ignore_ascii_case(&m.name)) {
            *o = m;
        } else if out.len() < 24 {
            out.push(m);
        }
    }
    out
}

/// File name a run's output is saved under: the run name with anything unsafe removed.
pub fn output_file(name: &str) -> String {
    let clean: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.') { c } else { '-' }).collect();
    format!("{}.txt", clean.trim().trim_matches('.'))
}

/// Reads `.thoughtweb/run.json` and the outputs saved beside it.
pub fn read_run(dir: &Path) -> Option<RunRecord> {
    let text = std::fs::read_to_string(dir.join(".thoughtweb/run.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    let setup = json.get("setup").and_then(|v| v.as_object()).map(|map| map.iter().take(40).map(|(k, v)| {
        (k.chars().take(80).collect(), v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()).chars().take(300).collect())
    }).collect()).unwrap_or_default();
    let runs = json.get("runs").and_then(|v| v.as_array()).map(|list| list.iter().take(5).filter_map(|r| {
        let name: String = r.get("name")?.as_str()?.chars().take(80).collect();
        let command: String = r.get("command")?.as_str()?.chars().take(500).collect();
        let saved = dir.join(".thoughtweb/output").join(output_file(&name));
        let output = std::fs::read(&saved).ok().map(|b| String::from_utf8_lossy(&b[..b.len().min(200_000)]).into_owned());
        let metrics = output.as_deref().map(output_metrics).unwrap_or_default();
        Some(RunOutput { name, command, output, metrics })
    }).collect()).unwrap_or_default();
    // `"limit"` belongs at the top of run.json; a limit written on a run entry counts too.
    let per_run = json.get("runs").and_then(|v| v.as_array()).and_then(|l| l.iter().filter_map(|r| r.get("limit")?.as_u64()).max());
    let limit = json.get("limit").and_then(|v| v.as_u64()).or(per_run).unwrap_or(60).clamp(1, 1800);
    Some(RunRecord { setup, runs, limit })
}

/// What a version that isn't a website contains: its README and its tracked files.
pub fn describe(dir: &Path) -> (Option<String>, Vec<String>) {
    let readme = ["README.md", "readme.md", "README", "README.txt"].iter()
        .map(|name| dir.join(name)).find(|p| p.is_file())
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|text| text.chars().take(60_000).collect());
    let files = git(dir, &["ls-files"]).map(|list| list.lines().take(400).map(str::to_string).collect()).unwrap_or_default();
    (readme, files)
}

/// The commit part of a node's Git reference: `branch@sha` → `sha`, anything else as written.
pub fn revision(git_ref: &str) -> &str {
    let r = git_ref.trim();
    r.rsplit_once('@').map(|(_, sha)| sha).filter(|sha| !sha.is_empty()).unwrap_or(r)
}

fn valid_revision(rev: &str) -> bool {
    !rev.is_empty() && rev.len() <= 120 && !rev.starts_with('-')
        && rev.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/' | '.' | '~' | '^'))
}

/// Checks out `rev` read-only, once per commit, and returns the folder and full commit.
pub fn snapshot(project: &Path, root: &Path, rev: &str) -> Result<(PathBuf, String), String> {
    if !valid_revision(rev) {
        return Err(format!("“{rev}” is not a Git version Bridge can show."));
    }
    let top = git(project, &["rev-parse", "--show-toplevel"]).map_err(|_| "The linked project folder is not a Git repository.".to_string())?;
    let top = Path::new(&top);
    let find = || git(top, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")]);
    // A teammate's version may only be on GitHub so far: fetch once before giving up.
    let commit = find()
        .or_else(|_| git(top, &["fetch", "-q", "origin"]).and_then(|_| find()))
        .map_err(|_| format!("Version {rev} is not in the linked repository yet."))?;
    let dir = root.join(".versions").join(&commit[..12]);
    if !dir.join(".git").exists() {
        std::fs::create_dir_all(dir.parent().unwrap()).map_err(|e| e.to_string())?;
        git(top, &["worktree", "add", "--detach", &dir.to_string_lossy(), &commit])?;
    }
    Ok((dir, commit))
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn decode(path: &str) -> Option<String> {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Maps a request path like `/<token>/css/site.css` to a file inside that token's folder.
pub fn resolve(roots: &HashMap<String, PathBuf>, raw: &str) -> Option<PathBuf> {
    let path = decode(raw.split(['?', '#']).next()?)?;
    let mut parts = path.trim_start_matches('/').splitn(2, '/');
    let root = roots.get(parts.next()?)?;
    let rest = Path::new(parts.next().unwrap_or(""));
    if rest.components().any(|c| !matches!(c, Component::Normal(_))) {
        return None;
    }
    let mut file = root.join(rest);
    if file.is_dir() {
        file = file.join("index.html");
    }
    let file = file.canonicalize().ok()?;
    (file.starts_with(root.canonicalize().ok()?) && file.is_file() && !file.components().any(|c| c.as_os_str() == ".git")).then_some(file)
}

fn respond(mut stream: TcpStream) {
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() {
        return;
    }
    let mut words = line.split_whitespace();
    let (method, target) = (words.next().unwrap_or(""), words.next().unwrap_or("/"));
    if method == "GET" && target.starts_with("/replay-") {
        let page = replay_pages().lock().unwrap().iter().find(|(key, _)| key == target).map(|(_, html)| html.clone());
        if let Some(body) = page {
            let head = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline' {CHART_LIBRARIES}; style-src 'unsafe-inline' https://fonts.googleapis.com {CHART_LIBRARIES}; font-src data: https://fonts.gstatic.com; img-src data: blob:; base-uri 'none'; form-action 'none'\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body);
            return;
        }
    }
    let found = (method == "GET" || method == "HEAD")
        .then(|| resolve(&roots().lock().unwrap(), target))
        .flatten();
    let (status, kind, body) = match found.and_then(|f| std::fs::read(&f).ok().map(|b| (f, b))) {
        Some((file, body)) => ("200 OK", content_type(&file), body),
        None => ("404 Not Found", "text/plain; charset=utf-8", b"Not found in this version.".to_vec()),
    };
    let head = format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n", body.len());
    let _ = stream.write_all(head.as_bytes());
    if method != "HEAD" {
        let _ = stream.write_all(&body);
    }
}

fn port() -> Result<u16, String> {
    if let Some(port) = SERVER.get() {
        return Ok(*port);
    }
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("Could not start the preview server: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || respond(stream));
        }
    });
    Ok(*SERVER.get_or_init(|| port))
}

#[tauri::command]
pub async fn version_preview(workspace: String, node: String) -> Result<Preview, String> {
    // Off the main thread: making a snapshot runs git in the project folder.
    tauri::async_runtime::spawn_blocking(move || version_preview_now(workspace, node)).await.map_err(|e| e.to_string())?
}
fn version_preview_now(workspace: String, node: String) -> Result<Preview, String> {
    let data = thoughtweb::root().map_err(|e| e.to_string())?;
    let store = Store::open(data).map_err(|e| e.to_string())?;
    let graph = store.load(&workspace).map_err(|e| e.to_string())?;
    let folder = store.workspace_folder(&workspace).map_err(|e| e.to_string())?;
    let item = graph.nodes.iter().find(|n| n.id == node).ok_or("That node no longer exists.")?;
    if item.git.trim().is_empty() {
        return Err("This node has no Git version yet.".into());
    }
    let project = graph.projects.first().ok_or("Link the project folder to this workspace to see its versions.")?;
    let (dir, commit) = snapshot(&thoughtweb::paths::local_path(&folder, project), &worktrees_root(&workspace)?, revision(&item.git))?;
    let token = commit[..12].to_string();
    let site = dir.join("index.html").is_file();
    let (readme, files) = if site { (None, Vec::new()) } else { describe(&dir) };
    let run = if site { None } else { read_run(&dir) };
    let charts = charts(&dir);
    roots().lock().unwrap().insert(token.clone(), dir);
    Ok(Preview { url: format!("http://127.0.0.1:{}/{token}/", port()?), commit: token, site, readme, files, run, charts })
}

#[derive(Serialize)]
pub struct LiveRun {
    pub name: String,
    pub command: String,
    pub output: String,
    pub code: Option<i32>,
    pub seconds: f32,
    pub metrics: Vec<thoughtweb::Metric>,
}

/// macOS sandbox profile for runs: everything a script normally does, except reaching the network,
/// so a backtest can never contact a broker, a cloud service, or a data API.
const NO_NETWORK: &str = "(version 1)(allow default)(deny network*)";

/// Makes the project's ignored data reachable from a version's checkout or an AI's working copy, so its
/// code runs on the same data as the project folder. Links each ignored path (never `.env` files, the
/// recovery folder, or Git internals) and lists the links in the repository's `info/exclude`, so a link is
/// never committed even where `.gitignore` only matches the real folder (as `data/` does).
pub fn link_data(project: &Path, dir: &Path) -> Result<usize, String> {
    let top = git(project, &["rev-parse", "--show-toplevel"])?;
    let top = Path::new(&top);
    let list = git(top, &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"])?;
    let mut linked = Vec::new();
    for rel in list.lines().map(|l| l.trim_end_matches('/')).filter(|l| !l.is_empty()) {
        let path = Path::new(rel);
        if path.components().any(|c| {
            let c = c.as_os_str().to_string_lossy();
            c == ".git" || c == ".thoughtweb" || c.starts_with(".env") || c == ".recovery" || c == "__pycache__" || c == ".DS_Store"
        }) || path.is_absolute() || rel.contains("..") {
            continue;
        }
        let target = dir.join(path);
        if target.symlink_metadata().is_ok() { continue }
        if let Some(parent) = target.parent() { std::fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
        std::os::unix::fs::symlink(top.join(path), &target).map_err(|e| e.to_string())?;
        linked.push(rel.to_string());
    }
    if !linked.is_empty() {
        let common = git(top, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
        let exclude = Path::new(&common).join("info").join("exclude");
        let existing = std::fs::read_to_string(&exclude).unwrap_or_default();
        let escape = |rel: &str| {
            let body: String = rel.chars().flat_map(|c| if matches!(c, '\\' | '*' | '?' | '[') { vec!['\\', c] } else { vec![c] }).collect();
            format!("/{body}")
        };
        let add: Vec<String> = linked.iter().map(|r| escape(r)).filter(|line| !existing.lines().any(|l| l == line)).collect();
        if !add.is_empty() {
            std::fs::create_dir_all(exclude.parent().unwrap()).map_err(|e| e.to_string())?;
            let mut text = existing;
            if !text.is_empty() && !text.ends_with('\n') { text.push('\n'); }
            if !text.contains("# ThoughtWeb: data linked into version copies") { text.push_str("# ThoughtWeb: data linked into version copies\n"); }
            text.push_str(&add.join("\n"));
            text.push('\n');
            std::fs::write(&exclude, text).map_err(|e| e.to_string())?;
        }
    }
    Ok(linked.len())
}

/// Runs one command in a version's checkout and captures what it prints, stopping it after `limit`.
pub fn run_command(dir: &Path, command: &str, limit: std::time::Duration) -> (String, Option<i32>) {
    use std::io::Read;
    let child = std::process::Command::new("/usr/bin/sandbox-exec").args(["-p", NO_NETWORK, "/bin/sh", "-c", command]).current_dir(dir)
        .env("PATH", std::env::var("PATH").unwrap_or_default() + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn();
    let Ok(mut child) = child else { return ("Couldn't start the command.".into(), None) };
    let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let reader = std::thread::spawn(move || { let mut s = Vec::new(); let _ = out.read_to_end(&mut s); s });
    let reader_err = std::thread::spawn(move || { let mut s = Vec::new(); let _ = err.read_to_end(&mut s); s });
    let started = std::time::Instant::now();
    let code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code(),
            Ok(None) if started.elapsed() > limit => { let _ = child.kill(); let _ = child.wait(); break None }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
            Err(_) => break None,
        }
    };
    let mut text = String::from_utf8_lossy(&reader.join().unwrap_or_default()).into_owned();
    let errors = String::from_utf8_lossy(&reader_err.join().unwrap_or_default()).into_owned();
    if !errors.trim().is_empty() { text.push_str(&errors); }
    if code.is_none() && started.elapsed() > limit { text.push_str(&format!("\n[Stopped after {} seconds]", limit.as_secs())); }
    text.truncate(200_000);
    (text, code)
}

/// Runs a version's recorded commands on this computer. Only called when someone clicks Run.
#[tauri::command]
pub async fn version_run(workspace: String, node: String) -> Result<Vec<LiveRun>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = thoughtweb::root().map_err(|e| e.to_string())?;
        let store = Store::open(data).map_err(|e| e.to_string())?;
        let graph = store.load(&workspace).map_err(|e| e.to_string())?;
        let folder = store.workspace_folder(&workspace).map_err(|e| e.to_string())?;
        let item = graph.nodes.iter().find(|n| n.id == node).ok_or("That node no longer exists.")?;
        let project = graph.projects.first().ok_or("Link the project folder first.")?;
        let project = thoughtweb::paths::local_path(&folder, project);
        let (dir, _) = snapshot(&project, &worktrees_root(&workspace)?, revision(&item.git))?;
        let record = read_run(&dir).ok_or("This version doesn't record how to run it.")?;
        // Exact code from the version, current data from the project folder.
        link_data(&project, &dir)?;
        Ok(record.runs.into_iter().map(|r| {
            let started = std::time::Instant::now();
            let (output, code) = run_command(&dir, &r.command, std::time::Duration::from_secs(record.limit));
            let metrics = output_metrics(&output);
            LiveRun { name: r.name, command: r.command, output, code, seconds: started.elapsed().as_secs_f32(), metrics }
        }).collect())
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_recorded_run_and_reruns_it() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".thoughtweb/output")).unwrap();
        std::fs::write(dir.path().join(".thoughtweb/run.json"), r#"{"setup": {"Hours per day": "2", "Weighting": "difficulty"}, "runs": [{"name": "Sample: exams", "command": "echo planned"}]}"#).unwrap();
        std::fs::write(dir.path().join(".thoughtweb/output").join(output_file("Sample: exams")), "planned\n").unwrap();
        let run = read_run(dir.path()).unwrap();
        assert_eq!(run.limit, 60);
        assert_eq!(run.setup, vec![("Hours per day".to_string(), "2".to_string()), ("Weighting".to_string(), "difficulty".to_string())]);
        assert_eq!(run.runs[0].output.as_deref(), Some("planned\n"));
        let (out, code) = run_command(dir.path(), &run.runs[0].command, std::time::Duration::from_secs(5));
        assert_eq!((out.trim(), code), ("planned", Some(0)));
        let (out, code) = run_command(dir.path(), "sleep 3", std::time::Duration::from_millis(300));
        assert!(code.is_none() && out.contains("Stopped"));
    }

    #[test]
    fn reads_metrics_from_output() {
        let m = output_metrics("scan done\nMETRIC Setups/day=0.37;/day;higher\nMETRIC Avg max move=$0.90;higher\nMETRIC Setups/day=0.41;/day;higher\nMETRIC broken\n");
        assert_eq!(m.iter().map(|m| (m.name.as_str(), m.value)).collect::<Vec<_>>(), vec![("Setups/day", 0.41), ("Avg max move", 0.90)]);
    }

    #[test]
    fn runs_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let (out, code) = run_command(dir.path(), "python3 -c \"import socket; socket.create_connection(('1.1.1.1', 443), timeout=3)\" && echo REACHED", std::time::Duration::from_secs(10));
        assert!(code != Some(0) && !out.contains("REACHED"), "{out}");
        let (out, code) = run_command(dir.path(), "echo local work is fine > f.txt && cat f.txt", std::time::Duration::from_secs(5));
        assert_eq!((out.trim(), code), ("local work is fine", Some(0)));
    }

    #[test]
    fn links_data_but_never_env_files() {
        let project = tempfile::tempdir().unwrap();
        let p = project.path();
        let sh = |args: &[&str]| assert!(std::process::Command::new("git").args(args).current_dir(p).output().unwrap().status.success());
        sh(&["init", "-q"]);
        std::fs::write(p.join(".gitignore"), "data/\n*.pkl\n.env*\n").unwrap();
        std::fs::create_dir_all(p.join("data")).unwrap();
        std::fs::write(p.join("data/bars.csv"), "fake").unwrap();
        std::fs::create_dir_all(p.join("research")).unwrap();
        std::fs::write(p.join("research/scan.py"), "print('METRIC Setups/day=0.5;/day;higher')").unwrap();
        std::fs::write(p.join("research/cache.pkl"), "fake").unwrap();
        std::fs::write(p.join(".env"), "FAKE=1").unwrap();
        sh(&["add", "-A"]);
        sh(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "code"]);
        std::fs::write(p.join("research/draft.py"), "unfinished").unwrap();
        let root = tempfile::tempdir().unwrap();
        let (dir, _) = snapshot(p, root.path(), "HEAD").unwrap();
        link_data(p, &dir).unwrap();
        assert!(dir.join("data/bars.csv").exists() && dir.join("research/cache.pkl").exists());
        assert!(!dir.join(".env").exists() && !dir.join("research/draft.py").exists());
        // The `data` link matches `data/` in .gitignore only as a folder; info/exclude keeps it out of commits.
        let status = std::process::Command::new("git").args(["status", "--porcelain", "--untracked-files=all"]).current_dir(&dir).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&status.stdout).trim(), "", "links must never show up as changes");
        let (out, _) = run_command(&dir.join("research"), "python3 scan.py", std::time::Duration::from_secs(10));
        assert_eq!(output_metrics(&out)[0].value, 0.5);
    }

    #[test]
    fn reads_revisions() {
        assert_eq!(revision("claude-proposal@30d1a0a"), "30d1a0a");
        assert_eq!(revision("main"), "main");
        assert_eq!(revision("tw/abc@"), "tw/abc@");
        assert!(!valid_revision("--output=x"));
        assert!(!valid_revision("a b"));
    }

    #[test]
    fn serves_only_files_inside_the_version() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("css")).unwrap();
        std::fs::write(dir.path().join("index.html"), "<h1>v</h1>").unwrap();
        std::fs::write(dir.path().join("css/a b.css"), "x").unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret"), "s").unwrap();
        let map = HashMap::from([("abc".to_string(), dir.path().to_path_buf())]);
        assert!(resolve(&map, "/abc/").unwrap().ends_with("index.html"));
        assert!(resolve(&map, "/abc/css/a%20b.css?x=1").is_some());
        assert!(resolve(&map, "/abc/../secret").is_none());
        assert!(resolve(&map, "/abc/%2e%2e/secret").is_none());
        assert!(resolve(&map, "/zzz/index.html").is_none());
        assert!(resolve(&map, "/abc/missing.html").is_none());
    }

    #[test]
    fn snapshots_a_commit_and_serves_it() {
        let repo = tempfile::tempdir().unwrap();
        let r = repo.path();
        git(r, &["init", "-q", "-b", "main"]).unwrap();
        std::fs::write(r.join("index.html"), "<h1>one</h1>").unwrap();
        git(r, &["add", "."]).unwrap();
        git(r, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"]).unwrap();
        let first = git(r, &["rev-parse", "--short", "HEAD"]).unwrap();
        std::fs::write(r.join("index.html"), "<h1>two</h1>").unwrap();
        git(r, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "two"]).unwrap();
        let trees = tempfile::tempdir().unwrap();
        let (dir, _) = snapshot(r, trees.path(), revision(&format!("main@{first}"))).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("index.html")).unwrap(), "<h1>one</h1>");
        assert!(snapshot(r, trees.path(), "nope").is_err());
        roots().lock().unwrap().insert("t1".into(), dir);
        let mut s = TcpStream::connect(("127.0.0.1", port().unwrap())).unwrap();
        s.write_all(b"GET /t1/ HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        let mut body = String::new();
        std::io::Read::read_to_string(&mut s, &mut body).unwrap();
        assert!(body.starts_with("HTTP/1.1 200") && body.ends_with("<h1>one</h1>"), "{body}");
    }
}

static REPLAYS: OnceLock<Mutex<Vec<(String, Vec<u8>)>>> = OnceLock::new();

/// Where an interactive chart may load its charting library from. The page stays sandboxed and can't send
/// anything anywhere (no connect-src), so its data stays on this Mac.
const CHART_LIBRARIES: &str = "https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://cdn.plot.ly";

fn replay_pages() -> &'static Mutex<Vec<(String, Vec<u8>)>> {
    REPLAYS.get_or_init(Default::default)
}

#[derive(serde::Deserialize, Serialize)]
pub struct BotReplay {
    #[serde(skip_serializing)]
    html: String,
    #[serde(default)]
    url: String,
    latest: u32,
    fingerprint: String,
    flagged: u32,
    added: u32,
    removed: u32,
}

#[tauri::command]
pub async fn bot_replay(workspace: String, project: String, day: String, percent: f64, compare: Option<f64>) -> Result<BotReplay, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if ![Some(percent), compare].into_iter().flatten().all(|p| (0.0..=100.0).contains(&p)) {
            return Err("Invalid Bot replay request.".into());
        }
        let date = chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").map_err(|_| "Use a valid session date.")?;
        let store = Store::open(thoughtweb::root().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let graph = store.load(&workspace).map_err(|e| e.to_string())?;
        let linked = graph.projects.iter().find(|item| item.id == project && item.local_replay)
            .ok_or("Enable the local replay adapter for this linked project first.")?;
        let folder = store.workspace_folder(&workspace).map_err(|e| e.to_string())?;
        let script = thoughtweb::paths::local_path(&folder, linked).join("live/bridge_replay.py");
        if !script.is_file() { return Err("This linked project does not have a local replay adapter.".into()); }
        let snapshot = folder.join("replay-snapshots").join(format!("{date}.json"));
        if !snapshot.is_file() { return Err(format!("No local replay snapshot for {date} in this workspace.")); }
        let mut command = std::process::Command::new("/usr/bin/python3");
        command.env_clear().arg("-B").arg(&script).arg(snapshot).arg(date.to_string()).arg(percent.to_string()).arg("--bridge");
        if let Some(prior) = compare {
            command.arg("--compare").arg(prior.to_string());
        }
        let output = command.output().map_err(|e| format!("Could not run local Python: {e}"))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().chars().take(400).collect());
        }
        let mut replay: BotReplay = serde_json::from_slice(&output.stdout).map_err(|_| "The replay returned invalid chart data.")?;
        replay.url = serve_visual(std::mem::take(&mut replay.html).into_bytes())?;
        Ok(replay)
    }).await.map_err(|e| e.to_string())?
}

fn serve_visual(html: Vec<u8>) -> Result<String, String> {
    let key = format!("/replay-{}", uuid::Uuid::new_v4());
    let url = format!("http://127.0.0.1:{}{key}", port()?);
    let mut pages = replay_pages().lock().unwrap();
    if pages.len() >= 8 {
        pages.remove(0);
    }
    pages.push((key, html));
    Ok(url)
}

fn evidence_dir(workspace: &str) -> Result<PathBuf, String> {
    if workspace.is_empty() || !workspace.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return Err("Invalid workspace.".into());
    }
    Ok(dirs::data_dir().ok_or("Could not locate local application data.")?.join("Bridge Evidence").join(workspace))
}

#[tauri::command]
pub fn draft_visual_preview(workspace: String, draft: String, path: String) -> Result<String, String> {
    serve_visual(crate::agents::draft_visual(&workspace, &draft, &path, true)?)
}

#[tauri::command]
pub fn save_visual_evidence(workspace: String, draft: String, path: String, html: bool) -> Result<String, String> {
    let bytes = crate::agents::draft_visual(&workspace, &draft, &path, html)?;
    let dir = evidence_dir(&workspace)?;
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(dir.join(&id)).map_err(|err| err.to_string())?;
    file.write_all(&bytes).map_err(|err| err.to_string())?;
    Ok(id)
}

#[tauri::command]
pub fn open_visual_evidence(workspace: String, id: String, html: bool) -> Result<tauri::ipc::Response, String> {
    let id = uuid::Uuid::parse_str(&id).map_err(|_| "Invalid evidence ID.")?;
    let file = evidence_dir(&workspace)?.join(id.to_string());
    let bytes = std::fs::read(file).map_err(|_| "The saved visual is unavailable on this Mac.")?;
    if html {
        return serde_json::to_vec(&serve_visual(bytes)?).map(tauri::ipc::Response::new).map_err(|err| err.to_string());
    }
    Ok(tauri::ipc::Response::new(bytes))
}
