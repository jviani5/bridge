//! A project's memory as plain text: chats with their AI summaries, filed evidence, and the overview, as small
//! .md and .json files in the workspace's memory/ folder. Bridge reads and writes them; Claude Code and Codex can
//! read them directly, and they're small enough to keep forever.
use serde::Serialize;
use std::path::{Path, PathBuf};
use thoughtweb::Store;

const LIMIT: usize = 5 * 1024 * 1024;

/// A path inside memory/: lowercase words, digits, dashes and slashes, ending in .md or .json.
pub fn safe(path: &str) -> bool {
    !path.is_empty() && path.len() <= 200 && !path.starts_with('/') && !path.contains("..") && !path.contains("//")
        && (path.ends_with(".md") || path.ends_with(".json"))
        && path.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c))
}

fn folder(workspace: &str) -> Result<PathBuf, String> {
    let store = Store::open(thoughtweb::root().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(store.workspace_folder(workspace).map_err(|e| e.to_string())?.join("memory"))
}

pub fn write(root: &Path, path: &str, content: &str) -> Result<(), String> {
    if !safe(path) { return Err(format!("“{path}” isn't a memory file name.")) }
    if content.len() > LIMIT { return Err("That memory file is too large.".into()) }
    let target = root.join(path);
    let parent = target.parent().ok_or("No folder")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    // Unchanged files aren't rewritten, so the folder only changes when the memory does.
    if std::fs::read_to_string(&target).is_ok_and(|old| old == content) { return Ok(()) }
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut temp, content.as_bytes()).map_err(|e| e.to_string())?;
    temp.persist(&target).map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Serialize, Debug, PartialEq)]
pub struct MemoryFile { pub path: String, pub content: String }

/// Every memory file, for loading a project. Symlinks and oversized files are skipped.
pub fn read_all(root: &Path) -> Vec<MemoryFile> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(meta) = entry.path().symlink_metadata() else { continue };
            let path = entry.path();
            if meta.is_dir() { stack.push(path); continue }
            let Ok(rel) = path.strip_prefix(root) else { continue };
            let rel = rel.to_string_lossy().replace('\\', "/");
            if !meta.is_file() || meta.len() as usize > LIMIT || !safe(&rel) { continue }
            if let Ok(content) = std::fs::read_to_string(&path) { out.push(MemoryFile { path: rel, content }) }
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

#[tauri::command]
pub async fn memory_write(workspace: String, path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write(&folder(&workspace)?, &path, &content)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_read(workspace: String) -> Result<Vec<MemoryFile>, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(read_all(&folder(&workspace)?))).await.map_err(|e| e.to_string())?
}

/// Each project's map (memory/project.json), for the projects home; projects without one are left out.
#[tauri::command]
pub async fn memory_project_maps(workspaces: Vec<String>) -> Result<Vec<MemoryFile>, String> {
    tauri::async_runtime::spawn_blocking(move || workspaces.into_iter().filter_map(|w| {
        let file = folder(&w).ok()?.join("project.json");
        if file.is_symlink() { return None }
        let content = std::fs::read_to_string(file).ok()?;
        Some(MemoryFile { path: w, content })
    }).collect()).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_memory_files_inside_the_folder() {
        for bad in ["../graph.json", "/etc/x.md", "chats/a.txt", "a//b.md", "chats/../../x.md", "", "chats/a b.md"] { assert!(!safe(bad), "{bad}") }
        for good in ["overview.md", "chats/2f1a-thread.json", "evidence/oi-levels.md"] { assert!(safe(good), "{good}") }
    }

    #[test]
    fn writes_and_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "chats/one.md", "# One").unwrap();
        write(dir.path(), "evidence.json", "[]").unwrap();
        assert!(write(dir.path(), "../escape.md", "x").is_err());
        let files = read_all(dir.path());
        assert_eq!(files, vec![MemoryFile { path: "chats/one.md".into(), content: "# One".into() }, MemoryFile { path: "evidence.json".into(), content: "[]".into() }]);
    }
}
