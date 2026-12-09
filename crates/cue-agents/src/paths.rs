//! Where a cue process finds its world: `~/.cue` (spaces, the Resource DB, frames, blobs, the
//! index, models), the templates and the library. Every process of a session (the app, the
//! MCP server an agent spawned, `cue-indexd`) agrees through these paths and `space.sqlite`.

use std::path::PathBuf;
use std::sync::Arc;

use cue_harness::templates::Templates;
use cue_harness::verbs::Harness;
use cue_res::embed::Embedder;
use cue_res::{FrameStore, ResDb};

/// The paths of one installation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paths {
    /// `~/.cue`.
    pub home: PathBuf,
    /// Holds `templates/`, `library/` and `providers/`.
    pub repo: PathBuf,
    pub index_root: PathBuf,
    pub models: PathBuf,
}

impl Paths {
    /// `CUE_HOME` (default `~/.cue`), `CUE_REPO` (default: the working directory),
    /// `CUE_INDEX_DIR` (default `<home>/index`), `CUE_MODELS_DIR` (default: the index's model root).
    #[must_use]
    pub fn from_env() -> Paths {
        let user = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map_or_else(|| PathBuf::from("."), PathBuf::from);
        let home = std::env::var_os("CUE_HOME").map_or_else(|| user.join(".cue"), PathBuf::from);
        let repo = std::env::var_os("CUE_REPO").map_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")), PathBuf::from);
        let index_root = std::env::var_os("CUE_INDEX_DIR").map_or_else(|| home.join("index"), PathBuf::from);
        let models = std::env::var_os("CUE_MODELS_DIR").map_or_else(cue_index::models::default_root, PathBuf::from);
        Paths { home, repo, index_root, models }
    }

    /// The environment that makes a child process see the same world.
    #[must_use]
    pub fn env(&self) -> Vec<(String, String)> {
        vec![
            ("CUE_HOME".into(), self.home.display().to_string()),
            ("CUE_REPO".into(), self.repo.display().to_string()),
            ("CUE_INDEX_DIR".into(), self.index_root.display().to_string()),
            ("CUE_MODELS_DIR".into(), self.models.display().to_string()),
        ]
    }

    /// A harness over these paths.
    pub fn harness(&self) -> Result<Harness, String> {
        let frames = FrameStore::new(self.home.join("frames")).map_err(|e| e.to_string())?;
        let store = cue_index::job::model_store(self.models.clone()).map_err(|e| e.to_string())?;
        let res = Arc::new(ResDb::open(&self.home.join("res"), frames, Some(Arc::new(Embedder::new(store)))).map_err(|e| e.to_string())?);
        let templates = Templates { roots: vec![self.repo.join("templates")], library: self.repo.join("library") };
        let mut h = Harness::new(&self.home, templates, res).map_err(|e| e.to_string())?;
        h.index_root = self.index_root.clone();
        h.models = self.models.clone();
        Ok(h)
    }
}
