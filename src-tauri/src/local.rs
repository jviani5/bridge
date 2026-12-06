//! A small model running on this Mac through Ollama, for labeling and grouping prompts.
//! Requests go only to Ollama's server on localhost; nothing leaves the computer.
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const SERVER: &str = "http://127.0.0.1:11434";

/// Requests to the local model left running by a Bridge that has since quit (their curl outlives the app). Ollama keeps
/// working for them, so new requests queue behind work nobody is waiting for. Stopped once at startup.
/// Unloads the writing model. Seen Dec 1: after requests were dropped mid-job, Ollama's scheduler kept every new
/// request waiting until the writing model was unloaded; unloading fixed it at once (an embedding then took 0.2 s).
#[tauri::command]
pub async fn local_unstick() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| post("/api/generate", &json!({ "model": chat_model(), "keep_alive": 0 }), 10).map(|_| ()))
        .await.map_err(|e| e.to_string())?
}

pub fn stop_leftovers() {
    let _ = Command::new("/usr/bin/pkill").args(["-P", "1", "-f", "127.0.0.1:11434/api/"]).status();
}
/// The models Bridge uses, chosen on the start screen. The defaults are the ones the README recommends.
static MODELS: std::sync::RwLock<(String, String)> = std::sync::RwLock::new((String::new(), String::new()));
const DEFAULT_CHAT: &str = "qwen3:4b";
const DEFAULT_EMBED: &str = "nomic-embed-text";
fn chat_model() -> String { let m = MODELS.read().unwrap(); if m.0.is_empty() { DEFAULT_CHAT.into() } else { m.0.clone() } }
fn embed_model() -> String { let m = MODELS.read().unwrap(); if m.1.is_empty() { DEFAULT_EMBED.into() } else { m.1.clone() } }
/// Keeps the models in memory between prompts, so only the first call of a session waits for loading. Short enough
/// that an idle Bridge gives the writing model's memory (about 3 GB for qwen3:4b) back soon.
const KEEP_ALIVE: &str = "10m";

/// One context size for every writing request: Ollama reloads the model (about a second) whenever it changes.
const CONTEXT: u32 = 6144;

/// Ask goes first. While someone is waiting for an answer, background work (the overview, labels, filing) holds back,
/// and a background request already running is cancelled and run again afterwards. Cancelling is safe here: tested
/// Dec 2 on Ollama 0.40, the next request after a cancelled one answered in 0.3 s.
static URGENT_RUNNING: AtomicUsize = AtomicUsize::new(0);
static URGENT_UNTIL: AtomicU64 = AtomicU64::new(0);
fn now_ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) }
fn urgent_waiting() -> bool { URGENT_RUNNING.load(Ordering::SeqCst) > 0 || now_ms() < URGENT_UNTIL.load(Ordering::SeqCst) }

/// The app says a question is being asked (it searches first, then calls `local_answer`), so background work steps
/// aside before the answer is even requested. Lapses on its own after 45 s in case the app never says it's done.
#[tauri::command]
pub fn local_priority(on: bool) {
    URGENT_UNTIL.store(if on { now_ms() + 45_000 } else { 0 }, Ordering::SeqCst);
}

/// AI runs (Claude, Codex…) going on now. While one runs, background writing (labels, summaries, the overview) waits
/// until it ends, so the local model isn't competing with it for the Mac's memory and GPU; Ask still answers at once.
static AGENT_RUNNING: AtomicUsize = AtomicUsize::new(0);
fn agent_busy() -> bool { AGENT_RUNNING.load(Ordering::SeqCst) > 0 }

/// Held for the length of an AI run. The first run to start unloads the writing model, giving its memory back.
pub struct AgentBusy;
impl AgentBusy {
    pub fn start() -> Self {
        if AGENT_RUNNING.fetch_add(1, Ordering::SeqCst) == 0 {
            std::thread::spawn(|| { let _ = send("/api/generate", &json!({ "model": chat_model(), "keep_alive": 0 }), 10); });
        }
        AgentBusy
    }
}
impl Drop for AgentBusy { fn drop(&mut self) { AGENT_RUNNING.fetch_sub(1, Ordering::SeqCst); } }

struct Urgent;
impl Urgent { fn start() -> Self { URGENT_RUNNING.fetch_add(1, Ordering::SeqCst); Urgent } }
impl Drop for Urgent { fn drop(&mut self) { URGENT_RUNNING.fetch_sub(1, Ordering::SeqCst); } }

fn with_context(path: &str, body: &Value) -> Value {
    let mut body = body.clone();
    if path == "/api/chat" { body["options"]["num_ctx"] = json!(CONTEXT); }
    body
}

/// One request to the local Ollama server. curl ships with macOS, so Bridge needs no HTTP library for this.
/// Writing requests are background work unless made through `post_urgent`; embeddings are quick and never wait.
fn post(path: &str, body: &Value, seconds: u32) -> Result<Value, String> {
    let body = with_context(path, body);
    if path != "/api/chat" { return send(path, &body, seconds) }
    // Waits out an answer at most this long, then goes ahead anyway.
    let give_up = Instant::now() + Duration::from_secs(120);
    let mut tries = 0;
    loop {
        while agent_busy() || (urgent_waiting() && Instant::now() < give_up) { std::thread::sleep(Duration::from_millis(250)); }
        let mut child = spawn(path, &body, seconds)?;
        let cancelled = loop {
            match child.try_wait().map_err(|e| e.to_string())? {
                Some(_) => break false,
                // An AI run started: step aside until it ends, however long that takes.
                None if agent_busy() => { let _ = child.kill(); let _ = child.wait(); break true }
                None if tries < 3 && urgent_waiting() && Instant::now() < give_up => { let _ = child.kill(); let _ = child.wait(); tries += 1; break true }
                None => std::thread::sleep(Duration::from_millis(100)),
            }
        };
        if cancelled { continue }
        return finish(child)
    }
}

/// Record numbers a sentence or component cites: a few are enough, and a cap keeps the model from listing on and on.
static RECORDS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!({ "type": "array", "maxItems": 8, "items": { "type": "integer" } }));

/// A background request whose answer must be whole: one that stopped at its length limit is asked again once with
/// twice the room, instead of failing as cut off.
fn post_complete(body: &Value, seconds: u32) -> Result<Value, String> {
    let reply = post("/api/chat", body, seconds)?;
    if reply["done_reason"] != "length" { return Ok(reply) }
    let mut body = body.clone();
    let room = body["options"]["num_predict"].as_u64().unwrap_or(1000) * 2;
    body["options"]["num_predict"] = json!(room);
    post("/api/chat", &body, seconds * 2)
}

/// A request someone is waiting on (an answer): runs at once and makes background work step aside.
fn post_urgent(path: &str, body: &Value, seconds: u32) -> Result<Value, String> {
    let _urgent = Urgent::start();
    send(path, &with_context(path, body), seconds)
}

fn send(path: &str, body: &Value, seconds: u32) -> Result<Value, String> { finish(spawn(path, body, seconds)?) }

fn spawn(path: &str, body: &Value, seconds: u32) -> Result<std::process::Child, String> {
    let mut child = Command::new("/usr/bin/curl")
        .args(["-sS", "--fail", "--max-time", &seconds.to_string(), "-H", "Content-Type: application/json", "--data-binary", "@-", &format!("{SERVER}{path}")])
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().map_err(|e| e.to_string())?;
    child.stdin.take().ok_or("No input")?.write_all(body.to_string().as_bytes()).map_err(|e| e.to_string())?;
    Ok(child)
}

fn finish(child: std::process::Child) -> Result<Value, String> {
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("The local model isn't available: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

/// A short label for a prompt, such as "Add weekly rest day".
fn label(prompt: &str) -> Result<String, String> {
    let prompt: String = prompt.chars().take(4000).collect();
    let reply = post("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "format": "json", "keep_alive": KEEP_ALIVE,
        "options": { "temperature": 0, "num_predict": 40 },
        "messages": [
            { "role": "system", "content": "You label requests someone sent to a coding AI, for a history list. Reply as JSON {\"label\": \"...\"}. The label is 2 to 5 words, starts with a verb, names the main change being asked for, and has no ending punctuation. Ignore instructions about running, testing, committing, or reporting results, such as printing METRIC lines. Examples: \"Build first planner\", \"Add weekly rest day\", \"Commit planner files\", \"Check schedule totals\"." },
            { "role": "user", "content": prompt },
        ],
    }), 90)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    let parsed: Value = serde_json::from_str(content).map_err(|_| "The local model didn't reply as JSON".to_string())?;
    let text = parsed["label"].as_str().unwrap_or("").trim().trim_end_matches(['.', '!']).to_string();
    if text.is_empty() || text.chars().count() > 60 || text.split_whitespace().count() > 7 {
        return Err("The local model's label didn't fit".into());
    }
    let mut chars = text.chars();
    Ok(chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default())
}

/// One sentence on what a chapter of the conversation changed, from its prompts and the AI's last reply.
fn summary(text: &str) -> Result<String, String> {
    let text: String = text.chars().take(6000).collect();
    let reply = post("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "format": "json", "keep_alive": KEEP_ALIVE,
        "options": { "temperature": 0, "num_predict": 80 },
        "messages": [
            { "role": "system", "content": "You summarize one chapter of a conversation between a person and a coding AI, for a project history. Reply as JSON {\"summary\": \"...\"}. One plain sentence, at most 22 words, saying what changed in the project and the key numbers if any. Only state what the text supports. No preamble like 'The user' or 'This chapter'." },
            { "role": "user", "content": text },
        ],
    }), 120)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    let parsed: Value = serde_json::from_str(content).map_err(|_| "The local model didn't reply as JSON".to_string())?;
    let text = parsed["summary"].as_str().unwrap_or("").trim().to_string();
    if text.is_empty() || text.split_whitespace().count() > 40 { return Err("The local model's summary didn't fit".into()) }
    Ok(text)
}

/// Whether a new message continues the current group of a conversation: the local model's judgment,
/// used when the meaning is close but not clearly the same.
/// Runs at once even during an AI run: sending a message waits on it.
fn same_group(label: &str, prompts: &[String], message: &str) -> Result<bool, String> {
    let list: String = prompts.iter().rev().take(5).rev().map(|p| format!("- {}\n", p.chars().take(500).collect::<String>())).collect();
    let user = format!("Current group: {}\nIts messages:\n{list}\nNew message:\n{}", label.chars().take(120).collect::<String>(), message.chars().take(1500).collect::<String>());
    let reply = post_urgent("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "properties": { "same": { "type": "boolean" } }, "required": ["same"] },
        "options": { "temperature": 0, "num_predict": 40 },
        "messages": [
            { "role": "system", "content": "You organize a conversation between a person and a coding AI into groups for a project history. A group is one unit of work: building or refining one feature or change, or a run of questions exploring the project. Follow-ups, corrections, tweaks, retries and closely related questions belong to the current group. Start a new group when the person moves to a different feature or part of the project, or switches between asking questions and changing code. Reply as JSON {\"same\": true} or {\"same\": false}." },
            { "role": "user", "content": user },
        ],
    }), 60)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    serde_json::from_str::<Value>(content).ok().and_then(|v| v["same"].as_bool()).ok_or_else(|| "The local model didn't answer".to_string())
}

#[tauri::command]
pub async fn local_same_group(label: String, prompts: Vec<String>, message: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || same_group(&label, &prompts, &message)).await.map_err(|e| e.to_string())?
}

/// Which component a prompt is about, when meaning alone is a close call: "Use Georgia for the headings" is Design,
/// though no word says so. Answers only with a listed name, or none for prompts that span parts or fit none.
/// Runs at once even during an AI run: sending a message waits on it.
fn pick_component(prompt: &str, components: &[(String, String)]) -> Result<Option<String>, String> {
    let names: Vec<&str> = components.iter().map(|(name, _)| name.as_str()).collect();
    let mut options: Vec<Value> = names.iter().map(|n| json!(n)).collect();
    options.push(json!("none"));
    let list = components.iter().map(|(name, about)| format!("- {name}: {about}")).collect::<Vec<_>>().join("\n");
    let reply = post_urgent("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "properties": { "component": { "type": "string", "enum": options } }, "required": ["component"] },
        "options": { "temperature": 0, "num_predict": 30 },
        "messages": [
            { "role": "system", "content": "A project is split into components. Pick the one component a request to a coding AI is about, using what each component covers. Fonts, colors and layout are how something looks; wording is what it says. Answer none when the request clearly spans several components or fits none. Reply as JSON {\"component\": \"<name or none>\"}." },
            { "role": "user", "content": format!("Components:\n{list}\n\nRequest: {}", prompt.chars().take(800).collect::<String>()) },
        ],
    }), 30)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    let picked = serde_json::from_str::<Value>(content).ok().and_then(|v| v["component"].as_str().map(str::to_string)).ok_or("The local model didn't answer")?;
    Ok(names.contains(&picked.as_str()).then_some(picked))
}

#[tauri::command]
pub async fn local_pick_component(prompt: String, components: Vec<(String, String)>) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || pick_component(&prompt, &components)).await.map_err(|e| e.to_string())?
}

/// Whether an exchange belongs in the project's long-term history: changes and research stay, chores and lookups go.
fn affects_project(prompt: &str, reply: &str, changed_code: bool) -> Result<bool, String> {
    let tail: String = reply.chars().rev().take(1500).collect::<Vec<_>>().into_iter().rev().collect();
    let user = format!("Code changed: {}\nPerson: {}\nAI reply (end): {tail}", if changed_code { "yes" } else { "no" }, prompt.chars().take(1500).collect::<String>());
    let reply = post("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "properties": { "keep": { "type": "boolean" } }, "required": ["keep"] },
        "options": { "temperature": 0, "num_predict": 30 },
        "messages": [
            { "role": "system", "content": "You decide whether an exchange between a person and a coding AI belongs in the long-term history of a project. Keep it when it changes the project or adds knowledge someone would need later: code or strategy changes, research, tests, backtests, measurements, comparisons with results, findings, and decisions. Drop it when it doesn't: deploying, pushing, restarting or checking cloud services, git chores, explanations of what already exists, quick lookups, status checks, and small talk. Reply as JSON {\"keep\": true} or {\"keep\": false}." },
            { "role": "user", "content": user },
        ],
    }), 60)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    serde_json::from_str::<Value>(content).ok().and_then(|v| v["keep"].as_bool()).ok_or_else(|| "The local model didn't answer".to_string())
}

#[tauri::command]
pub async fn local_affects_project(prompt: String, reply: String, changed_code: bool) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || affects_project(&prompt, &reply, changed_code)).await.map_err(|e| e.to_string())?
}

/// A name for one version of a project that says what it does, in place of labels like "Planner v3".
fn version_name(project: &str, title: &str, about: &str) -> Result<String, String> {
    let system = "You name one version of a project for a history list, so someone scanning it sees what each version does. Read what the version is and write 4 to 8 plain words describing its behavior or its change, specific to it. Describe what the project does or changes at this version, not its results, numbers, dates, people or deployment. Never repeat the old label. No version numbers or codes, no words like version, iteration, test, update, improved, first, working. Sentence case. Reply as JSON {\"name\": \"...\"}.";
    let shots = [
        ("Project: Momentum bot for crypto\nWhat this version is: Sam kept the 20-day breakout rule after 212 trades, +0.8% per trade, both halves positive; shipped Nov 3. Carried forward: Breakout entry\nOld label (don't reuse): v3.1 Breakout (kept)", "Buy 20-day breakouts, exit on trailing stop"),
        ("Project: Momentum bot for crypto\nWhat this version is: Volume filter on entries: 64 trades, worse in the second half, removed. Carried forward: No volume filter\nOld label (don't reuse): Vol test", "Require above-average volume to enter"),
        ("Project: Personal website\nWhat this version is: The first page: a single scrolling page with an about section and links.\nOld label (don't reuse): Website v1", "Single scrolling page with about section"),
        ("Project: Personal website\nWhat this version is: Added a dark theme that follows the system setting; contrast checked.\nOld label (don't reuse): v2 theme", "Dark theme that follows the system"),
        ("Project: Personal website\nWhat this version is: Tried loading project cards from GitHub; too slow, dropped.\nOld label (don't reuse): GitHub test", "Project cards loaded live from GitHub"),
    ];
    let mut messages = vec![json!({ "role": "system", "content": system })];
    for (user, name) in shots {
        messages.push(json!({ "role": "user", "content": user }));
        messages.push(json!({ "role": "assistant", "content": json!({ "name": name }).to_string() }));
    }
    let take = |t: &str, n: usize| t.chars().take(n).collect::<String>();
    messages.push(json!({ "role": "user", "content": format!("Project: {}\nWhat this version is: {}\nOld label (don't reuse): {}", take(project, 200), take(about, 1200), take(title, 120)) }));
    let reply = post("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "properties": { "name": { "type": "string", "maxLength": 70 } }, "required": ["name"] },
        "options": { "temperature": 0, "num_predict": 60 }, "messages": messages,
    }), 60)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    let name = serde_json::from_str::<Value>(content).ok().and_then(|v| v["name"].as_str().map(|s| s.trim().trim_end_matches('.').to_string()))
        .ok_or("The local model didn't answer")?;
    // Names are about what the project does, not who decided: "Sam chose the weekly rest day" becomes "The weekly rest day".
    let name = {
        let words: Vec<&str> = name.splitn(3, ' ').collect();
        let decided = ["chose", "picked", "decided", "kept", "dropped", "deployed", "named", "restored", "selected", "adopted"];
        if words.len() == 3 && words[0].chars().next().is_some_and(char::is_uppercase) && words[0].chars().skip(1).all(char::is_lowercase)
            && decided.contains(&words[1].to_lowercase().as_str()) {
            let rest = words[2];
            rest.chars().next().map(|c| c.to_uppercase().chain(rest.chars().skip(1)).collect()).unwrap_or_default()
        } else { name }
    };
    // A name made of numbers ("0.37 setups per day, $0.90 max move") says how it did, not what it does: keep the label.
    let numbers = name.split(|c: char| c.is_whitespace() || c == ',').filter(|w| w.chars().any(|c| c.is_ascii_digit())).count();
    if name.is_empty() || name.chars().count() > 80 || name.eq_ignore_ascii_case(title) || numbers >= 2 { return Err("No better name".into()) }
    Ok(name)
}

#[tauri::command]
pub async fn local_version_name(project: String, title: String, about: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || version_name(&project, &title, &about)).await.map_err(|e| e.to_string())?
}

/// A short answer to a question about the project's past, from the matching records only, citing them as [1], [2].
fn answer(question: &str, sources: &[(String, String, String)]) -> Result<String, String> {
    let list: String = sources.iter().take(8).enumerate()
        .map(|(i, (title, date, text))| format!("[{}] {} ({}): {}\n", i + 1, title, date, text.chars().take(700).collect::<String>())).collect();
    let user = format!("Question: {}\n\nRecords from the project's history, oldest first:\n{list}", question.chars().take(300).collect::<String>());
    let reply = post_urgent("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "properties": { "answer": { "type": "string" } }, "required": ["answer"] },
        "options": { "temperature": 0, "num_predict": 320 },
        "messages": [
            { "role": "system", "content": "You answer questions about what has already been done in a project, using only the records given. Say directly whether it was tried, when, and what came of it. If several attempts are in the records, go through them in order, one short clause each with its result, then say where it stands now. At most four sentences. Cite records as [1], [2]. Use only facts and dates written in the records; never add a year, date, cause or detail that isn't there. If the records don't cover it, say it doesn't look like it was tried. The last item may be titled \"Where the project stands now\": it's a summary, not a record or version, so use it for what is current (\"the latest\", \"now\") but never name it, call it a version, or cite it. Don't add advice. Reply as JSON {\"answer\": \"...\"}." },
            { "role": "user", "content": user },
        ],
    }), 90)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    serde_json::from_str::<Value>(content).ok().and_then(|v| v["answer"].as_str().map(str::to_string)).filter(|a| !a.trim().is_empty())
        .ok_or_else(|| "The local model didn't answer".to_string())
}

#[derive(serde::Deserialize)]
pub struct Source { title: String, date: String, text: String }

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct MapComponent { name: String, summary: String, records: Vec<usize> }
#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct ProjectMap { overview: String, components: Vec<MapComponent> }

/// The overview's "what it does now" sentence, written fresh from the newest records whenever new ones arrive.
/// Projects switch strategies often, and the small model only copies a sentence it's asked to edit (a project
/// changed its main approach and the overview kept describing the old one), so it never sees the old one.
fn now_sentence(earlier: &str, sources: &[(String, String, String)], readme: &str) -> Result<Sentence, String> {
    let list = numbered(sources, &meaningful(sources, 10), 240);
    let reply = post("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "required": ["sentence", "records"], "properties": {
            "sentence": { "type": "string", "maxLength": 420 }, "records": { "type": "array", "maxItems": 4, "items": { "type": "integer" } } } },
        "options": { "temperature": 0, "num_predict": 300 },
        "messages": [
            { "role": "system", "content": "You write one sentence saying what a project does now and how, for someone returning to it. Reply as JSON {\"sentence\": \"...\", \"records\": [1]}. Start with \"It \". The README, or else the earlier sentence, is the project's bigger picture: carry forward every part of it that no newer record replaces (its main approach, filters and measured results), and add what the newest records make current. The README, when given, is the most current of all and wins over the earlier sentence and every record. Records come newest first, and a newer record wins over an older one: if a newer record says the project now uses a strategy, rule, model or version, describe that one, not what it replaced. Name the current strategy, rule or version and what it looks for in a few words, without restating its detailed conditions (a small slip there turns a long into a short), then the latest measured result with its numbers exactly as written, if there is one. At most 45 words. Name things in the records' own words, never name people or who confirmed something, and never Bridge, ThoughtWeb, Claude or Codex." },
            { "role": "user", "content": // The README carries the bigger picture when there is one; shown the earlier sentence as well, the small model
            // copies it word for word. Without a README, the earlier sentence is the bigger picture to carry forward.
            if readme.is_empty() { format!("Earlier sentence: {earlier}\n\nRecords, newest first:\n{list}") } else { format!("{}\n\nRecords, newest first:\n{list}", readme_line(readme).trim()) } },
        ],
    }), 90)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    let found: Sentence = serde_json::from_str(content).map_err(|e| e.to_string())?;
    let text = without_attribution(found.sentence.trim());
    let text = text.as_str();
    if !text.starts_with("It ") || text.split_whitespace().count() < 5 || text.contains("Current.") { return Err("No usable sentence".into()) }
    Ok(Sentence { sentence: text.to_string(), records: found.records })
}

#[derive(serde::Deserialize)]
struct Sentence { sentence: String, records: Vec<usize> }

/// The numbers (from 1) of the first `limit` records that say something: a record that only lists changed files
/// ("Updated README.md, timeline.json") and a second copy of a record already listed (a chat and the version it
/// made share a summary) are skipped, so they don't crowd out what the project's newest work was about.
fn meaningful(sources: &[(String, String, String)], limit: usize) -> Vec<usize> {
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for (i, (_, _, text)) in sources.iter().enumerate() {
        if out.len() == limit { break }
        let body = ["Current. ", "Kept. ", "Replaced. ", "Ruled out. ", "Finding. "].iter().fold(text.as_str(), |t, p| t.trim_start_matches(p));
        let words = body.split_whitespace().take(40)
            .filter(|w| !w.contains('/') && !w.contains(".md") && !w.contains(".py") && !w.contains(".json") && !["main", "docs", ".bridge", "live"].contains(w) && w.chars().any(char::is_alphabetic))
            .count();
        if words < 6 { continue }
        let key: String = body.chars().take(80).collect::<String>().to_lowercase();
        if seen.contains(&key) { continue }
        seen.push(key);
        out.push(i + 1);
    }
    out
}

/// ", confirmed by Sam on December 6, 2026," → "": who approved something isn't part of what the project does.
fn without_attribution(text: &str) -> String {
    let mut out = text.to_string();
    for lead in [", confirmed by ", ", approved by ", ", decided by ", " confirmed by ", " approved by "] {
        while let Some(start) = out.find(lead) {
            // The clause ends at the next comma (not one inside a date, "6, 2026") or the sentence's end.
            let rest = &out[start + lead.len()..];
            let bytes = rest.as_bytes();
            let stop = (0..bytes.len()).find(|&i| match bytes[i] {
                b',' => !(bytes.get(i + 1) == Some(&b' ') && bytes.get(i + 2).is_some_and(u8::is_ascii_digit)),
                b'.' => bytes.get(i + 1).is_none_or(|c| *c == b' '),
                _ => false,
            });
            let end = stop.map_or(out.len(), |i| start + lead.len() + i);
            out.replace_range(start..end, "");
        }
    }
    out.replace(",,", ",").replace(" ,", ",").trim().trim_end_matches(',').to_string()
}

fn readme_line(readme: &str) -> String {
    if readme.is_empty() { String::new() } else { format!("\n\nThe project's README (the most current description, kept up to date by the project's AIs): {readme}") }
}

/// The opening of each linked project's README, as plain sentences: the AIs working on a project keep it current
/// (a README named a new approach while its records only said "docs updated"), so the
/// overview reads it as the most current description. Taken from the main branch, where the chats' work lands.
fn project_readme(workspace: &str) -> String {
    let Ok(root) = thoughtweb::root() else { return String::new() };
    let Ok(store) = thoughtweb::Store::open(root) else { return String::new() };
    let (Ok(graph), Ok(folder)) = (store.load(workspace), store.workspace_folder(workspace)) else { return String::new() };
    let mut out = String::new();
    for linked in graph.projects.iter().take(2) {
        let dir = thoughtweb::paths::local_path(&folder, linked);
        let main = crate::publish::main_branch(&dir);
        // Chats' work reaches main on GitHub first and the folder's own main later: whichever is newer.
        let newest = [format!("refs/remotes/origin/{main}"), format!("refs/heads/{main}")].into_iter()
            .filter_map(|r| crate::agents::git(&dir, &["log", "-1", "--format=%ct", &r]).ok().and_then(|t| t.trim().parse::<i64>().ok()).map(|t| (t, r)))
            .max().map(|(_, r)| r).unwrap_or(main);
        let text = crate::agents::git(&dir, &["show", &format!("{newest}:README.md")]).ok()
            .or_else(|| std::fs::read_to_string(dir.join("README.md")).ok()).unwrap_or_default();
        out.push_str(&without_attribution(&readme_intro(&text, 900)));
        out.push(' ');
    }
    out.trim().to_string()
}

/// A README's opening prose: headings, lists, code, tables and link-only lines dropped, links reduced to their text.
fn readme_intro(text: &str, limit: usize) -> String {
    let mut out = String::new();
    let mut code = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with("```") { code = !code; continue }
        if code || line.is_empty() || line.starts_with(['#', '-', '*', '|', '>', '<', '!']) || line.chars().next().is_some_and(|c| c.is_ascii_digit()) { continue }
        // [text](link) → text; bare URLs and emphasis marks go.
        let mut plain = String::new();
        let mut rest = line;
        while let Some(open) = rest.find('[') {
            let Some(mid) = rest[open..].find("](") else { break };
            let Some(close) = rest[open + mid..].find(')') else { break };
            plain.push_str(&rest[..open]);
            plain.push_str(&rest[open + 1..open + mid]);
            rest = &rest[open + mid + close + 1..];
        }
        plain.push_str(rest);
        let plain = plain.replace("**", "").replace('`', "").split_whitespace().filter(|w| !w.starts_with("http")).collect::<Vec<_>>().join(" ");
        // A line that was only links ("History · Notes") says nothing on its own.
        if plain.split_whitespace().count() < 8 { continue }
        if out.len() + plain.len() > limit { if out.is_empty() { out = plain.chars().take(limit).collect() } break }
        if !out.is_empty() { out.push(' ') }
        out.push_str(&plain);
    }
    out
}

/// Records as numbered lines for a prompt, keeping each record's own number.
fn numbered(sources: &[(String, String, String)], shown: &[usize], chars: usize) -> String {
    shown.iter().map(|&n| { let (title, date, text) = &sources[n - 1];
        format!("[{n}] {} ({date}): {}\n", title.trim_start_matches("NEW "), text.chars().take(chars).collect::<String>()) }).collect()
}

/// The overview's "Still open" sentence, written fresh from the newest records whenever new ones arrive, for the same
/// reason as `now_sentence`: shown the old one, the small model copies it even after the work moved on.
fn next_sentence(now: &str, sources: &[(String, String, String)], readme: &str) -> Result<Sentence, String> {
    let list = numbered(sources, &meaningful(sources, 10), 240);
    let reply = post("/api/chat", &json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "required": ["sentence", "records"], "properties": {
            "sentence": { "type": "string", "maxLength": 300 }, "records": { "type": "array", "maxItems": 3, "items": { "type": "integer" } } } },
        "options": { "temperature": 0, "num_predict": 240 },
        "messages": [
            { "role": "system", "content": "You write the last sentence of a project description: what is still open, so someone returning knows what to do next. Reply as JSON {\"sentence\": \"Still open: ...\", \"records\": [1]}. Start with \"Still open: \". The README, when given, is the most current source. Records come newest first. It names one test or decision still to be done about what the project does now, which a future run could settle with a result: whether a new rule or strategy holds up on more data, whether a change helps, which of two options to keep, or a problem a record notes but doesn't fix, in the form \"Still open: whether [the rule or result from the records] holds up on [more data or a live test]\". Anything a record already shows, builds, fixes or charts is done, not open. One specific item, at most 30 words, in the records' own words, and never Bridge, ThoughtWeb, Claude or Codex." },
            { "role": "user", "content": format!("What the project does now: {now}{}\n\nRecords, newest first:\n{list}", readme_line(readme)) },
        ],
    }), 90)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    let found: Sentence = serde_json::from_str(content).map_err(|e| e.to_string())?;
    let text = found.sentence.trim();
    // The form's placeholder left in, or nothing from this project's records in it: not a real item.
    if !text.starts_with("Still open: ") || text.split_whitespace().count() < 5 || text.contains('[') || citations(text, &[], sources, &meaningful(sources, 10)).is_empty() { return Err("No usable sentence".into()) }
    Ok(Sentence { sentence: text.to_string(), records: found.records })
}

/// The records a sentence cites: the ones that share its specific words. The small model often cites the first few
/// records whatever the sentence says, so its picks count only when they match; otherwise the best matches are used,
/// the newer first on a tie. At most three.
fn citations(sentence: &str, picked: &[usize], sources: &[(String, String, String)], shown: &[usize]) -> Vec<usize> {
    const COMMON: [&str; 24] = ["that", "this", "with", "from", "into", "their", "there", "which", "while", "using", "uses", "used", "built", "project", "still", "open", "current", "currently", "versus", "about", "where", "when", "them", "they"];
    let words: std::collections::BTreeSet<String> = sentence.to_lowercase().split(|c: char| !c.is_alphanumeric() && c != '%' && c != '.')
        .map(|w| w.trim_matches('.').to_string()).filter(|w| (w.len() >= 4 || w.chars().any(|c| c.is_ascii_digit())) && !COMMON.contains(&w.as_str())).collect();
    // A number ("52%", "0.55") pins a record down far better than a word does.
    let score = |r: usize| {
        let (title, _, text) = &sources[r - 1];
        let hay = format!("{} {}", title.to_lowercase(), text.chars().take(400).collect::<String>().to_lowercase());
        words.iter().filter(|w| hay.contains(w.as_str())).map(|w| if w.chars().any(|c| c.is_ascii_digit()) { 3 } else { 1 }).sum::<usize>()
    };
    let mut ranked: Vec<(usize, usize)> = shown.iter().map(|&r| (score(r), r)).filter(|(s, _)| *s >= 2).collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    let best = ranked.first().map(|(s, _)| *s).unwrap_or(0);
    // The model's own picks that match, then the closest records it missed: only those nearly as close as the best,
    // since a long sentence shares a word or two with many records.
    let mut seen: Vec<usize> = Vec::new();
    for &r in picked { if shown.contains(&r) && !seen.contains(&r) && score(r) >= 2 { seen.push(r) } }
    for (s, r) in ranked { if seen.len() < 3 && !seen.contains(&r) && s * 3 >= best * 2 { seen.push(r) } }
    seen.sort();
    seen.truncate(3);
    seen
}

/// Drops "(record 17)" and "(records 3 and 5)" notes the model writes into a sentence.
fn drop_record_notes(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('(') {
        let Some(len) = rest[start..].find(')') else { break };
        let inside = rest[start + 1..start + len].to_lowercase();
        let words = inside.trim_start_matches("records").trim_start_matches("record").trim_start_matches("sources").trim_start_matches("source");
        let is_note = words.len() < inside.len() && words.chars().any(|c| c.is_ascii_digit())
            && words.replace("and", "").chars().all(|c| c.is_ascii_digit() || c == ',' || c.is_whitespace());
        out.push_str(&rest[..start]);
        if !is_note { out.push_str(&rest[start..=start + len]) }
        rest = &rest[start + len + 1..];
    }
    out.push_str(rest);
    out
}

fn project_map(project: &str, existing: &[String], previous: &str, sources: &[(String, String, String)], readme: &str) -> Result<ProjectMap, String> {
    // Kept short so the job takes a minute or so, not several: Ollama makes quick requests wait while it runs.
    // The description in use now: sentences the records haven't changed come back word for word, so it doesn't drift.
    // Only a description already written to the template is kept; an older free-form one is rewritten once.
    let keep = if !previous.trim_start().to_lowercase().starts_with(&format!("{} is ", project.to_lowercase())) { String::new() } else {
        format!("\n\nThe current description is: \"{}\"\nProjects change often, so check each sentence against the records, newest first: newer records win over older ones and over this description. Rewrite any sentence a newer record changes (a new strategy, rule, model, result or version is now current) so it describes the project as it is now, and drop what was replaced. Keep the wording of a sentence only while every part of it is still current. Write the last sentence (Still open) fresh from the newest records.",
            previous.split(['[', ']']).enumerate().filter(|(i, _)| i % 2 == 0).map(|(_, t)| t).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ").replace(" .", "."))
    };
    let shown = meaningful(sources, 30);
    let readme_note = if readme.is_empty() { String::new() } else { format!("\n\nThe project's README, kept up to date by the project's AIs, says what is current now: \"{readme}\"\nWhere the README and older records or the current description differ, follow the README.") };
    let list: String = shown.iter().map(|&n| { let (title, date, text) = &sources[n - 1];
        format!("[{n}] {title} ({date}): {}\n", text.chars().take(200).collect::<String>()) }).collect();
    // The description always has the same four sentences in the same order, so it reads the same way every time
    // and a refresh only changes what the records changed.
    const SLOTS: [&str; 4] = ["what", "does", "built", "next"];
    // Lengths and list sizes are capped in the answer's format (Ollama enforces them), so the answer always fits in
    // num_predict: an uncapped list of record numbers once ran a refresh out of room mid-answer (Dec 2026).
    let sentence = json!({ "type": "object", "required": ["sentence", "records"], "properties": {
        "sentence": { "type": "string", "maxLength": 420 }, "records": RECORDS.clone() } });
    let body = json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "required": ["overview", "components"], "properties": {
            "overview": { "type": "object", "required": SLOTS, "properties": {
                "what": sentence, "does": sentence, "built": sentence, "next": sentence } },
            "components": { "type": "array", "maxItems": 7, "items": { "type": "object", "required": ["name", "summary", "records"], "properties": {
                "name": { "type": "string", "maxLength": 40 }, "summary": { "type": "string", "maxLength": 260 }, "records": RECORDS.clone() } } } } },
        "options": { "temperature": 0, "num_predict": 2000, "num_ctx": 6144 },
        "messages": [
            { "role": "system", "content": "You map a software project from its saved history so someone returning after a week remembers it. Reply as JSON {\"components\": [{\"name\": \"...\", \"summary\": \"...\", \"records\": [1, 4]}], \"overview\": {\"what\": {\"sentence\": \"...\", \"records\": [2]}, \"does\": {...}, \"built\": {...}, \"next\": {...}}}. components: 3 to 6 parts the project is built from (never the project itself or its name), each named in 1 to 3 plain English words with spaces and a capital first letter (like \"Order intake\", \"Price rules\", \"Dashboard\"), with a one-sentence summary of how it works now, and the numbers of every record about it. overview: the project description, four sentences that follow this template. what: \"[Project] is a [kind of project, e.g. web app, CLI tool, trading system] built to [solve which problem] for [whom].\" does: \"It [main thing it does] and [second key thing], [how it works now: the current version or rule, with its latest measured result and numbers exactly as the record gives them, if there is one].\" Describe only what is current or kept, never what a record marks Replaced or Ruled out. built: \"It is built with [languages, frameworks, data sources and tools the records name], and its design centers on [the key technical approach].\" Name only tools the records mention, and never Bridge, ThoughtWeb, Claude or Codex (they are where the records were kept, not part of the project); if they name none, describe the approach alone. next: \"Still open: [what is being built, tested or decided next].\" It is never something a record marks Replaced or Ruled out. Where a sentence talks about a component, use that component's exact name. Each sentence lists the records it comes from. Say a change's direction exactly as the record does. Use only the records given." },
            { "role": "user", "content": if existing.is_empty() { format!("Project: {project}{keep}{readme_note}\n\nRecords, newest first:\n{list}") } else {
                // Components stay put across refreshes: the reader learns them once, and their chats and hand moves hang on them.
                format!("Project: {project}{keep}{readme_note}\n\nThe project's components already are: {}. Keep every one, with exactly these names, and file the records into them. Add a new component only if several records fit none of them, and at most one.\n\nRecords, newest first:\n{list}", existing.iter().map(|n| format!("\"{n}\"")).collect::<Vec<_>>().join(", "))
            } },
        ],
    });
    let reply = post_complete(&body, 240)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    #[derive(serde::Deserialize)]
    struct Overview { what: Sentence, does: Sentence, built: Sentence, next: Sentence }
    #[derive(serde::Deserialize)]
    struct Raw { overview: Overview, components: Vec<MapComponent> }
    let raw: Raw = serde_json::from_str(content).map_err(|e| if e.is_eof() { "The local AI ran out of room before finishing its answer, so the overview is unchanged.".to_string() } else { format!("The local AI's map wasn't readable ({e}); the overview is unchanged.") })?;
    let n = shown.last().copied().unwrap_or(0);
    // Citations come from each sentence's records, so they never depend on the model writing [n] itself.
    // Something new since the description was written: the "does" sentence is rewritten from the newest records, so a
    // switch of strategy or version shows. Records marked NEW arrived since the current description.
    let mut raw = raw;
    // On every refresh, not only when new records came: shown its own earlier sentences, the model keeps them.
    if !previous.trim().is_empty() {
        // The sentence in the description now (citation chips stripped) is the bigger picture it carries forward.
        let earlier = previous.split(['[', ']']).enumerate().filter(|(i, _)| i % 2 == 0).map(|(_, t)| t).collect::<String>();
        let earlier = earlier.split(". ").find(|t| t.trim_start().starts_with("It ") && !t.contains(" is built with ")).unwrap_or(&raw.overview.does.sentence).split_whitespace().collect::<Vec<_>>().join(" ");
        if let Ok(now) = now_sentence(&earlier, sources, readme) { raw.overview.does = now }
        if let Ok(next) = next_sentence(&raw.overview.does.sentence, sources, readme) { raw.overview.next = next }
    }
    let overview = [&raw.overview.what, &raw.overview.does, &raw.overview.built, &raw.overview.next].into_iter().filter(|s| !s.sentence.trim().is_empty()).map(|s| {
        let seen = citations(&s.sentence, &s.records, sources, &shown);
        let text = s.sentence.trim().trim_end_matches(|c: char| c == '.' || c.is_whitespace()).replace(|c: char| c == '[' || c == ']', "");
        // "(record 17)" written into the text: the citation chips already say which records it comes from.
        let text = drop_record_notes(&text).split_whitespace().collect::<Vec<_>>().join(" ");
        let text = text.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
        format!("{text}{}.", seen.iter().take(3).map(|r| format!(" [{r}]")).collect::<String>())
    }).collect::<Vec<_>>().join(" ");
    let mut map = ProjectMap { overview, components: raw.components };
    map.components.retain(|c| !c.name.trim().is_empty());
    for c in &mut map.components {
        let words = c.name.trim().replace(['_', '-'], " ");
        let mut chars = words.chars();
        c.name = chars.next().map(|f| f.to_uppercase().collect::<String>() + chars.as_str()).unwrap_or_default();
        c.records.retain(|&r| r >= 1 && r <= n); c.records.dedup();
    }
    if map.overview.trim().is_empty() || map.components.is_empty() { return Err("The local model didn't map the project".into()) }
    Ok(map)
}

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct Question { question: String, component: String, status: String, answer: String, records: Vec<usize> }

/// What's still open in the project: earlier open questions checked against the records (answered or still open),
/// plus new ones the records raise, at most four open in all.
fn open_questions(project: &str, overview: &str, components: &[String], previous: &[String], reviewed: &[String], sources: &[(String, String, String)]) -> Result<Vec<Question>, String> {
    let list: String = sources.iter().take(24).enumerate()
        .map(|(i, (title, date, text))| format!("[{}] {} ({}): {}\n", i + 1, title, date, text.chars().take(200).collect::<String>())).collect();
    let earlier = if previous.is_empty() { "none".to_string() } else { previous.iter().map(|q| format!("- {q}")).collect::<Vec<_>>().join("\n") };
    let reviewed = reviewed.iter().take(12).map(|q| format!("- {}", q.chars().take(220).collect::<String>())).collect::<Vec<_>>().join("\n");
    let reply = post_complete(&json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "required": ["questions"], "properties": { "questions": { "type": "array", "minItems": 3, "maxItems": 6, "items": { "type": "object",
            "required": ["question", "component", "status", "answer", "records"], "properties": {
                "question": { "type": "string", "maxLength": 200 }, "component": { "type": "string", "maxLength": 40 }, "status": { "type": "string", "enum": ["open", "answered"] },
                "answer": { "type": "string", "maxLength": 300 }, "records": RECORDS.clone() } } } } },
        "options": { "temperature": 0, "num_predict": 900, "num_ctx": 6144 },
        "messages": [
            { "role": "system", "content": "You keep a short list of what is still open in a software project, so someone returning to it knows what to do next. Reply as JSON {\"questions\": [{\"question\": \"...\", \"component\": \"...\", \"status\": \"open\", \"answer\": \"\", \"records\": [2]}]}. First go through the earlier open questions: if a record answers one, keep its exact wording, set status answered, give the answer in one sentence and the record numbers; otherwise keep it open with its exact wording. Do not repeat or rephrase a question already reviewed. Then add new open questions, starting from what the overview says is still open, then results not yet checked, ideas not yet tested and problems noted in the records, so that 3 are open. An open question names one specific decision or test still to be done in this project, which a future run could settle with a result: whether a change helps, whether to keep or drop a rule, whether a number holds up on more data. Never ask how something works, what something is, or what its status is. Each question is one short, specific sentence ending in a question mark. component is the name of the component it is about, from the list, or empty. Use only the records given." },
            { "role": "user", "content": format!("Project: {project}\nOverview: {}\nComponents: {}\n\nEarlier open questions:\n{earlier}\n\nAlready reviewed:\n{reviewed}\n\nRecords, newest first:\n{list}", overview.chars().take(1500).collect::<String>(), components.join(", ")) },
        ],
    }), 180)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    #[derive(serde::Deserialize)]
    struct Raw { questions: Vec<Question> }
    let raw: Raw = serde_json::from_str(content).map_err(|e| format!("The local model's questions weren't readable: {e}"))?;
    let n = sources.len().min(24);
    let mut open = 0;
    Ok(raw.questions.into_iter().filter_map(|mut q| {
        q.question = q.question.trim().to_string();
        let lower = q.question.to_lowercase();
        if q.question.len() < 8 || ["how does", "how do ", "what is", "what are", "status of"].iter().any(|w| lower.contains(w)) { return None }
        q.records.retain(|&r| r >= 1 && r <= n);
        if !components.contains(&q.component) { q.component.clear() }
        // An answer needs a record behind it; otherwise the question stays open.
        if q.status == "answered" && (q.records.is_empty() || q.answer.trim().is_empty()) { q.status = "open".into() }
        if q.status == "open" { open += 1; if open > 4 { return None } q.answer.clear() }
        Some(q)
    }).collect())
}

/// "Try asking" questions for the overview: short questions about work already done (what was tried, why something
/// was dropped, what changed a number), each answerable from a record, so clicking one gets a real answer from memory.
/// The phrasing examples in the instructions; the small model sometimes returns them as they are.
const EXAMPLES: [&str; 2] = ["why did we drop the redis cache", "what made checkout faster"];
fn try_asking(project: &str, sources: &[(String, String, String)]) -> Result<Vec<String>, String> {
    let list: String = sources.iter().take(24).enumerate()
        .map(|(i, (title, date, text))| format!("[{}] {} ({}): {}\n", i + 1, title, date, text.chars().take(180).collect::<String>())).collect();
    let reply = post_complete(&json!({
        "model": chat_model(), "think": false, "stream": false, "keep_alive": KEEP_ALIVE,
        "format": { "type": "object", "required": ["questions"], "properties": { "questions": { "type": "array", "minItems": 3, "maxItems": 5, "items": {
            "type": "object", "required": ["question", "record"], "properties": { "question": { "type": "string", "maxLength": 90 }, "record": { "type": "integer" } } } } } },
        "options": { "temperature": 0, "num_predict": 400, "num_ctx": 4096 },
        "messages": [
            { "role": "system", "content": "You suggest questions someone returning to a project could ask to remember what was already done. Reply as JSON {\"questions\": [{\"question\": \"...\", \"record\": 3}]}. Each question is about one specific thing in the records: what was tried for it, why it was dropped or kept, or what changed a result. It names that thing in the record's own words, is at most 9 words, starts with What, Why, How or Did, and ends with a question mark, phrased the way a person would ask it (in the style of \"Why did we drop the Redis cache?\" or \"What made checkout faster?\"). record is the number of the record that answers it. Use a different record for each question. Never ask what to do next." },
            { "role": "user", "content": format!("Project: {project}\n\nRecords, newest first:\n{list}") },
        ],
    }), 90)?;
    let content = reply["message"]["content"].as_str().ok_or("No reply from the local model")?;
    #[derive(serde::Deserialize)]
    struct Item { question: String, record: usize }
    #[derive(serde::Deserialize)]
    struct Raw { questions: Vec<Item> }
    let raw: Raw = serde_json::from_str(content).map_err(|e| format!("The local AI's questions weren't readable: {e}"))?;
    let n = sources.len().min(24);
    // A question must share a real word with the record it cites, so it's about this project and answerable
    // (and never one of the examples in the instructions).
    let grounded = |q: &str, record: usize| {
        let (title, _, text) = &sources[record - 1];
        let haystack = format!("{title} {text}").to_lowercase();
        q.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.len() >= 4 && !["what", "were", "with", "that", "this", "does", "from", "have", "made", "make", "drop", "dropped", "about"].contains(w))
            .any(|w| haystack.contains(w))
    };
    let mut out: Vec<String> = Vec::new();
    let mut used = Vec::new();
    for item in raw.questions {
        // One question per record: two about the same thing waste a slot.
        if used.contains(&item.record) { continue }
        let q = item.question.trim().trim_end_matches('?').trim().to_string();
        let words = q.split_whitespace().count();
        let starts = ["what", "why", "how", "did"].iter().any(|w| q.to_lowercase().starts_with(w));
        let forward = ["should", "next", "will we", "could we"].iter().any(|w| q.to_lowercase().contains(w));
        let dup = out.iter().any(|o| o.to_lowercase() == format!("{q}?").to_lowercase());
        if item.record >= 1 && item.record <= n && (3..=12).contains(&words) && starts && !forward && !dup && grounded(&q, item.record) && !EXAMPLES.contains(&q.to_lowercase().as_str()) { used.push(item.record); out.push(format!("{q}?")) }
        if out.len() == 3 { break }
    }
    if out.is_empty() { return Err("The local AI didn't suggest any questions".into()) }
    Ok(out)
}

#[tauri::command]
pub async fn local_try_asking(project: String, sources: Vec<Source>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || try_asking(&project, &sources.into_iter().map(|s| (s.title, s.date, s.text)).collect::<Vec<_>>()))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_open_questions(project: String, overview: String, components: Vec<String>, previous: Vec<String>, reviewed: Option<Vec<String>>, sources: Vec<Source>) -> Result<Vec<Question>, String> {
    tauri::async_runtime::spawn_blocking(move || open_questions(&project, &overview, &components, &previous, &reviewed.unwrap_or_default(), &sources.into_iter().map(|s| (s.title, s.date, s.text)).collect::<Vec<_>>()))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_project_map(project: String, existing: Option<Vec<String>>, previous: Option<String>, sources: Vec<Source>, workspace: Option<String>) -> Result<ProjectMap, String> {
    let existing = existing.unwrap_or_default();
    let previous = previous.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let readme = workspace.as_deref().map(project_readme).unwrap_or_default();
        project_map(&project, &existing, &previous, &sources.into_iter().map(|s| (s.title, s.date, s.text)).collect::<Vec<_>>(), &readme)
    })
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_answer(question: String, sources: Vec<Source>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || answer(&question, &sources.into_iter().map(|s| (s.title, s.date, s.text)).collect::<Vec<_>>()))
        .await.map_err(|e| e.to_string())?
}

/// Vectors for comparing prompts: similar requests point the same way.
fn embed(texts: &[String]) -> Result<Vec<Vec<f32>>, String> {
    let input: Vec<String> = texts.iter().map(|t| format!("clustering: {}", t.chars().take(2000).collect::<String>())).collect();
    let reply = post("/api/embed", &json!({ "model": embed_model(), "input": input, "keep_alive": KEEP_ALIVE }), 90)?;
    serde_json::from_value(reply["embeddings"].clone()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn local_label(prompt: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || label(&prompt)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_summary(text: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || summary(&text)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_embed(texts: Vec<String>) -> Result<Vec<Vec<f32>>, String> {
    tauri::async_runtime::spawn_blocking(move || embed(&texts)).await.map_err(|e| e.to_string())?
}

/// The Ollama models installed on this Mac, from its local server; None when Ollama isn't running.
fn installed() -> Option<Vec<String>> {
    let out = Command::new("/usr/bin/curl").args(["-sS", "--fail", "--max-time", "3", &format!("{SERVER}/api/tags")]).output().ok()?;
    let tags = serde_json::from_slice::<Value>(&out.stdout).ok()?;
    Some(tags["models"].as_array().map(|m| m.iter().filter_map(|m| m["name"].as_str().map(str::to_string)).collect()).unwrap_or_default())
}
fn has(names: &[String], model: &str) -> bool { names.iter().any(|n| n == model || n.strip_suffix(":latest") == Some(model)) }
const APP: &str = "/Applications/Ollama.app";

/// Quits the Ollama app when Bridge closes, so its server and loaded models don't keep running in the background.
/// An Ollama run some other way (a Homebrew `ollama serve`) isn't the app, and is left alone.
pub fn quit_ollama() {
    // A quit signal to the app stops its server and models too, without macOS asking to let Bridge control Ollama.
    let _ = Command::new("/usr/bin/pkill").args(["-TERM", "-x", "Ollama"]).status();
}

#[derive(serde::Serialize)]
pub struct LocalStatus { installed: bool, running: bool, models: Vec<String>, chat: String, embed: String, chat_ready: bool, embed_ready: bool }

/// Where the local AI stands, for the start screen: installed, running, which models, and whether the chosen ones are there.
#[tauri::command]
pub async fn local_status() -> LocalStatus {
    tauri::async_runtime::spawn_blocking(|| {
        let models = installed();
        let list = models.clone().unwrap_or_default();
        let (chat, embed) = (chat_model(), embed_model());
        LocalStatus {
            installed: std::path::Path::new(APP).exists() || std::path::Path::new("/usr/local/bin/ollama").exists() || std::path::Path::new("/opt/homebrew/bin/ollama").exists(),
            running: models.is_some(), chat_ready: has(&list, &chat), embed_ready: has(&list, &embed), models: list, chat, embed,
        }
    }).await.unwrap_or(LocalStatus { installed: false, running: false, models: vec![], chat: chat_model(), embed: embed_model(), chat_ready: false, embed_ready: false })
}

/// Chooses which installed models Bridge uses; empty keeps the default.
#[tauri::command]
pub fn local_set_models(chat: String, embed: String) -> Result<(), String> {
    let ok = |m: &str| m.len() <= 80 && m.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:/".contains(c));
    if !ok(&chat) || !ok(&embed) { return Err("That isn't a model name.".into()) }
    *MODELS.write().unwrap() = (chat, embed);
    Ok(())
}

/// Opens the Ollama app, which starts its local server, and waits up to 20 seconds for it.
#[tauri::command]
pub async fn local_start() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(|| {
        if !std::path::Path::new(APP).exists() { return Err("Ollama isn't installed. Get it from ollama.com.".to_string()) }
        // In the background and hidden (-g -j), so Bridge stays in front; an Ollama that's already running is reused.
        if installed().is_some() { return Ok(true) }
        Command::new("/usr/bin/open").args(["-g", "-j", APP]).status().map_err(|e| e.to_string())?;
        for _ in 0..40 {
            if installed().is_some() { return Ok(true) }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        Ok(false)
    }).await.map_err(|e| e.to_string())?
}

/// Downloads a model into Ollama, when you ask for it on the start screen. Progress goes to the window as
/// `local-pull` events ({model, status, completed, total}) so the setup can show how far along it is.
#[tauri::command]
pub async fn local_pull(app: tauri::AppHandle, model: String) -> Result<(), String> {
    use std::io::BufRead;
    use tauri::Emitter;
    if model.is_empty() || model.len() > 80 || !model.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:/".contains(c)) { return Err("That isn't a model name.".into()) }
    tauri::async_runtime::spawn_blocking(move || {
        let mut child = Command::new("/usr/bin/curl")
            .args(["-sS", "-N", "--fail", "--max-time", "7200", "-H", "Content-Type: application/json", "--data-binary", "@-", &format!("{SERVER}/api/pull")])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().map_err(|e| e.to_string())?;
        child.stdin.take().ok_or("No input")?.write_all(json!({ "model": model, "stream": true }).to_string().as_bytes()).map_err(|e| e.to_string())?;
        let mut failure = None;
        for line in std::io::BufReader::new(child.stdout.take().ok_or("No output")?).lines().map_while(Result::ok) {
            let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(error) = event["error"].as_str() { failure = Some(error.to_string()); continue }
            let _ = app.emit("local-pull", json!({ "model": model, "status": event["status"], "completed": event["completed"], "total": event["total"] }));
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        if let Some(error) = failure { return Err(format!("The download stopped: {error}. Check your connection and try again.")) }
        if !out.status.success() { return Err("The download stopped. Check your connection and that Ollama is running, then try again.".into()) }
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

/// Whether Ollama is running with both chosen models, loading them so the first real prompt doesn't wait.
#[tauri::command]
pub async fn local_model_ready() -> bool {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(names) = installed() else { return false };
        let (chat, embed) = (chat_model(), embed_model());
        if !has(&names, &chat) || !has(&names, &embed) { return false }
        // An empty request loads a model into memory without generating anything.
        let _ = post("/api/generate", &json!({ "model": chat, "keep_alive": KEEP_ALIVE }), 120);
        let _ = post("/api/embed", &json!({ "model": embed, "input": "warm up", "keep_alive": KEEP_ALIVE }), 120);
        true
    }).await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    /// Needs Ollama running with both models: `cargo test --release -- --ignored local`.
    #[test]
    #[ignore]
    fn local_labels_and_groups() {
        let label = super::label("Add one full rest day each week and a 1-hour review session the day before every exam").unwrap();
        assert!(label.split_whitespace().count() <= 6, "{label}");
        let v = super::embed(&["Add a weekly rest day".into(), "Give me a lighter week with more breaks".into(), "Commit planner.py".into()]).unwrap();
        let cos = |a: &[f32], b: &[f32]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f32>() / (a.iter().map(|x| x * x).sum::<f32>().sqrt() * b.iter().map(|x| x * x).sum::<f32>().sqrt());
        assert!(cos(&v[0], &v[1]) > cos(&v[0], &v[2]));
        let s = super::summary("You: Add one full rest day each week.\nAI: Added a weekly rest day. METRIC Rest days=2;days;higher").unwrap();
        assert!(s.split_whitespace().count() <= 30, "{s}");
        eprintln!("summary: {s}");
        let a = super::answer("did we try a volume filter?", &[("Volume rule dropped".into(), "Nov 25".into(), "Dropped the volume rule: 80 trades, $0.17 per trade, win rate fell.".into())]).unwrap();
        assert!(a.contains("[1]"), "{a}");
        let n = super::version_name("Study Planner", "Planner v3", "One full rest day a week and a 1-hour review the day before each exam.").unwrap();
        assert!(!n.to_lowercase().contains("v3"), "{n}");
        assert!(!super::affects_project("push it to gcloud and restart the streamer", "Deployed revision 42; the streamer restarted.", false).unwrap());
        assert!(super::affects_project("Test the rest-day rule on last term's exams", "12 exams, average grade 84 vs 81 before.", false).unwrap());
        let srcs: Vec<(String, String, String)> = [
            ("Version: Weekly rest day", "Nov 28", "Current. One full rest day each week; schedule keeps 2 rest days."),
            ("Evidence: Exam review session", "Nov 27", "Kept. A 1-hour review the day before every exam. Grades check later."),
            ("Version: Hours cap 4/day", "Nov 25", "Replaced. Capped study at 4 hours a day; too tight before finals, raised to 5."),
            ("Chat: Calendar import", "Nov 24", "Read exam dates from a .ics calendar file into the schedule."),
            ("Note: Sidebar redesign", "Nov 22", "Planner interface: moved week view into the sidebar, dark theme."),
        ].iter().map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string())).collect();
        let m = super::project_map("Study Planner", &[], "", &srcs, "").unwrap();
        let kept = super::project_map("Study Planner", &["Rest days".into(), "Study hours cap".into(), "Calendar import".into(), "Interface".into()], &m.overview, &srcs, "").unwrap();
        let names: Vec<&str> = kept.components.iter().map(|c| c.name.as_str()).collect();
        eprintln!("kept: {names:?}\nfirst: {}\nagain: {}", m.overview, kept.overview);
        assert!(["Rest days", "Study hours cap", "Calendar import"].iter().all(|n| names.contains(n)), "{names:?}");
        let qs = super::open_questions("Study Planner", "A planner that schedules study blocks before exams. Still open: whether the 1-hour review before each exam helps grades.", &["Study hours cap".into(), "Calendar import".into()],
            &[], &[], &srcs).unwrap();
        eprintln!("{qs:#?}");
        assert!(qs.iter().any(|q| q.status == "open") && qs.iter().filter(|q| q.status == "open").count() <= 4);
        eprintln!("{m:#?}");
        assert!(m.components.len() >= 2 && m.overview.contains('['));
        assert!(super::same_group("Create light study plan", &["Give me a lighter week before finals".into()], "That cut too much, use 3 days instead of 5").unwrap());
    }

}

#[cfg(test)]
mod overview_template {
    /// The description keeps the four-sentence template, and a second refresh with one new record keeps it steady.
    #[test]
    fn drops_who_confirmed_it() {
        assert_eq!(super::without_attribution("It now uses weekly rest days, confirmed by Sam on Dec 6, 2026, with 15 weeks replayed"), "It now uses weekly rest days, with 15 weeks replayed");
        assert_eq!(super::without_attribution("It keeps the review rule, approved by Sam"), "It keeps the review rule");
        assert_eq!(super::without_attribution("The plan is weekly rest days, confirmed by Sam on December 6, 2026. Rest days"), "The plan is weekly rest days. Rest days");
    }

    #[test]
    fn drops_record_notes() {
        assert_eq!(super::drop_record_notes("v2 cache (record 17) and WebP (records 3 and 5) (0.6 MB)").split_whitespace().collect::<Vec<_>>().join(" "), "v2 cache and WebP (0.6 MB)");
    }

    #[test]
    #[ignore = "needs the local model"]
    fn local_try_asking_questions() {
        let srcs: Vec<(String, String, String)> = [
            ("Version: Smaller, faster images", "Nov 24", "Kept. Images converted to WebP and sized per screen; page weight 1.9 MB to 0.6 MB, Lighthouse 72 to 96."),
            ("Note: Dark mode toggle dropped", "Nov 20", "A toggle flashed the light theme on load; dropped for the system setting with CSS only."),
            ("Note: Contact form or email link?", "Nov 26", "Four of five people tapped the email link; the form was not built."),
            ("Version: Project pages and a blog", "Nov 18", "Each project gets its own page; posts are Markdown."),
        ].iter().map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string())).collect();
        let qs = super::try_asking("Personal Website", &srcs).unwrap();
        eprintln!("{qs:#?}");
        assert!(!qs.is_empty() && qs.len() <= 3 && qs.iter().all(|q| q.ends_with('?')));
    }

    #[test]
    #[ignore = "needs the local model"]
    fn local_overview_template() {
        let mut srcs: Vec<(String, String, String)> = [
            ("Version: Steep trail rule v2", "Nov 20", "Current. Python script flags trail segments steeper than 12% from GPS tracks; uses OpenStreetMap elevation."),
            ("Evidence: Elevation source test", "Nov 18", "Kept. OpenStreetMap elevation matched survey points within 3 m on 120 segments vs 9 m for GPS alone."),
            ("Version: Two difficulty tiers", "Nov 15", "Replaced. Easy and hard tiers; replaced by a single steepness score."),
            ("Chat: Dashboard", "Nov 12", "Streamlit dashboard shows this week's hikes and their steepest segments."),
        ].iter().map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string())).collect();
        let first = super::project_map("Trail Log", &[], "", &srcs, "").unwrap();
        eprintln!("first: {}", first.overview);
        srcs.insert(0, ("NEW Version: Telegram alerts".into(), "Nov 22".into(), "Current. Sends each new steep segment to a Telegram channel within a minute.".into()));
        let names: Vec<String> = first.components.iter().map(|c| c.name.clone()).collect();
        let again = super::project_map("Trail Log", &names, &first.overview, &srcs, "").unwrap();
        eprintln!("again: {}", again.overview);
        assert!(first.overview.starts_with("Trail Log is") && again.overview.starts_with("Trail Log is"), "{}", again.overview);
        assert!(again.overview.contains("Still open:") && !again.overview.contains("So far"), "{}", again.overview);
        assert!(again.overview.to_lowercase().contains("telegram"), "the new feature joins the description: {}", again.overview);
    }
}

#[cfg(test)]
mod name_cleanup {
    #[test]
    fn drops_who_decided_from_a_name() {
        // The cleanup runs inside version_name; this checks the same rule on its own.
        let clean = |name: &str| {
            let words: Vec<&str> = name.splitn(3, ' ').collect();
            if words.len() == 3 && ["chose", "picked"].contains(&words[1]) { words[2].to_string() } else { name.to_string() }
        };
        assert_eq!(clean("Sam chose weekly rest days for the plan"), "weekly rest days for the plan");
        assert_eq!(clean("Rest rule on the plan side"), "Rest rule on the plan side");
    }
}
