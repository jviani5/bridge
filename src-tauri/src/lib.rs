use chrono::Utc;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub mod paths;

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub summary: String,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub markdown: String,
    #[serde(default)]
    pub refs: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    #[serde(default)]
    pub created: String,
    #[serde(default)]
    pub updated: String,
    #[serde(default)]
    pub history: Vec<Change>,
    #[serde(default)]
    pub git: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub emphasis: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dim_reason: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sticky_note: String,
    /// Named results that versions are compared on, such as "Setups/day" = 0.13.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub metrics: Vec<Metric>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
pub struct Metric {
    pub name: String,
    pub value: f64,
    /// Shown with the value: "$" goes before it; anything else, such as "%" or "/day", after.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub unit: String,
    /// "higher" or "lower" when one direction is better, so the app can mark the best version.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub better: String,
}

impl Metric {
    /// Parses `Name=value`, with optional `unit` and `higher`/`lower` after `;`,
    /// as in `Avg max move=$1.17;higher` or `Setups/day=0.13;/day;higher`.
    pub fn parse(text: &str) -> std::result::Result<Metric, String> {
        let mut parts = text.split(';').map(str::trim);
        let head = parts.next().unwrap_or_default();
        let (name, raw) = head.rsplit_once('=').ok_or_else(|| format!("Metric needs Name=value: {text}"))?;
        let mut unit = String::new();
        let mut number = raw.trim();
        if let Some(rest) = number.strip_prefix('$') { unit = "$".into(); number = rest; }
        if let Some(rest) = number.strip_suffix('%') { unit = "%".into(); number = rest; }
        let value: f64 = number.trim().replace(',', "").parse().map_err(|_| format!("Metric value isn't a number: {text}"))?;
        let mut better = String::new();
        for p in parts {
            match p { "higher" | "lower" => better = p.into(), "" => {}, u => unit = u.into() }
        }
        Ok(Metric { name: name.trim().into(), value, unit, better })
    }
    fn valid(&self) -> bool {
        validate_text(&self.name, 60)
            && self.value.is_finite()
            && self.unit.chars().count() <= 12
            && !self.unit.contains(['\r', '\n'])
            && matches!(self.better.as_str(), "" | "higher" | "lower")
    }
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Attachment {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub at: String,
    pub reason: String,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct EdgeBend {
    pub x: f64,
    pub y: f64,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Edge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bend: Option<EdgeBend>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub repository: String,
    #[serde(default)]
    pub index_files: bool,
    #[serde(default)]
    pub share_chat_context: bool,
    /// No longer used (the project-specific replay adapter was removed). Still read so older graph files load,
    /// and dropped the next time the graph is saved.
    #[serde(default, skip_serializing)]
    pub local_replay: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Graph {
    pub version: u32,
    pub id: String,
    pub name: String,
    pub layout: String,
    pub revision: String,
    pub sample: bool,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub projects: Vec<Project>,
}
#[derive(Serialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub sample: bool,
    pub revision: String,
    pub error: Option<String>,
}
pub const KINDS: [&str; 6] = [
    "project", "version", "research", "decision", "note", "entity",
];
pub fn id() -> String {
    Uuid::new_v4().to_string()
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn key(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 80
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
fn hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn validate_text(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= max && !s.contains(['\r', '\n'])
}

impl Graph {
    pub fn validate(&self) -> Result<()> {
        if self.version != 1
            || !key(&self.id)
            || !validate_text(&self.name, 100)
            || !matches!(self.layout.as_str(), "hierarchical" | "network" | "timeline")
        {
            return Err("Invalid workspace metadata".into());
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        for n in &self.nodes {
            if !key(&n.id)
                || !ids.insert(&n.id)
                || !KINDS.contains(&n.kind.as_str())
                || !validate_text(&n.title, 120)
                || !validate_text(&n.summary, 180)
                || !n.x.is_finite()
                || !n.y.is_finite()
                || n.x.abs() > 1e7
                || n.y.abs() > 1e7
                || n.refs.iter().any(|r| r.len() > 4096)
                || n.git.len() > 4096
                || n.sticky_note.chars().count() > 500
                || n.metrics.len() > 24
                || n.metrics.iter().any(|m| !m.valid())
                || n.metrics.iter().enumerate().any(|(i, m)| n.metrics[..i].iter().any(|o| o.name.eq_ignore_ascii_case(&m.name)))
                || !matches!(n.emphasis.as_str(), "" | "highlighted" | "dimmed")
                || if n.emphasis == "dimmed" {
                    n.dim_reason.trim().is_empty() || n.dim_reason.chars().count() > 500
                } else {
                    !n.dim_reason.is_empty()
                }
                || [&n.created, &n.updated]
                    .into_iter()
                    .any(|s| !s.is_empty() && chrono::DateTime::parse_from_rfc3339(s).is_err())
                || n.history.iter().any(|c| {
                    chrono::DateTime::parse_from_rfc3339(&c.at).is_err()
                        || c.reason.trim().is_empty()
                        || c.reason.len() > 2000
                })
                || n.body.len() > 2_000_000
                || (!n.markdown.is_empty() && !hash(&n.markdown))
                || n.attachments.iter().any(|a| {
                    !hash(&a.id) || !validate_text(&a.name, 240) || a.name.contains(['/', '\\'])
                })
            {
                return Err(format!("Invalid or duplicate node: {}", n.title).into());
            }
            // Same-named nodes are fine (each round reuses its labels), but not identical ones.
            if !names.insert((&n.kind, n.title.trim().to_lowercase(), n.summary.trim().to_lowercase())) {
                return Err(format!(
                    "Another {} node is already titled “{}” with the summary “{}”. Give this node a different, more specific summary.",
                    n.kind, n.title, n.summary
                ).into());
            }
        }
        let mut edge_ids = HashSet::new();
        let mut links = HashSet::new();
        for e in &self.edges {
            if !key(&e.id)
                || !edge_ids.insert(&e.id)
                || !ids.contains(&e.source)
                || !ids.contains(&e.target)
                || e.source == e.target
                || !validate_text(&e.label, 70)
                || e.bend.as_ref().is_some_and(|bend| {
                    !bend.x.is_finite()
                        || !bend.y.is_finite()
                        || bend.x.abs() > 1e7
                        || bend.y.abs() > 1e7
                })
                || !links.insert((&e.source, &e.target, e.label.trim().to_lowercase()))
            {
                return Err(format!("Invalid or duplicate relationship: {}", e.label).into());
            }
        }
        let mut project_ids = HashSet::new();
        let mut paths = HashSet::new();
        for p in &self.projects {
            if !key(&p.id)
                || !project_ids.insert(&p.id)
                || !validate_text(&p.name, 120)
                || !Path::new(&p.path).is_absolute()
                || !paths.insert(&p.path)
            {
                return Err(format!("Invalid or duplicate linked project: {}", p.name).into());
            }
        }
        Ok(())
    }
}

pub fn root() -> Result<PathBuf> {
    if let Some(path) = std::env::var_os("THOUGHTWEB_DATA_DIR") {
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err("THOUGHTWEB_DATA_DIR must be absolute".into());
        }
        return Ok(path);
    }
    let local = legacy_root()?;
    if local.try_exists()? {
        return Ok(local);
    }
    desktop_workspace_root()
}

pub fn desktop_workspace_root() -> Result<PathBuf> {
    let desktop = desktop_root()?;
    let inside_project = desktop
        .with_file_name("ThoughtWeb")
        .join("ThoughtWeb Workspaces");
    if inside_project.join(".initialized").try_exists()? {
        return Ok(inside_project);
    }
    Ok(desktop)
}

pub fn legacy_root() -> Result<PathBuf> {
    Ok(dirs::data_dir()
        .ok_or("Could not locate the user data directory")?
        .join("ThoughtWeb"))
}

pub fn desktop_root() -> Result<PathBuf> {
    Ok(dirs::desktop_dir()
        .ok_or("Could not locate the Desktop")?
        .join("ThoughtWeb Workspaces"))
}

pub fn move_workspaces(source: &Path, destination: &Path) -> Result<()> {
    if !fs::symlink_metadata(source)?.is_dir() || !source.join(".initialized").is_file() {
        return Err("The source is not an initialized Bridge directory".into());
    }
    if fs::symlink_metadata(destination).is_ok() {
        return Err("The destination already exists. No files were moved.".into());
    }
    let store = Store {
        root: source.to_path_buf(),
    };
    let _lock = store.lock()?;
    fs::rename(source, destination)?;
    Ok(())
}

fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut temp =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("Missing parent directory")?)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}
fn regular(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.len() > limit {
        return Err(format!("Invalid data file: {}", path.display()).into());
    }
    Ok(fs::read(path)?)
}
fn subdirectory(path: PathBuf) -> Result<PathBuf> {
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_dir() => Ok(path),
        Ok(_) => Err("Invalid storage directory".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(path),
        Err(error) => Err(error.into()),
    }
}
fn json(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    atomic(path, &bytes)
}

pub struct Store {
    root: PathBuf,
}
impl Store {
    pub fn open(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root)?;
        let store = Self { root };
        let _lock = store.lock()?;
        let marker = store.root.join(".initialized");
        if !marker.exists() {
            let samples: Vec<Graph> =
                serde_json::from_str(include_str!("../../schemas/samples.json"))?;
            for graph in samples {
                if !store.graph_path(&graph.id)?.exists() {
                    store.write(graph, None, "Created fictional sample workspace")?;
                }
            }
            atomic(&marker, b"1\n")?;
        }
        Ok(store)
    }
    fn lock(&self) -> Result<fs::File> {
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.root.join(".lock"))?;
        file.lock_exclusive()?;
        Ok(file)
    }
    fn directory(&self, workspace: &str) -> Result<PathBuf> {
        if !key(workspace) {
            return Err("Invalid workspace ID".into());
        }
        let path = self.root.join(workspace);
        if fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) {
            return Err("Workspace folders cannot be symbolic links".into());
        }
        Ok(path)
    }
    fn graph_path(&self, workspace: &str) -> Result<PathBuf> {
        Ok(self.directory(workspace)?.join("graph.json"))
    }
    pub fn workspace_folder(&self, workspace: &str) -> Result<PathBuf> {
        let directory = self.directory(workspace)?;
        if !directory.is_dir() {
            return Err("Workspace folder is missing".into());
        }
        Ok(directory)
    }
    pub fn path(&self) -> &Path {
        &self.root
    }
    pub fn list(&self) -> Result<Vec<Workspace>> {
        let mut result = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if !entry.file_type()?.is_dir()
                || !key(&id)
                || !entry.path().join("graph.json").exists()
            {
                continue;
            }
            match self.load(&id) {
                Ok(g) => result.push(Workspace {
                    id,
                    name: g.name,
                    sample: g.sample,
                    revision: g.revision,
                    error: None,
                }),
                Err(error) => result.push(Workspace {
                    name: id.clone(),
                    id,
                    sample: false,
                    revision: String::new(),
                    error: Some(error.to_string()),
                }),
            }
        }
        result.sort_by_key(|workspace| (!workspace.sample, workspace.name.to_lowercase()));
        Ok(result)
    }
    fn read_graph(&self, workspace: &str, path: &Path) -> Result<Graph> {
        let bytes = regular(path, 32 * 1024 * 1024)?;
        let mut graph: Graph = serde_json::from_slice(&bytes)?;
        if graph.id != workspace {
            return Err("Workspace ID does not match its folder".into());
        }
        graph.validate()?;
        let mut fingerprint = Sha256::new();
        fingerprint.update(&bytes);
        for n in &mut graph.nodes {
            if !hash(&n.markdown) {
                return Err(format!("Missing Markdown reference for {}", n.id).into());
            }
            let file = subdirectory(self.directory(workspace)?.join("nodes"))?
                .join(format!("{}.md", n.markdown));
            n.body = String::from_utf8(
                regular(&file, 2_000_000)
                    .map_err(|e| format!("Could not load Markdown for {}: {e}", n.title))?,
            )?;
            fingerprint.update(digest(n.body.as_bytes()));
        }
        graph.validate()?;
        graph.revision = format!("{:x}", fingerprint.finalize());
        Ok(graph)
    }
    pub fn load(&self, workspace: &str) -> Result<Graph> {
        self.read_graph(workspace, &self.graph_path(workspace)?)
    }
    fn write(&self, mut graph: Graph, previous: Option<&Graph>, reason: &str) -> Result<Graph> {
        graph.validate()?;
        let dir = self.directory(&graph.id)?;
        let notes = subdirectory(dir.join("nodes"))?;
        let assets = subdirectory(dir.join("assets"))?;
        fs::create_dir_all(&notes)?;
        fs::create_dir_all(assets)?;
        let changed_links = previous
            .map(|p| {
                let mut changed = HashSet::new();
                for (left, right) in [(&p.edges, &graph.edges), (&graph.edges, &p.edges)] {
                    for edge in left {
                        if !right.contains(edge) {
                            changed.insert(edge.source.clone());
                            changed.insert(edge.target.clone());
                        }
                    }
                }
                changed
            })
            .unwrap_or_default();
        let now = Utc::now().to_rfc3339();
        for n in &mut graph.nodes {
            let old = previous.and_then(|p| p.nodes.iter().find(|o| o.id == n.id));
            let changed = old.is_none_or(|o| {
                n.kind != o.kind
                    || n.title != o.title
                    || n.summary != o.summary
                    || n.body != o.body
                    || n.refs != o.refs
                    || n.attachments != o.attachments
                    || n.git != o.git
                    || n.emphasis != o.emphasis
                    || n.dim_reason != o.dim_reason
                    || n.sticky_note != o.sticky_note
                    || n.metrics != o.metrics
            });
            if let Some(old) = old {
                n.created.clone_from(&old.created);
                n.updated.clone_from(&old.updated);
                n.history.clone_from(&old.history);
            } else {
                n.created = now.clone();
                n.history.clear();
            }
            if changed || changed_links.contains(&n.id) {
                n.updated = now.clone();
                n.history.push(Change {
                    at: now.clone(),
                    reason: reason.trim().into(),
                });
            }
            n.markdown = digest(n.body.as_bytes());
            let path = notes.join(format!("{}.md", n.markdown));
            if regular(&path, 2_000_000).ok().as_deref() != Some(n.body.as_bytes()) {
                if fs::symlink_metadata(&path).is_ok() {
                    // Preserve externally edited Markdown by refusing to replace its bytes.
                    n.markdown = digest(format!("{}:{}", n.markdown, id()).as_bytes());
                }
                atomic(&notes.join(format!("{}.md", n.markdown)), n.body.as_bytes())?;
            }
            n.body.clear();
        }
        graph.revision = id();
        let path = self.graph_path(&graph.id)?;
        if previous.is_some() {
            atomic(&dir.join("graph.previous.json"), &fs::read(&path)?)?;
        }
        json(&path, &graph)?;
        self.load(&graph.id)
    }
    pub fn save(&self, graph: Graph, reason: &str) -> Result<Graph> {
        let _lock = self.lock()?;
        let current = self.load(&graph.id)?;
        if graph.revision != current.revision {
            return Err("Workspace changed on disk. Reload before saving your edits.".into());
        }
        if reason.trim().is_empty() || reason.len() > 2000 {
            return Err("Provide a change reason between 1 and 2000 bytes".into());
        }
        self.write(graph, Some(&current), reason)
    }
    pub fn create(&self, name: String, requested: Option<String>) -> Result<Graph> {
        let _lock = self.lock()?;
        let workspace = match requested {
            Some(workspace) => workspace,
            None => {
                let slug = name
                    .split(|ch: char| !ch.is_ascii_alphanumeric())
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join("-")
                    .to_ascii_lowercase();
                let slug = slug[..slug.len().min(40)].trim_end_matches('-');
                if slug.is_empty() {
                    id()
                } else if self.directory(slug)?.exists() {
                    format!("{slug}-{}", id())
                } else {
                    slug.to_string()
                }
            }
        };
        if self.directory(&workspace)?.exists() {
            return Err("Workspace ID already exists".into());
        }
        self.write(
            Graph {
                version: 1,
                id: workspace,
                name,
                layout: "hierarchical".into(),
                revision: String::new(),
                sample: false,
                nodes: vec![],
                edges: vec![],
                projects: vec![],
            },
            None,
            "Created workspace",
        )
    }
    pub fn archive(&self, workspace: &str, revision: &str) -> Result<()> {
        let _lock = self.lock()?;
        if self.load(workspace)?.revision != revision {
            return Err("Workspace changed on disk. Reload before archiving.".into());
        }
        let archive = subdirectory(self.root.join(".archive"))?;
        fs::create_dir_all(&archive)?;
        fs::rename(
            self.directory(workspace)?,
            archive.join(format!("{workspace}-{}", id())),
        )?;
        Ok(())
    }
    pub fn restore_archive(&self, entry: &str) -> Result<Graph> {
        let _lock = self.lock()?;
        // UUIDs contain four dashes; split using the fixed UUID length instead.
        let boundary = entry.len().checked_sub(37).ok_or("Invalid archive entry")?;
        let (workspace, suffix) = entry
            .split_at_checked(boundary)
            .ok_or("Invalid archive entry")?;
        let archived_id = suffix.strip_prefix('-').ok_or("Invalid archive entry")?;
        if Uuid::parse_str(archived_id).is_err() || !key(workspace) {
            return Err("Invalid archive entry".into());
        }
        let source = subdirectory(subdirectory(self.root.join(".archive"))?.join(entry))?;
        let destination = self.directory(workspace)?;
        if destination.exists() {
            return Err("Workspace ID is already in use".into());
        }
        fs::rename(&source, &destination)?;
        match self.load(workspace) {
            Ok(graph) => Ok(graph),
            Err(error) => {
                fs::rename(&destination, &source)?;
                Err(error)
            }
        }
    }
    pub fn restore_previous(&self, workspace: &str) -> Result<Graph> {
        let _lock = self.lock()?;
        let dir = self.directory(workspace)?;
        let backup = dir.join("graph.previous.json");
        self.read_graph(workspace, &backup)?;
        let path = self.graph_path(workspace)?;
        if path.exists() {
            atomic(
                &dir.join(format!("graph.recovery-{}.json", id())),
                &fs::read(&path)?,
            )?;
        }
        atomic(&path, &fs::read(backup)?)?;
        self.load(workspace)
    }
    pub fn attach(&self, workspace: &str, name: String, bytes: &[u8]) -> Result<Attachment> {
        let _lock = self.lock()?;
        let attachment = Attachment {
            id: digest(bytes),
            name,
        };
        if bytes.len() > 25 * 1024 * 1024 {
            return Err("Attachments may be at most 25 MB".into());
        }
        if !validate_text(&attachment.name, 240) || attachment.name.contains(['/', '\\']) {
            return Err("Invalid attachment filename".into());
        }
        if !self.graph_path(workspace)?.exists() {
            return Err("Workspace is missing".into());
        }
        atomic(
            &subdirectory(self.directory(workspace)?.join("assets"))?.join(&attachment.id),
            bytes,
        )?;
        Ok(attachment)
    }
    pub fn asset(&self, workspace: &str, asset: &str) -> Result<Vec<u8>> {
        if !hash(asset)
            || !self
                .load(workspace)?
                .nodes
                .iter()
                .any(|n| n.attachments.iter().any(|a| a.id == asset))
        {
            return Err("Unknown attachment".into());
        }
        let path = subdirectory(self.directory(workspace)?.join("assets"))?.join(asset);
        let metadata = fs::symlink_metadata(&path).map_err(|_| "Attachment is missing")?;
        if !metadata.is_file() || metadata.len() > 25 * 1024 * 1024 {
            return Err("Invalid attachment file".into());
        }
        let bytes = fs::read(path)?;
        if digest(&bytes) != asset {
            return Err("Attachment failed its integrity check".into());
        }
        Ok(bytes)
    }
}

pub fn new_node(
    kind: String,
    title: String,
    summary: String,
    body: String,
    x: f64,
    y: f64,
) -> Node {
    Node {
        id: id(),
        kind,
        title,
        summary,
        body,
        x,
        y,
        markdown: String::new(),
        refs: vec![],
        attachments: vec![],
        created: String::new(),
        updated: String::new(),
        history: vec![],
        git: String::new(),
        emphasis: String::new(),
        dim_reason: String::new(),
        sticky_note: String::new(),
        metrics: vec![],
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_metrics() {
        let m = super::Metric::parse("Avg max move=$1.17;higher").unwrap();
        assert_eq!((m.name.as_str(), m.value, m.unit.as_str(), m.better.as_str()), ("Avg max move", 1.17, "$", "higher"));
        let m = super::Metric::parse("Setups/day = 0.13 ; /day").unwrap();
        assert_eq!((m.name.as_str(), m.value, m.unit.as_str()), ("Setups/day", 0.13, "/day"));
        assert_eq!(super::Metric::parse("Reached $0.25=89%").unwrap().unit, "%");
        assert!(super::Metric::parse("Edge=lots").is_err());
    }

    use super::*;

    #[test]
    fn moving_workspaces_preserves_content_and_refuses_existing_destination() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let source = temp.path().join("source");
        let desktop = temp.path().join("Desktop Workspaces");
        let store = Store::open(source.clone())?;
        let graph = store.load("personal-website")?;
        fs::create_dir(&desktop)?;
        assert!(move_workspaces(&source, &desktop).is_err());
        assert!(source.exists());
        fs::remove_dir(&desktop)?;
        move_workspaces(&source, &desktop)?;
        assert!(!source.exists());
        let graph_after_move = Store::open(desktop)?.load("personal-website")?;
        assert_eq!(graph_after_move.revision, graph.revision);
        Ok(())
    }

    #[test]
    fn dimmed_nodes_require_a_reason_and_preserve_it_after_reload() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().into())?;
        let mut graph = store.load("personal-website")?;
        assert!(graph.nodes[0].emphasis.is_empty());
        graph.nodes[0].emphasis = "dimmed".into();
        assert!(store.save(graph.clone(), "Dimmed node").is_err());
        graph.nodes[0].dim_reason = "The test result contradicted the hypothesis.".into();
        store.save(graph, "Dimmed node")?;
        let graph = store.load("personal-website")?;
        assert_eq!(graph.nodes[0].emphasis, "dimmed");
        assert_eq!(
            graph.nodes[0].dim_reason,
            "The test result contradicted the hypothesis."
        );
        Ok(())
    }

    #[test]
    fn stale_graph_cannot_overwrite_a_newer_note_or_relationship() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().into())?;
        let mut first = store.load("personal-website")?;
        let mut stale = store.load("personal-website")?;
        first.nodes[0].body = "A concurrent edit documented in Markdown.".into();
        first.edges[0].label = "initial version".into();
        let latest = store.save(first, "Updated the test plan")?;
        stale.nodes[0].summary = "Stale summary".into();
        assert!(store.save(stale, "Save from a stale editor").is_err());
        let current = store.load("personal-website")?;
        assert_eq!(latest.revision, current.revision);
        assert_eq!(
            current.nodes[0].body,
            "A concurrent edit documented in Markdown."
        );
        assert_eq!(current.edges[0].label, "initial version");
        assert_eq!(
            current.nodes[0].history.last().unwrap().reason,
            "Updated the test plan"
        );
        Ok(())
    }

    #[test]
    fn malformed_relationship_leaves_the_last_valid_snapshot_intact() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().into())?;
        let mut graph = store.load("personal-website")?;
        let revision = graph.revision.clone();
        graph.edges[0].target = "unknown".into();
        assert!(store.save(graph, "Invalid edit").is_err());
        assert_eq!(store.load("personal-website")?.revision, revision);
        Ok(())
    }

    #[test]
    fn attachments_backups_and_archive_survive_reopen() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let store = Store::open(directory.path().into())?;
        let mut graph = store.load("personal-website")?;
        let attachment = store.attach(
            &graph.id,
            "observations.txt".into(),
            b"Fictional observations",
        )?;
        graph.nodes[0].attachments.push(attachment.clone());
        let saved = store.save(graph, "Attached observations")?;
        let reopened = Store::open(directory.path().into())?;
        assert_eq!(
            reopened.asset(&saved.id, &attachment.id)?,
            b"Fictional observations"
        );
        let previous = reopened.restore_previous(&saved.id)?;
        assert!(previous.nodes[0].attachments.is_empty());
        reopened.archive(&previous.id, &previous.revision)?;
        assert!(reopened.load(&previous.id).is_err());
        let entry = fs::read_dir(directory.path().join(".archive"))?
            .next()
            .unwrap()?
            .file_name();
        let restored = reopened.restore_archive(entry.to_str().unwrap())?;
        assert_eq!(restored.id, saved.id);
        Ok(())
    }
}
