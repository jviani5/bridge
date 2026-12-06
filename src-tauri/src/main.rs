#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use notify::{Event, EventKind, RecursiveMode, Watcher};
use tauri::{Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use thoughtweb::{Attachment, Graph, Store, Workspace};
mod agents;
mod pane;
mod history;
mod local;
mod memory;
mod outside;
mod setup;
mod github;
mod files;
mod publish;
mod checkpoints;
mod cache;
mod models;
mod preview;
mod page_state;
mod project;
mod usage;

type Response<T> = Result<T, String>;
fn run<T>(f: impl FnOnce(Store) -> thoughtweb::Result<T>) -> Response<T> {
    thoughtweb::root()
        .and_then(Store::open)
        .and_then(f)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn list() -> Response<Vec<Workspace>> {
    run(|s| s.list())
}
#[tauri::command]
fn load(workspace: String) -> Response<Graph> {
    run(|s| s.load(&workspace))
}
#[tauri::command]
fn save(graph: Graph, reason: String) -> Response<Graph> {
    run(|s| s.save(graph, &reason))
}
#[tauri::command]
fn create(name: String) -> Response<Graph> {
    run(|s| s.create(name, None))
}
#[tauri::command]
fn archive(workspace: String, revision: String) -> Response<()> {
    run(|s| s.archive(&workspace, &revision))
}
#[tauri::command]
fn attach(workspace: String, name: String, bytes: Vec<u8>) -> Response<Attachment> {
    run(|s| s.attach(&workspace, name, &bytes))
}
#[tauri::command]
fn asset(workspace: String, asset: String) -> Response<tauri::ipc::Response> {
    run(|s| s.asset(&workspace, &asset)).map(tauri::ipc::Response::new)
}
#[tauri::command]
fn folder_exists(path: String) -> bool {
    std::path::Path::new(&path).is_absolute() && std::path::Path::new(&path).is_dir()
}
#[tauri::command]
fn data_path() -> Response<String> {
    run(|s| Ok(s.path().display().to_string()))
}

#[tauri::command]
fn cli_path() -> Option<String> {
    let cli = std::env::current_exe()
        .ok()?
        .with_file_name("thoughtweb-cli");
    cli.is_file().then(|| cli.display().to_string())
}

#[tauri::command]
fn reveal_workspace(app: tauri::AppHandle, workspace: String) -> Response<()> {
    let directory = run(|store| store.workspace_folder(&workspace))?;
    app.opener()
        .reveal_item_in_dir(directory)
        .map_err(|error| error.to_string())
}
/// Makes the bundled command-line tool available as `thoughtweb` in ~/.local/bin, so AI agents can run it.
#[tauri::command]
fn install_cli() -> Result<String, String> {
    let bundled = std::env::current_exe().map_err(|e| e.to_string())?.with_file_name("thoughtweb-cli");
    if !bundled.is_file() {
        return Err("This build doesn't include the command-line tool.".into());
    }
    let bin = dirs::home_dir().ok_or("No home folder")?.join(".local/bin");
    std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
    // `thoughtweb` is the original name agents and scripts use; `bridge` is the same tool under the app's name.
    let link = bin.join("bridge");
    for name in ["thoughtweb", "bridge"] {
        let path = bin.join(name);
        // Replace an older link or copy; never overwrite something that isn't this app's.
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            let ours = meta.file_type().is_symlink() || std::fs::read(&path).map(|b| b.windows(10).any(|w| w == b"ThoughtWeb")).unwrap_or(false);
            if !ours {
                if name == "bridge" { continue }
                return Err(format!("{} already exists and isn't Bridge's.", path.display()));
            }
            std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        std::os::unix::fs::symlink(&bundled, &path).map_err(|e| e.to_string())?;
    }
    Ok(link.display().to_string())
}

/// Shows the workspace's linked code folder (this computer's copy) in Finder.
#[tauri::command]
fn reveal_project(app: tauri::AppHandle, workspace: String) -> Response<()> {
    let (folder, graph) = run(|store| Ok((store.workspace_folder(&workspace)?, store.load(&workspace)?)))?;
    let project = graph.projects.first().ok_or("This workspace has no linked project folder.")?;
    app.opener()
        .reveal_item_in_dir(thoughtweb::paths::local_path(&folder, project))
        .map_err(|error| error.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(agents::Runs::default())
        .setup(|app| {
            local::stop_leftovers();
            // Every change that touched files gets backed up to GitHub, whichever project is open: at launch and every 5 minutes.
            std::thread::spawn(|| loop { checkpoints::sweep_all(); std::thread::sleep(std::time::Duration::from_secs(300)); });
            let handle = app.handle().clone();
            let watcher = thoughtweb::root().and_then(|path| {
                Store::open(path.clone())?;
                let mut watcher =
                    notify::recommended_watcher(move |event: notify::Result<Event>| {
                        // Git's own bookkeeping during a sync isn't a change to the map.
                        // Nor are Bridge's own memory files (chats and evidence as text), which it writes as you work.
                        let git_only = |event: &Event| !event.paths.is_empty() && event.paths.iter().all(|p| p.components().any(|c| c.as_os_str() == ".git" || c.as_os_str() == "memory"));
                        if event.is_err()
                            || event.is_ok_and(|event| !matches!(event.kind, EventKind::Access(_)) && !git_only(&event))
                        {
                            let _ = handle.emit("knowledge-changed", ());
                        }
                    })?;
                watcher.watch(&path, RecursiveMode::Recursive)?;
                Ok(watcher)
            });
            // The frontend periodically checks as a fallback when a watcher is unavailable.
            if let Ok(watcher) = watcher {
                app.manage(watcher);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            usage::agent_usage,
            usage::agent_usage_check,
            list,
            load,
            save,
            create,
            archive,
            attach,
            asset,
            folder_exists,
            data_path,
            cli_path,
            reveal_workspace,
            reveal_project,
            install_cli,
            local::local_label,
            local::local_embed,
            local::local_summary,
            local::local_same_group,
            local::local_pick_component,
            local::local_affects_project,
            local::local_version_name,
            local::local_status,
            local::local_set_models,
            local::local_start,
            local::local_pull,
            local::local_answer, local::local_priority,
            local::local_project_map,
            local::local_unstick,
            local::local_open_questions, local::local_try_asking,
            models::ai_models,
            publish::draft_state,
            checkpoints::project_checkpoints,
            outside::outside_state,
            outside::update_from_outside,
            outside::ensure_project_conventions, setup::setup_check, setup::install_git, usage::claude_sign_in, project::sample_project_folder, agents::codex_network_allowed, github::github_account, github::github_state, github::github_sign_in, github::github_connect, github::github_create,
            checkpoints::project_checkout_history,
            checkpoints::checkout_pending_push,
            checkpoints::push_checkout,
            checkpoints::fetch_checkpoint,
            files::project_text_files,
            publish::merge_draft,
            cache::cache_read,
            cache::cache_write,
            memory::memory_project_maps,
            memory::memory_write,
            memory::memory_read,
            project::project_changes,
            project::project_diff,
            project::project_remote,
            project::project_history,
            history::history_propose,
            local::local_model_ready,
            agents::agent_list,
            agents::agent_status,
            agents::agent_scan,
            agents::agent_login,
            agents::agent_run,
            agents::save_pasted_image,
            agents::pasted_image,
            pane::pane_web_open,
            pane::pane_web_bounds,
            pane::pane_web_url, pane::pane_web_reload, pane::pane_web_fingerprint, pane::draft_stamp, pane::pane_web_back,
            pane::pane_web_close,
            pane::draft_file,
            agents::draft_image,
            agents::agent_stop,
            agents::revert_to,
            agents::restore_files,
            preview::version_preview,
            preview::draft_visual_preview,
            page_state::save_page_state,
            preview::save_visual_evidence,
            preview::open_visual_evidence,
            preview::version_run,
            project::project_git,
            project::project_baseline,
            project::project_default_parent,
            project::project_create_folder,
        ])
        .build(tauri::generate_context!())
        .expect("Could not start Bridge")
        // Ollama only serves Bridge's local AI: it closes with Bridge instead of staying in the background.
        .run(|_, event| if let tauri::RunEvent::Exit = event { local::quit_ollama() });
}
