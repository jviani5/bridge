//! Things the local AI worked out that are slow to make again (similarity vectors, search answers), kept in
//! Bridge's cache folder so each launch starts where the last one ended. Safe to delete: it's rebuilt as needed.
use tauri::Manager;

fn file(app: &tauri::AppHandle, name: &str) -> Result<std::path::PathBuf, String> {
    if name.is_empty() || name.len() > 80 || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_')) || name.starts_with('.') {
        return Err("Not a cache name.".into());
    }
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("local-ai");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{name}.json")))
}

#[tauri::command]
pub async fn cache_read(app: tauri::AppHandle, name: String) -> Result<Option<String>, String> {
    let path = file(&app, &name)?;
    Ok(std::fs::read_to_string(path).ok())
}

#[tauri::command]
pub async fn cache_write(app: tauri::AppHandle, name: String, content: String) -> Result<(), String> {
    if content.len() > 40 * 1024 * 1024 { return Err("That cache is too large.".into()) }
    let path = file(&app, &name)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, content).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, path).map_err(|e| e.to_string())
}
