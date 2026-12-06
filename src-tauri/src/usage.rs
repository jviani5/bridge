//! How much of each AI plan's usage limits is used, for the bars in the sidebar.
//!
//! Claude Code reports its limits in every run's output (`rate_limit_event`); Bridge keeps the latest
//! report. Codex writes its limits into its own session logs, so the newest log's last report is read,
//! taking only the `rate_limits` object and nothing else from the log.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Window {
    /// "5-hour", "Weekly", …
    pub label: String,
    /// Percent of the window used, 0–100.
    pub used: f64,
    /// When the window resets, in Unix seconds.
    pub resets_at: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AgentUsage {
    pub agent: String,
    pub windows: Vec<Window>,
    /// When these numbers were reported, in Unix seconds.
    pub at: i64,
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn file() -> Option<PathBuf> {
    Some(dirs::data_dir()?.join("ThoughtWeb Worktrees").join(".usage.json"))
}

fn label(key: &str) -> String {
    match key {
        "five_hour" => "5-hour".into(),
        "seven_day" => "Weekly".into(),
        "seven_day_opus" => "Weekly Opus".into(),
        "seven_day_sonnet" => "Weekly Sonnet".into(),
        other => other.replace('_', " "),
    }
}

/// The windows in a Claude Code `rate_limit_event` line, if the line is one.
pub fn from_claude_line(line: &str) -> Option<Vec<Window>> {
    if !line.contains("rate_limit_event") {
        return None;
    }
    let json: Value = serde_json::from_str(line).ok()?;
    if json.get("type")?.as_str()? != "rate_limit_event" {
        return None;
    }
    let windows = json.get("rate_limit_info")?.get("unifiedWindows")?.as_object()?;
    let mut out: Vec<Window> = windows.iter().filter_map(|(key, w)| Some(Window {
        label: label(key),
        used: (w.get("utilization")?.as_f64()? * 100.0).clamp(0.0, 100.0),
        resets_at: w.get("resetsAt").and_then(Value::as_i64),
    })).collect();
    out.sort_by_key(|w| if w.label == "5-hour" { 0 } else { 1 });
    (!out.is_empty()).then_some(out)
}

/// The windows in a Codex `rate_limits` object.
pub fn from_codex(limits: &Value) -> Vec<Window> {
    ["primary", "secondary"].iter().filter_map(|key| {
        let w = limits.get(*key)?;
        let minutes = w.get("window_minutes").and_then(Value::as_u64).unwrap_or(0);
        Some(Window {
            label: match minutes { 300 => "5-hour".into(), 10080 => "Weekly".into(), m if m >= 1440 => format!("{}-day", m / 1440), m => format!("{}-hour", (m / 60).max(1)) },
            used: w.get("used_percent")?.as_f64()?.clamp(0.0, 100.0),
            resets_at: w.get("resets_at").and_then(Value::as_i64),
        })
    }).collect()
}

/// The windows in `agy usage --json`: each model group's buckets, as a share used rather than remaining.
pub fn from_antigravity(report: &Value) -> Vec<Window> {
    let groups = report.pointer("/command/data/groups").and_then(Value::as_array).cloned().unwrap_or_default();
    let several = groups.len() > 1;
    groups.iter().flat_map(|group| {
        let name = group.get("name").and_then(Value::as_str).unwrap_or("").trim_end_matches(" Models").to_string();
        group.get("buckets").and_then(Value::as_array).cloned().unwrap_or_default().into_iter().filter_map(move |b| {
            let remaining = b.get("remaining_fraction")?.as_f64()?;
            let window = match b.get("window").and_then(Value::as_str).unwrap_or("") { "weekly" => "Weekly".to_string(), "daily" => "Daily".into(), other => other.replace('_', " ") };
            Some(Window {
                label: if several { format!("{name} {window}") } else { window },
                used: ((1.0 - remaining) * 100.0).clamp(0.0, 100.0),
                resets_at: b.get("reset_time").and_then(Value::as_str).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|t| t.timestamp()),
            })
        }).collect::<Vec<_>>()
    }).collect()
}

/// Asks Antigravity CLI for its quota (it answers from Google's servers in about a second) and keeps the report.
pub fn refresh_antigravity() {
    let Some(agy) = crate::agents::locate("antigravity") else { return };
    let Ok(child) = std::process::Command::new(agy).args(["usage", "--json"]).stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn() else { return };
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || { let _ = tx.send(child.wait_with_output()); });
    let Ok(Ok(out)) = rx.recv_timeout(Duration::from_secs(20)) else { return };
    let windows = serde_json::from_slice::<Value>(&out.stdout).map(|v| from_antigravity(&v)).unwrap_or_default();
    if !windows.is_empty() { record("antigravity", windows); }
}

fn read_saved() -> Vec<AgentUsage> {
    file().and_then(|f| std::fs::read(f).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Keeps the latest report for an agent.
pub fn record(agent: &str, windows: Vec<Window>) {
    let Some(path) = file() else { return };
    let mut all = read_saved();
    all.retain(|u| u.agent != agent);
    all.push(AgentUsage { agent: agent.into(), windows, at: now() });
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, serde_json::to_vec_pretty(&all).unwrap_or_default());
}

/// Codex's last report: the newest session log's last `rate_limits` object.
fn codex_latest() -> Option<AgentUsage> {
    let root = dirs::home_dir()?.join(".codex/sessions");
    let mut logs: Vec<(SystemTime, PathBuf)> = Vec::new();
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).ok()?.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "jsonl") {
                logs.push((meta.modified().unwrap_or(UNIX_EPOCH), path));
            }
        }
    }
    // A session that just started has no usage report yet, so look back through the newest few.
    logs.sort_by(|a, b| b.0.cmp(&a.0));
    let (modified, line) = logs.into_iter().take(12).find_map(|(modified, path)| {
        let text = std::fs::read_to_string(path).ok()?;
        text.lines().rev().find(|l| l.contains("\"rate_limits\"")).map(|l| (modified, l.to_string()))
    })?;
    let line = line.as_str();
    let json: Value = serde_json::from_str(line).ok()?;
    let limits = json.get("payload").and_then(|p| p.get("rate_limits")).or_else(|| json.get("rate_limits"))?;
    let windows = from_codex(limits);
    let at = json.get("timestamp").and_then(Value::as_str)
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|t| t.timestamp())
        .unwrap_or_else(|| modified.duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0));
    (!windows.is_empty()).then(|| AgentUsage { agent: "codex".into(), windows, at })
}

/// The latest known usage for each agent.
#[tauri::command]
pub async fn agent_usage() -> Vec<AgentUsage> {
    tauri::async_runtime::spawn_blocking(|| {
        // Antigravity's numbers come from asking it; at most every 10 minutes, and after each of its runs.
        static TRIED: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
        let stale = read_saved().iter().find(|u| u.agent == "antigravity").is_none_or(|u| now() - u.at > 600);
        if stale && now() - TRIED.swap(now(), std::sync::atomic::Ordering::SeqCst) > 600 { refresh_antigravity(); }
        let mut all = read_saved();
        if let Some(codex) = codex_latest() {
            if all.iter().find(|u| u.agent == "codex").is_none_or(|u| codex.at >= u.at) {
                all.retain(|u| u.agent != "codex");
                all.push(codex);
            }
        }
        all.sort_by_key(|u| if u.agent == "claude" { 0 } else { 1 });
        all
    }).await.unwrap_or_default()
}

/// Opens Terminal with Claude Code, whose first screen signs you in; Bridge checks usage again when you come back.
#[tauri::command]
pub fn claude_sign_in() -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let binary = crate::agents::locate("claude").ok_or("Claude Code isn't installed on this Mac.")?;
    let file = std::env::temp_dir().join("bridge-claude-sign-in.command");
    std::fs::write(&file, format!("#!/bin/zsh\necho 'Sign in to Claude Code here (type /login if it does not ask), then go back to Bridge.'\n'{}'\n", binary.display())).map_err(|e| e.to_string())?;
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    std::process::Command::new("/usr/bin/open").arg(&file).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Asks Claude Code for a one-word reply with its smallest model, only to read its current usage.
#[tauri::command]
pub async fn agent_usage_check() -> Result<Vec<Window>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        use std::io::{BufRead, BufReader};
        // Errors start with which case it is (missing, signed-out, unavailable), so the sidebar can offer the right fix.
        let binary = crate::agents::locate("claude").ok_or("missing|Claude Code isn't installed on this Mac.")?;
        let mut child = std::process::Command::new(binary)
            .args(["-p", "Reply with the single word OK.", "--model", "haiku", "--output-format", "stream-json", "--verbose", "--max-turns", "1"])
            .current_dir(std::env::temp_dir())
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null())
            .spawn().map_err(|e| e.to_string())?;
        let out = child.stdout.take().ok_or("No output")?;
        let started = std::time::Instant::now();
        let mut found = None;
        let (mut signed_out, mut answered) = (false, false);
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if let Some(w) = from_claude_line(&line) {
                found = Some(w);
            }
            let lower = line.to_lowercase();
            if lower.contains("/login") || lower.contains("not logged in") || lower.contains("invalid api key") || lower.contains("authentication_error") || lower.contains("oauth token has expired") { signed_out = true }
            if lower.contains("\"type\":\"result\"") && lower.contains("\"is_error\":false") { answered = true }
            if started.elapsed() > Duration::from_secs(60) {
                break;
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        let windows = found.ok_or(if signed_out { "signed-out|Claude Code is signed out." }
            else if answered { "unavailable|Claude Code is signed in but didn't report plan usage. Accounts that use an API key have no plan limits to show." }
            else { "unavailable|Claude Code didn't answer. Try again in a moment." })?;
        record("claude", windows.clone());
        Ok(windows)
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_antigravity_quota() {
        let report: Value = serde_json::from_str(r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.8,"reset_time":"2026-12-10T17:04:34Z"}]}]}}}"#).unwrap();
        let w = from_antigravity(&report);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].label, "Weekly");
        assert!((w[0].used - 20.0).abs() < 0.01);
        assert_eq!(w[0].resets_at, Some(1796922274));
    }

    #[test]
    fn reads_claude_and_codex_reports() {
        let line = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","unifiedWindows":{"seven_day":{"utilization":0.19,"resetsAt":1796036400},"five_hour":{"utilization":0.51,"resetsAt":1795486800}}}}"#;
        let w = from_claude_line(line).unwrap();
        assert_eq!(w[0], Window { label: "5-hour".into(), used: 51.0, resets_at: Some(1795486800) });
        assert_eq!(w[1].label, "Weekly");
        assert!((w[1].used - 19.0).abs() < 1e-9);
        assert!(from_claude_line(r#"{"type":"assistant","text":"rate_limit_event"}"#).is_none());
        let codex: Value = serde_json::from_str(r#"{"primary":{"used_percent":41.0,"window_minutes":10080,"resets_at":1795565405},"secondary":null}"#).unwrap();
        assert_eq!(from_codex(&codex), vec![Window { label: "Weekly".into(), used: 41.0, resets_at: Some(1795565405) }]);
    }
}
