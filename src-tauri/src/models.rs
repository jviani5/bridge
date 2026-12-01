//! The models each AI offers, read from the catalogs their own CLIs keep up to date, so a new Claude or
//! GPT model appears in Bridge as soon as Claude Code or Codex knows about it. Only model names are read;
//! the account fields in those files are skipped.
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Model { id: String, label: String, current: bool }
#[derive(serde::Serialize, Debug, Default)]
pub struct Models { claude: Vec<Model>, codex: Vec<Model> }

fn home() -> PathBuf { std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default() }

/// Claude Code's catalog (the newest `*-cc.json`): its current models first, then older ones.
fn claude_models(dir: &Path) -> Vec<Model> {
    let newest = std::fs::read_dir(dir).ok().into_iter().flatten().flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with("-cc.json"))
        .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok());
    let Some(file) = newest else { return vec![] };
    let Ok(text) = std::fs::read_to_string(file.path()) else { return vec![] };
    let Ok(value) = serde_json::from_str::<Value>(&text) else { return vec![] };
    let mut models: Vec<Model> = value["catalog"]["config"]["models"].as_array().into_iter().flatten().filter_map(|m| Some(Model {
        id: m["id"].as_str()?.to_string(),
        label: m["name"].as_str()?.to_string(),
        current: m["section"].as_str() == Some("main"),
    })).collect();
    models.sort_by_key(|m| !m.current);
    models
}

/// Codex's catalog: the models it lists, in its own order.
fn codex_models(file: &Path) -> Vec<Model> {
    let Ok(text) = std::fs::read_to_string(file) else { return vec![] };
    let Ok(value) = serde_json::from_str::<Value>(&text) else { return vec![] };
    let mut listed: Vec<(i64, Model)> = value["models"].as_array().into_iter().flatten()
        .filter(|m| m["visibility"].as_str() == Some("list"))
        .filter_map(|m| Some((m["priority"].as_i64().unwrap_or(i64::MAX), Model {
            id: m["slug"].as_str()?.to_string(),
            label: m["display_name"].as_str().or(m["slug"].as_str())?.to_string(),
            current: false,
        }))).collect();
    listed.sort_by_key(|(p, _)| *p);
    // The newest generation (the first model's version, e.g. "6.2" or "6.1") counts as current.
    let generation = |id: &str| id.split('-').nth(1).map(|v| v.split('.').next().unwrap_or(v).to_string());
    let top = listed.first().and_then(|(_, m)| generation(&m.id));
    listed.into_iter().map(|(_, mut m)| { m.current = generation(&m.id) == top; m }).collect()
}

#[tauri::command]
pub fn ai_models() -> Models {
    let home = home();
    Models { claude: claude_models(&home.join(".claude/cache/model-catalog")), codex: codex_models(&home.join(".codex/models_cache.json")) }
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_both_catalogs() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("x-cc.json"), r#"{"catalog":{"config":{"models":[
            {"id":"claude-opus-4-8","name":"Opus 4.8","section":"overflow"},
            {"id":"claude-opus-9","name":"Opus 9","section":"main"}]}}}"#).unwrap();
        std::fs::write(dir.path().join("x-ccd.json"), r#"{"catalog":{"config":{"models":[{"id":"desktop-only","name":"D","section":"main"}]}}}"#).unwrap();
        let claude = super::claude_models(dir.path());
        assert_eq!(claude.iter().map(|m| (m.id.as_str(), m.current)).collect::<Vec<_>>(), [("claude-opus-9", true), ("claude-opus-4-8", false)]);
        let codex = dir.path().join("codex.json");
        std::fs::write(&codex, r#"{"identity":{"secret":"x"},"models":[
            {"slug":"gpt-7.1-a","display_name":"GPT-7.1 A","visibility":"list","priority":2},
            {"slug":"gpt-hidden","visibility":"hide","priority":1},
            {"slug":"gpt-7-b","display_name":"GPT-7 B","visibility":"list","priority":3},
            {"slug":"gpt-6.5-c","display_name":"GPT-6.5 C","visibility":"list","priority":4}]}"#).unwrap();
        let codex = super::codex_models(&codex);
        assert_eq!(codex.iter().map(|m| (m.id.as_str(), m.current)).collect::<Vec<_>>(), [("gpt-7.1-a", true), ("gpt-7-b", true), ("gpt-6.5-c", false)]);
        assert!(super::claude_models(&dir.path().join("missing")).is_empty());
    }
}
