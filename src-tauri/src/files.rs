//! Small text files from a project's code, for the local AI to answer questions from ("how many exams are in
//! exams.csv?"). Read from Git at the commit the chat works from, so it matches what the AI would see. Only on this
//! Mac: nothing here goes to Claude or Codex. Each linked project can opt in to local source search.
use crate::agents::git;
use serde::Serialize;

#[derive(Serialize)]
pub struct TextFile { path: String, content: String }

const TEXT: &[&str] = &["md", "txt", "csv", "tsv", "json", "toml", "yaml", "yml", "py", "js", "ts", "tsx", "jsx", "rs", "go", "java", "rb", "sh", "sql", "html", "css", "ini", "cfg"];
fn secret(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    name.starts_with(".env") || name.contains("secret") || name.contains("credential") || name.contains("token")
        || [".pem", ".key", ".p12", ".pfx"].iter().any(|e| name.ends_with(e))
}

#[tauri::command]
pub async fn project_text_files(workspace: String, project: String, at: Option<String>) -> Result<Vec<TextFile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::publish::project_dir(&workspace, &project)?;
        let store = thoughtweb::Store::open(thoughtweb::root().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        let graph = store.load(&workspace).map_err(|e| e.to_string())?;
        if !graph.projects.iter().any(|item| item.id == project && item.index_files) { return Ok(vec![]) }
        let rev = at.filter(|c| c.len() >= 7 && c.len() <= 40 && c.chars().all(|ch| ch.is_ascii_hexdigit())).unwrap_or_else(|| "HEAD".into());
        let listing = git(&dir, &["ls-tree", "-r", "-l", &rev])?;
        let mut files = Vec::new();
        let mut total = 0usize;
        for line in listing.lines() {
            // "<mode> blob <sha> <size>\t<path>"
            let Some((meta, path)) = line.split_once('\t') else { continue };
            let size: usize = meta.split_whitespace().nth(3).and_then(|s| s.parse().ok()).unwrap_or(usize::MAX);
            let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
            if size > 40_000 || !TEXT.contains(&ext.as_str()) || secret(path) || path.split('/').any(|part| matches!(part.to_ascii_lowercase().as_str(), "data" | "logs" | "secrets" | "credentials" | "output" | "outputs" | ".recovery" | "backups")) || path.starts_with(".bridge/") || path.contains("node_modules/") { continue }
            if total + size > 400_000 || files.len() >= 60 { break }
            if let Ok(content) = git(&dir, &["show", &format!("{rev}:{path}")]) {
                total += size;
                files.push(TextFile { path: path.to_string(), content });
            }
        }
        Ok(files)
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn never_reads_secrets() {
        assert!(super::secret(".env") && super::secret("config/api_token.txt") && super::secret("keys/server.pem"));
        assert!(!super::secret("exams.csv") && !super::secret("planner.py"));
    }
}
