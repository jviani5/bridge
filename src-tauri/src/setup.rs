//! What a new Mac needs before Bridge can do everything: Git (Apple's free command line tools, not Xcode) and
//! at least one AI tool. The start screen shows this only when something is missing.
use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Serialize)]
pub struct Readiness { git: bool, tools: Vec<String> }

/// Git is there when Apple's command line tools (or Xcode) are installed, or Homebrew's git. Running /usr/bin/git
/// without them would pop up Apple's installer, so this checks without running it.
fn git_ready() -> bool {
    if ["/opt/homebrew/bin/git", "/usr/local/bin/git"].iter().any(|p| Path::new(p).exists()) { return true }
    Command::new("/usr/bin/xcode-select").arg("-p").output().ok().filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .is_some_and(|dir| Path::new(&dir).join("usr/bin/git").exists())
}

#[tauri::command]
pub async fn setup_check() -> Readiness {
    tauri::async_runtime::spawn_blocking(|| Readiness {
        git: git_ready(),
        tools: [("claude", "Claude Code"), ("codex", "Codex"), ("copilot", "GitHub Copilot"), ("antigravity", "Antigravity CLI")].iter()
            .filter(|(id, _)| crate::agents::locate(id).is_some()).map(|(_, name)| name.to_string()).collect(),
    }).await.unwrap_or(Readiness { git: true, tools: vec!["unknown".into()] })
}

/// Opens Apple's own installer for its command line tools, which include Git (a few minutes; no Xcode needed).
#[tauri::command]
pub fn install_git() -> Result<(), String> {
    Command::new("/usr/bin/xcode-select").arg("--install").spawn().map(|_| ()).map_err(|e| format!("Couldn't open Apple's installer: {e}"))
}
