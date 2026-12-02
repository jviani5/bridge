use clap::{Parser, Subcommand};
use std::{fs, path::PathBuf};
use thoughtweb::{id, new_node, paths, Edge, Graph, Metric, Project, Result, Store};

#[derive(Parser)]
#[command(
    name = "thoughtweb",
    about = "Read and update ThoughtWeb knowledge files"
)]
struct Cli {
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Path,
    SetupWorkspaces,
    MoveToDesktop,
    MoveOffDesktop,
    List,
    Read {
        #[arg(long)]
        workspace: String,
    },
    Validate {
        #[arg(long)]
        workspace: Option<String>,
    },
    CreateWorkspace {
        name: String,
        #[arg(long)]
        id: Option<String>,
    },
    AddNode {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        kind: String,
        #[arg(long)]
        title: String,
        #[arg(long)]
        summary: String,
        #[arg(long)]
        body_file: Option<PathBuf>,
        #[arg(long)]
        from: Option<String>,
        #[arg(long, default_value = "relates to")]
        relationship: String,
        #[arg(long)]
        reason: String,
        #[arg(long)]
        git: Option<String>,
        /// A result to compare versions on: "Name=value", optionally ";unit" and ";higher" or ";lower". Repeat for more.
        #[arg(long)]
        metric: Vec<String>,
    },
    UpdateNode {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        node: String,
        #[arg(long)]
        kind: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        summary: Option<String>,
        #[arg(long)]
        body_file: Option<PathBuf>,
        #[arg(long)]
        reference: Vec<String>,
        #[arg(long)]
        git: Option<String>,
        /// Sets or replaces a metric by name ("Name=value;unit;higher"). Repeat for more.
        #[arg(long)]
        metric: Vec<String>,
        /// Removes a metric by name. Repeat for more.
        #[arg(long)]
        remove_metric: Vec<String>,
        /// Your verdict on the node: highlighted (kept), dimmed (ruled out, needs --dim-reason), or none.
        #[arg(long)]
        emphasis: Option<String>,
        #[arg(long)]
        dim_reason: Option<String>,
        /// Moves the node's card on the map.
        #[arg(long, allow_negative_numbers = true)]
        x: Option<f64>,
        #[arg(long, allow_negative_numbers = true)]
        y: Option<f64>,
        #[arg(long)]
        reason: String,
        #[arg(long)]
        revision: Option<String>,
    },
    /// Set how the map is laid out: hierarchical, network, or timeline (oldest on the left).
    SetLayout {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        layout: String,
    },
    /// Delete a node and every relationship to or from it.
    DeleteNode {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        node: String,
        #[arg(long)]
        reason: String,
    },
    CenterNode {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        node: String,
        #[arg(long)]
        summary: Option<String>,
    },
    Relate {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        from: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        label: String,
        #[arg(long)]
        edge: Option<String>,
    },
    Attach {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        node: String,
        file: PathBuf,
    },
    LinkProject {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        name: String,
        path: PathBuf,
        #[arg(long, default_value = "")]
        repository: String,
    },
    RestoreArchive {
        entry: String,
    },
    /// Remove a workspace: it moves to the archive, where restore-archive can bring it back.
    RemoveWorkspace {
        #[arg(long)]
        workspace: String,
    },
    RestorePrevious {
        #[arg(long)]
        workspace: String,
    },
    /// Use a different folder for the project's code on this computer.
    LocalPath {
        #[arg(long)]
        workspace: String,
        path: PathBuf,
    },
}

fn print_json(value: impl serde::Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}
fn edit(
    store: &Store,
    workspace: &str,
    reason: &str,
    mutation: impl FnOnce(&mut Graph) -> Result<String>,
) -> Result<()> {
    let mut graph = store.load(workspace)?;
    let entity = mutation(&mut graph)?;
    let saved = store.save(graph, reason)?;
    print_json(serde_json::json!({"id": entity, "revision": saved.revision}))
}

fn setup_workspaces(store: &Store) -> Result<()> {
    let rows = store.list()?;
    let exists = |name: &str| rows.iter().any(|row| row.id == name);
    if exists("trading-bot") {
        let mut bot = store.load("trading-bot")?;
        if bot.name != "Bot" {
            bot.name = "Bot".into();
            store.save(bot, "Renamed workspace to Bot")?;
        }
    } else if !exists("bot") {
        store.create("Bot".into(), Some("bot".into()))?;
    }
    if !exists("career-planning") {
        store.create("Career Planning".into(), Some("career-planning".into()))?;
    }
    let mut cyber = if exists("cyber-projects") {
        store.load("cyber-projects")?
    } else {
        store.create("Cyber Projects".into(), Some("cyber-projects".into()))?
    };
    let original_count = cyber.nodes.len();
    for (index, title) in [
        "Independent Safety Controller",
        "Hierarchical RL for Fuzzing",
        "Deterrence Through Identification",
    ]
    .into_iter()
    .enumerate()
    {
        if !cyber
            .nodes
            .iter()
            .any(|node| node.title.eq_ignore_ascii_case(title))
        {
            cyber.nodes.push(new_node(
                "project".into(),
                title.into(),
                title.into(),
                String::new(),
                index as f64 * 285.0,
                0.0,
            ));
        }
    }
    if cyber.nodes.len() != original_count {
        store.save(cyber, "Added Cyber Projects topics")?;
    }
    if !exists("advice") {
        store.create("Advice".into(), Some("advice".into()))?;
    }
    if let Some(row) = rows
        .iter()
        .find(|row| row.id == "startup-ideas" && row.name == "Startup Ideas" && row.sample)
    {
        store.archive(&row.id, &row.revision)?;
    }
    println!("Bot, Career Planning, Cyber Projects, and Advice are ready.");
    Ok(())
}

fn run() -> Result<()> {
    let cli = Cli::parse();
    if matches!(
        cli.command,
        Command::MoveToDesktop | Command::MoveOffDesktop
    ) {
        if cli.data_dir.is_some() || std::env::var_os("THOUGHTWEB_DATA_DIR").is_some() {
            return Err("Workspace migration is for the default data directory".into());
        }
        let local = thoughtweb::legacy_root()?;
        let (source, destination) = if matches!(cli.command, Command::MoveOffDesktop) {
            if local.try_exists()? {
                return Err(
                    "The Application Support folder already exists. No files were moved.".into(),
                );
            }
            (thoughtweb::desktop_workspace_root()?, local)
        } else {
            (local, thoughtweb::desktop_root()?)
        };
        thoughtweb::move_workspaces(&source, &destination)?;
        println!("{}", destination.display());
        return Ok(());
    }
    let path = match cli.data_dir {
        Some(path) => std::path::absolute(path)?,
        None => thoughtweb::root()?,
    };
    let store = Store::open(path)?;
    match cli.command {
        Command::Path => {
            println!("{}", store.path().display());
            Ok(())
        }
        Command::MoveToDesktop | Command::MoveOffDesktop => unreachable!(),
        Command::SetupWorkspaces => setup_workspaces(&store),
        Command::List => print_json(store.list()?),
        Command::Read { workspace } => print_json(store.load(&workspace)?),
        Command::LocalPath { workspace, path } => {
            let project = store.load(&workspace)?.projects.first().cloned().ok_or("This workspace has no linked project")?;
            paths::set_local_path(&store.workspace_folder(&workspace)?, &project.id, &path)?;
            print_json(serde_json::json!({"project": project.id, "path": path}))
        }
        Command::Validate { workspace } => {
            if let Some(workspace) = workspace {
                store.load(&workspace)?;
            } else {
                for w in store.list()? {
                    store.load(&w.id)?;
                }
            }
            println!("Workspace data is valid.");
            Ok(())
        }
        Command::CreateWorkspace { name, id } => print_json(store.create(name, id)?),
        Command::AddNode {
            workspace,
            kind,
            title,
            summary,
            body_file,
            from,
            relationship,
            reason,
            git,
            metric,
        } => {
            let metrics = metric.iter().map(|m| Metric::parse(m)).collect::<std::result::Result<Vec<_>, _>>()?;
            let body = body_file
                .map(fs::read_to_string)
                .transpose()?
                .unwrap_or_default();
            edit(&store, &workspace, &reason, |graph| {
                let parent = from
                    .as_ref()
                    .map(|source| {
                        graph
                            .nodes
                            .iter()
                            .find(|n| &n.id == source)
                            .ok_or("Unknown source node")
                    })
                    .transpose()?;
                // Proposals show a thumbnail in the app, so they get the app's larger spacing.
                let proposal = relationship == "proposes";
                let (step_x, box_w, box_h, step_y) = if proposal { (360., 290., 270., 290.) } else { (265., 215., 115., 145.) };
                let x = parent.map(|n| n.x + step_x).unwrap_or_else(|| {
                    graph
                        .nodes
                        .iter()
                        .map(|n| n.x)
                        .reduce(f64::max)
                        .map_or(0., |x| x + step_x)
                });
                let mut y = parent.map_or(0., |n| n.y);
                while graph
                    .nodes
                    .iter()
                    .any(|n| (n.x - x).abs() < box_w && (n.y - y).abs() < box_h)
                {
                    y += step_y;
                }
                let mut node = new_node(kind, title, summary, body, x, y);
                node.git = git.unwrap_or_default();
                node.metrics = metrics;
                let node_id = node.id.clone();
                graph.nodes.push(node);
                if let Some(source) = from {
                    graph.edges.push(Edge {
                        id: id(),
                        source,
                        target: node_id.clone(),
                        label: relationship,
                        bend: None,
                    });
                }
                Ok(node_id)
            })
        }
        Command::UpdateNode {
            workspace,
            node,
            kind,
            title,
            summary,
            body_file,
            reference,
            git,
            metric,
            remove_metric,
            emphasis,
            dim_reason,
            x,
            y,
            reason,
            revision,
        } => {
            let metrics = metric.iter().map(|m| Metric::parse(m)).collect::<std::result::Result<Vec<_>, _>>()?;
            edit(&store, &workspace, &reason, |graph| {
            if revision.is_some_and(|expected| expected != graph.revision) {
                return Err("Workspace revision no longer matches".into());
            }
            let n = graph
                .nodes
                .iter_mut()
                .find(|n| n.id == node)
                .ok_or("Unknown node")?;
            if let Some(kind) = kind {
                n.kind = kind;
            }
            if let Some(title) = title {
                n.title = title;
            }
            if let Some(summary) = summary {
                n.summary = summary;
            }
            if let Some(body) = body_file {
                n.body = fs::read_to_string(body)?;
            }
            if let Some(git) = git {
                n.git = git;
            }
            for r in reference {
                if !n.refs.contains(&r) {
                    n.refs.push(r);
                }
            }
            if let Some(e) = emphasis {
                n.emphasis = if e == "none" { String::new() } else { e };
                if n.emphasis != "dimmed" {
                    n.dim_reason.clear();
                }
            }
            if let Some(r) = dim_reason {
                n.dim_reason = r;
            }
            if let Some(x) = x.filter(|v| v.is_finite()) {
                n.x = x;
            }
            if let Some(y) = y.filter(|v| v.is_finite()) {
                n.y = y;
            }
            n.metrics.retain(|m| !remove_metric.iter().any(|r| r.eq_ignore_ascii_case(&m.name)));
            for m in metrics {
                match n.metrics.iter_mut().find(|o| o.name.eq_ignore_ascii_case(&m.name)) {
                    Some(o) => *o = m,
                    None => n.metrics.push(m),
                }
            }
            Ok(node)
        })
        }
        Command::SetLayout { workspace, layout } => edit(&store, &workspace, &format!("Switched to the {layout} layout"), |graph| {
            graph.layout = layout.clone();
            Ok(graph.id.clone())
        }),
        Command::DeleteNode { workspace, node, reason } => edit(&store, &workspace, &reason, |graph| {
            let before = graph.nodes.len();
            graph.nodes.retain(|n| n.id != node);
            if graph.nodes.len() == before {
                return Err("Unknown node".into());
            }
            graph.edges.retain(|e| e.source != node && e.target != node);
            Ok(node)
        }),
        Command::CenterNode {
            workspace,
            node,
            summary,
        } => edit(
            &store,
            &workspace,
            "Centered workspace around its main goal",
            |graph| {
                let center = graph
                    .nodes
                    .iter_mut()
                    .find(|item| item.id == node)
                    .ok_or("Unknown node")?;
                if let Some(summary) = summary {
                    center.summary = summary;
                }
                center.x = 0.0;
                center.y = 0.0;
                let count = graph.nodes.len().saturating_sub(1).max(1) as f64;
                let radius = (count * 53.0).max(270.0);
                for (index, item) in graph
                    .nodes
                    .iter_mut()
                    .filter(|item| item.id != node)
                    .enumerate()
                {
                    let angle =
                        index as f64 * std::f64::consts::TAU / count - std::f64::consts::FRAC_PI_2;
                    item.x = radius * angle.cos();
                    item.y = radius * angle.sin();
                }
                graph.layout = "network".into();
                Ok(node)
            },
        ),
        Command::Relate {
            workspace,
            from,
            to,
            label,
            edge,
        } => edit(&store, &workspace, "Updated relationship", |graph| {
            let mut relationship = Edge {
                id: edge.clone().unwrap_or_else(id),
                source: from,
                target: to,
                label,
                bend: None,
            };
            if let Some(edge) = edge {
                let current = graph
                    .edges
                    .iter_mut()
                    .find(|e| e.id == edge)
                    .ok_or("Unknown relationship")?;
                if current.source == relationship.source && current.target == relationship.target {
                    relationship.bend = current.bend.clone();
                }
                *current = relationship;
                Ok(edge)
            } else {
                let edge = relationship.id.clone();
                graph.edges.push(relationship);
                Ok(edge)
            }
        }),
        Command::Attach {
            workspace,
            node,
            file,
        } => {
            let name = file
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or("Invalid filename")?
                .to_string();
            if fs::metadata(&file)?.len() > 25 * 1024 * 1024 {
                return Err("Attachments may be at most 25 MB".into());
            }
            edit(&store, &workspace, "Added attachment", |graph| {
                let n = graph
                    .nodes
                    .iter_mut()
                    .find(|n| n.id == node)
                    .ok_or("Unknown node")?;
                let attachment = store.attach(&workspace, name, &fs::read(&file)?)?;
                if !n.attachments.contains(&attachment) {
                    n.attachments.push(attachment);
                }
                Ok(node)
            })
        }
        Command::LinkProject {
            workspace,
            name,
            path,
            repository,
        } => edit(&store, &workspace, "Linked external project", |graph| {
            let path = std::path::absolute(path)?;
            if !path.is_dir() {
                return Err("Project folder does not exist".into());
            }
            let project = Project {
                id: id(),
                name,
                path: path.to_str().ok_or("Path must be UTF-8")?.into(),
                repository,
                index_files: false,
                share_chat_context: false,
                local_replay: false,
            };
            let project_id = project.id.clone();
            graph.projects.push(project);
            Ok(project_id)
        }),
        Command::RestoreArchive { entry } => print_json(store.restore_archive(&entry)?),
        Command::RemoveWorkspace { workspace } => {
            let revision = store.load(&workspace)?.revision;
            store.archive(&workspace, &revision)?;
            let archived = std::fs::read_dir(store.path().join(".archive")).ok().and_then(|entries| entries.flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(&workspace))
                .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok())
                .map(|e| e.file_name().to_string_lossy().into_owned()));
            print_json(serde_json::json!({ "removed": workspace, "archive_entry": archived }))
        }
        Command::RestorePrevious { workspace } => print_json(store.restore_previous(&workspace)?),
    }
}
fn main() {
    if let Err(error) = run() {
        eprintln!("ThoughtWeb: {error}");
        std::process::exit(1);
    }
}
