//! Where a workspace's linked project lives on this computer.
//!
//! A workspace stores the project path it was created with; `thoughtweb local-path` can point this
//! computer at a different folder. The override is kept in `.local/paths.json` in the workspace folder.
use crate::Result;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

fn paths_file(dir: &Path) -> PathBuf {
    dir.join(".local").join("paths.json")
}

/// This computer's folder for a linked project.
pub fn local_path(dir: &Path, project: &crate::Project) -> PathBuf {
    let saved: HashMap<String, String> = fs::read(paths_file(dir)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    saved.get(&project.id).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(&project.path))
}

pub fn set_local_path(dir: &Path, project: &str, path: &Path) -> Result<()> {
    if !path.is_absolute() {
        return Err("Use an absolute folder path.".into());
    }
    let file = paths_file(dir);
    let mut saved: HashMap<String, String> = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    saved.insert(project.into(), path.display().to_string());
    fs::create_dir_all(file.parent().unwrap())?;
    fs::write(file, serde_json::to_vec_pretty(&saved)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn overrides_the_project_path_on_this_computer() {
        let dir = tempfile::tempdir().unwrap();
        let project = crate::Project { id: "p".into(), name: "P".into(), path: "/original".into(), repository: String::new(), index_files: false, share_chat_context: false, local_replay: false };
        assert_eq!(super::local_path(dir.path(), &project), std::path::PathBuf::from("/original"));
        super::set_local_path(dir.path(), "p", std::path::Path::new("/elsewhere")).unwrap();
        assert_eq!(super::local_path(dir.path(), &project), std::path::PathBuf::from("/elsewhere"));
    }
}
