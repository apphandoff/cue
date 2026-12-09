//! A space is a folder (00 space anatomy). Writes are atomic (temp file + rename), and every
//! document-changing verb snapshots the scene into `.cue/history/` first, so `history{undo}`
//! and branches are plain file operations on content-addressed snapshots.

use std::path::{Path, PathBuf};

use cue_contracts::ids::{SpaceId, TemplateRef};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::HarnessError;
use crate::spacedb::SpaceDb;

/// `space.toml`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpaceToml {
    pub id: String,
    pub name: String,
    /// `@template:<id>` or `@raw`.
    pub template: String,
    /// The pinned `style.cue` version.
    pub version: u32,
    /// The template's Resource DB key (`global` for raw spaces).
    pub resources_key: String,
    /// `auto` or `manual` (05 §3).
    pub mode: String,
    #[serde(default)]
    pub media: Vec<String>,
}

fn io(p: &Path) -> impl Fn(std::io::Error) -> HarnessError + '_ {
    move |e| HarnessError::Storage(format!("{}: {e}", p.display()))
}

/// Write a file atomically.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), HarnessError> {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p).map_err(io(p))?;
    }
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(io(&tmp))?;
    std::fs::rename(&tmp, path).map_err(io(path))
}

/// A space on disk.
#[derive(Debug)]
pub struct Space {
    pub root: PathBuf,
    pub toml: SpaceToml,
    pub db: SpaceDb,
}

/// A space id from a name: kebab, unique within `spaces_root`.
#[must_use]
pub fn space_id(spaces_root: &Path, name: &str) -> String {
    let mut base = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            base.push(c.to_ascii_lowercase());
        } else if !base.ends_with('-') && !base.is_empty() {
            base.push('-');
        }
    }
    let base = base.trim_end_matches('-');
    let base = if base.is_empty() { "space" } else { base };
    let mut id = base.to_owned();
    let mut n = 2;
    while spaces_root.join(&id).exists() {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

impl Space {
    /// Create the folder layout and `space.toml`.
    pub fn create(spaces_root: &Path, toml: SpaceToml, style_src: &str) -> Result<Space, HarnessError> {
        let root = spaces_root.join(&toml.id);
        if root.exists() {
            return Err(HarnessError::Conflict(format!("space {} exists", toml.id)));
        }
        for d in ["taste", "media", ".cue/cache", ".cue/spill", ".cue/history"] {
            std::fs::create_dir_all(root.join(d)).map_err(io(&root))?;
        }
        write_atomic(&root.join("style.cue"), style_src.as_bytes())?;
        write_atomic(
            &root.join("space.toml"),
            toml::to_string(&toml).map_err(|e| HarnessError::Storage(e.to_string()))?.as_bytes(),
        )?;
        let db = SpaceDb::open(&root.join(".cue/space.sqlite"))?;
        Ok(Space { root, toml, db })
    }

    /// Open an existing space.
    pub fn open(root: &Path) -> Result<Space, HarnessError> {
        let p = root.join("space.toml");
        let src = std::fs::read_to_string(&p).map_err(|_| HarnessError::NotFound(format!("space at {}", root.display())))?;
        let toml: SpaceToml = toml::from_str(&src).map_err(|e| HarnessError::Storage(format!("{}: {e}", p.display())))?;
        let db = SpaceDb::open(&root.join(".cue/space.sqlite"))?;
        Ok(Space { root: root.to_owned(), toml, db })
    }

    pub fn id(&self) -> Result<SpaceId, HarnessError> {
        SpaceId::parse(&self.toml.id).map_err(|e| HarnessError::Storage(e.to_string()))
    }

    pub fn template(&self) -> Result<TemplateRef, HarnessError> {
        TemplateRef::parse(&self.toml.template).map_err(|e| HarnessError::Storage(e.to_string()))
    }

    /// The space's own Resource DB key.
    #[must_use]
    pub fn res_key(&self) -> String {
        format!("space:{}", self.toml.id)
    }

    #[must_use]
    pub fn path(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }

    pub fn save_toml(&self) -> Result<(), HarnessError> {
        write_atomic(
            &self.path("space.toml"),
            toml::to_string(&self.toml).map_err(|e| HarnessError::Storage(e.to_string()))?.as_bytes(),
        )
    }

    /// Read a space file (`None` when it does not exist yet).
    pub fn read(&self, rel: &str) -> Result<Option<String>, HarnessError> {
        let p = self.path(rel);
        match std::fs::read_to_string(&p) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(HarnessError::Storage(format!("{}: {e}", p.display()))),
        }
    }

    pub fn write(&self, rel: &str, s: &str) -> Result<(), HarnessError> {
        write_atomic(&self.path(rel), s.as_bytes())
    }

    // ── history: content-addressed scene snapshots, a head, branches ─────────────────────

    fn snap_dir(&self) -> PathBuf {
        self.path(".cue/history")
    }

    /// Store a snapshot of `scene` and return its id (`h` + 12 hex).
    pub fn snapshot(&self, scene: &str) -> Result<String, HarnessError> {
        let id: String =
            format!("h{}", Sha256::digest(scene.as_bytes()).iter().take(6).map(|b| format!("{b:02x}")).collect::<String>());
        let p = self.snap_dir().join(format!("{id}.kdl"));
        if !p.exists() {
            write_atomic(&p, scene.as_bytes())?;
        }
        Ok(id)
    }

    pub fn load_snapshot(&self, id: &str) -> Result<String, HarnessError> {
        if !id.starts_with('h') || !id[1..].chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(HarnessError::Args(format!("{id} is not a history id")));
        }
        std::fs::read_to_string(self.snap_dir().join(format!("{id}.kdl")))
            .map_err(|_| HarnessError::NotFound(format!("history {id}")))
    }

    /// The current branch name.
    pub fn branch(&self) -> Result<String, HarnessError> {
        Ok(self.db.meta("history.branch")?.unwrap_or_else(|| "main".to_owned()))
    }

    /// The snapshot stack of a branch (oldest first).
    pub fn stack(&self, branch: &str) -> Result<Vec<String>, HarnessError> {
        Ok(self
            .db
            .meta(&format!("history.stack.{branch}"))?
            .map(|s| s.split(',').filter(|x| !x.is_empty()).map(str::to_owned).collect())
            .unwrap_or_default())
    }

    pub fn set_stack(&self, branch: &str, stack: &[String]) -> Result<(), HarnessError> {
        self.db.set_meta(&format!("history.stack.{branch}"), &stack.join(","))?;
        let mut all = self.branches()?;
        if !all.iter().any(|b| b == branch) {
            all.push(branch.to_owned());
            self.db.set_meta("history.branches", &all.join(","))?;
        }
        Ok(())
    }

    pub fn branches(&self) -> Result<Vec<String>, HarnessError> {
        let mut v: Vec<String> = self
            .db
            .meta("history.branches")?
            .map(|s| s.split(',').filter(|x| !x.is_empty()).map(str::to_owned).collect())
            .unwrap_or_default();
        if !v.iter().any(|b| b == "main") {
            v.insert(0, "main".into());
        }
        Ok(v)
    }

    /// Record the scene as the new head of the current branch.
    pub fn commit_scene(&self, scene: &str) -> Result<String, HarnessError> {
        let id = self.snapshot(scene)?;
        let b = self.branch()?;
        let mut st = self.stack(&b)?;
        if st.last() != Some(&id) {
            st.push(id.clone());
            self.set_stack(&b, &st)?;
        }
        self.write("scene.kdl", scene)?;
        Ok(id)
    }
}
